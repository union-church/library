-- UCI Library: tables, status view, access rules and the functions
-- borrowers use to check books out and in.
--
-- There are no member accounts. A borrower gives their email when checking
-- out, and later finds their loans by email alone. Loans run three weeks;
-- scripts/send_reminders.py emails borrowers before and after the due date.
--
-- Who can do what (enforced here, not in the website):
--   anyone with the link   browse the catalog and see whether a book is out;
--                          check out with their email; return any book
--   librarian              also see who has what, reshelve returned books,
--                          add and edit books. One shared login: its
--                          password is the librarian password.
--
-- Borrower emails are never readable without a librarian login.
--
-- Run this once in the Supabase SQL editor, then supabase/seed.sql.

-- ---------------------------------------------------------------- tables

-- Supabase Auth users who are librarians. Add a row by hand after creating
-- the librarian's login (see README).
create table public.librarians (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  note     text
);

-- One row per physical copy.
create table public.books (
  id            bigint generated always as identity primary key,
  title         text not null check (length(btrim(title)) > 0),
  title_sort    text,
  authors       text,
  author_sort   text,
  isbn          text,
  publication   text,
  year          int,
  ddc           text,
  category      text,
  language      text,
  series        text,
  format        text,
  shelf         text,
  notes         text,
  lt_books_id   text,            -- LibraryThing id, for imported books
  copy_number   int not null default 1,
  cover_url     text,            -- cover image (scripts/fetch_covers.py)
  withdrawn_at  timestamptz,     -- set instead of deleting a book with history
  created_at    timestamptz not null default now(),
  unique (lt_books_id, copy_number)
);
create index books_isbn_idx on public.books (isbn);

-- A loan runs from checkout until the book is back on the shelf.
--   returned_at   borrower put it in the return bin
--   reshelved_at  a librarian put it back; the loan is closed
--   due_at        three weeks after checkout; a librarian can change it
--   reminded_at   when the last reminder email covering this loan went out
create table public.loans (
  id              bigint generated always as identity primary key,
  book_id         bigint not null references public.books (id),
  borrower_email  text not null check (borrower_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
                                       and borrower_email = lower(borrower_email)),
  checked_out_at  timestamptz not null default now(),
  due_at          timestamptz not null default now() + interval '21 days',
  reminded_at     timestamptz,
  returned_at     timestamptz,
  reshelved_at    timestamptz,
  check (returned_at  is null or returned_at  >= checked_out_at),
  check (reshelved_at is null or (returned_at is not null and reshelved_at >= returned_at))
);
-- At most one open loan per copy.
create unique index loans_one_open_per_book on public.loans (book_id)
  where reshelved_at is null;
create index loans_email_idx on public.loans (borrower_email);

-- ------------------------------------------------------------ status view

-- Status comes from the open loan, so it is never stored twice. No emails
-- here: this view is public.
create view public.catalog with (security_invoker = true) as
select
  b.id, b.title, b.title_sort, b.authors, b.author_sort, b.isbn,
  b.publication, b.year, b.ddc, b.category, b.language, b.series,
  b.format, b.shelf, b.notes, b.copy_number,
  l.checked_out_at,
  l.due_at,
  l.returned_at,
  case
    when l.id is null          then 'on_shelf'
    when l.returned_at is null then 'checked_out'
    else                            'in_bin'
  end as status,
  b.cover_url
from public.books b
left join public.loans l on l.book_id = b.id and l.reshelved_at is null
where b.withdrawn_at is null;

-- ------------------------------------------------------------- functions

create function public.is_librarian() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.librarians where user_id = auth.uid());
$$;

create function public.checkout(p_book_id bigint, p_email text)
returns timestamptz      -- the due date
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_due   timestamptz;
begin
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Please enter a valid email address.';
  end if;
  if not exists (select 1 from public.books
                 where id = p_book_id and withdrawn_at is null) then
    raise exception 'That book is not in the catalog.';
  end if;
  -- Taken from the return bin before a librarian reshelved it: close that loan.
  update public.loans set reshelved_at = now()
   where book_id = p_book_id and reshelved_at is null and returned_at is not null;
  insert into public.loans (book_id, borrower_email)
  values (p_book_id, v_email)
  returning due_at into v_due;
  return v_due;
exception
  when unique_violation then
    raise exception 'That book is already checked out.';
end;
$$;

-- Whoever has the book scans it and puts it in the return bin. No email
-- needed: holding the book is enough.
create function public.return_book(p_book_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.loans set returned_at = now()
   where book_id = p_book_id and reshelved_at is null and returned_at is null;
  if not found then
    raise exception 'That book is not checked out.';
  end if;
end;
$$;

-- "Log in" with an email: the books it has checked out.
create function public.my_loans(p_email text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'book_id', book_id, 'checked_out_at', checked_out_at,
           'due_at', due_at, 'returned_at', returned_at) order by checked_out_at), '[]'::jsonb)
    from public.loans
   where borrower_email = lower(btrim(coalesce(p_email, '')))
     and returned_at is null and reshelved_at is null;
$$;

-- Librarian puts a book back on the shelf. Also closes a loan that was
-- never marked returned (book found on the shelf).
create function public.reshelve(p_book_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_librarian() then
    raise exception 'Only a librarian can do that.' using errcode = '42501';
  end if;
  update public.loans
     set returned_at  = coalesce(returned_at, now()),
         reshelved_at = now()
   where book_id = p_book_id and reshelved_at is null;
  if not found then
    raise exception 'That book is already on the shelf.';
  end if;
end;
$$;

-- For the daily reminder job only (it uses the secret key).
-- Borrowers who need an email today, each with every book they still have:
--   due within 3 days, and not reminded since 3 days before the due date
--   overdue, not reminded in the last week, and under 5 weeks overdue
create function public.reminders_due() returns jsonb
language sql stable security definer set search_path = '' as $$
  with open_loans as (
    select l.id, l.borrower_email, l.due_at, l.reminded_at, b.title, b.authors
      from public.loans l join public.books b on b.id = l.book_id
     where l.returned_at is null and l.reshelved_at is null
  ), needing as (
    select distinct borrower_email from open_loans
     where (due_at <= now() + interval '3 days' and due_at >= now()
            and (reminded_at is null or reminded_at < due_at - interval '3 days'))
        or (due_at < now() and due_at > now() - interval '35 days'
            and (reminded_at is null or reminded_at < now() - interval '7 days'))
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'email', n.borrower_email,
           'books', (select jsonb_agg(jsonb_build_object(
                        'loan_id', o.id, 'title', o.title, 'authors', o.authors,
                        'due_at', o.due_at) order by o.due_at)
                       from open_loans o where o.borrower_email = n.borrower_email))), '[]'::jsonb)
    from needing n;
$$;

create function public.mark_reminded(p_loan_ids bigint[]) returns void
language sql security definer set search_path = '' as $$
  update public.loans set reminded_at = now() where id = any(p_loan_ids);
$$;

-- ---------------------------------------------------------- access rules

alter table public.librarians enable row level security;
alter table public.books      enable row level security;
alter table public.loans      enable row level security;

revoke all on public.librarians, public.books, public.loans, public.catalog
  from anon, authenticated;
revoke execute on function public.is_librarian(), public.checkout(bigint, text),
       public.return_book(bigint),
       public.my_loans(text), public.reshelve(bigint) from public;

grant execute on function public.is_librarian(), public.checkout(bigint, text),
      public.return_book(bigint),
      public.my_loans(text), public.reshelve(bigint) to anon, authenticated;

revoke execute on function public.reminders_due(), public.mark_reminded(bigint[])
  from public, anon, authenticated;
grant  execute on function public.reminders_due(), public.mark_reminded(bigint[])
  to service_role;

-- The catalog is public.
grant select on public.books, public.catalog to anon, authenticated;
create policy "anyone reads the catalog" on public.books
  for select to anon, authenticated
  using (withdrawn_at is null or public.is_librarian());

-- The public may read loan dates (for the status view) but not who
-- borrowed: column privileges leave out borrower_email.
grant select (id, book_id, checked_out_at, due_at, returned_at, reshelved_at)
  on public.loans to anon;
create policy "public sees loan dates" on public.loans
  for select to anon using (true);

-- Librarians: full access to books and loans. Members change loans only
-- through the functions above.
grant select, insert, update, delete on public.books to authenticated;
grant select, update, delete on public.loans to authenticated;
grant select on public.librarians to authenticated;

create policy "librarians insert" on public.books
  for insert to authenticated with check (public.is_librarian());
create policy "librarians update" on public.books
  for update to authenticated using (public.is_librarian()) with check (public.is_librarian());
create policy "librarians delete" on public.books
  for delete to authenticated using (public.is_librarian());

create policy "librarians read" on public.loans
  for select to authenticated using (public.is_librarian());
create policy "librarians update" on public.loans
  for update to authenticated using (public.is_librarian()) with check (public.is_librarian());
create policy "librarians delete" on public.loans
  for delete to authenticated using (public.is_librarian());

create policy "see own librarian row" on public.librarians
  for select to authenticated using (user_id = auth.uid());

-- The shared librarian login becomes a librarian as soon as it is created.
create or replace function public.grant_shared_librarian()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.email = 'librarian@uci-library.invalid' then
    insert into public.librarians (user_id, note)
    values (new.id, 'shared librarian login')
    on conflict (user_id) do nothing;
  end if;
  return new;
end $$;
revoke execute on function public.grant_shared_librarian() from public, anon, authenticated;
drop trigger if exists grant_shared_librarian on auth.users;
create trigger grant_shared_librarian after insert or update of email on auth.users
  for each row execute function public.grant_shared_librarian();

-- Return when several copies of a title are out: close the loan that
-- belongs to this email among those copies. Returns the copy's id.
create or replace function public.return_by_email(p_book_ids bigint[], p_email text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  update public.loans set returned_at = now()
   where id = (select id from public.loans
                where book_id = any(p_book_ids)
                  and borrower_email = lower(btrim(coalesce(p_email, '')))
                  and returned_at is null and reshelved_at is null
                order by checked_out_at limit 1)
  returning book_id into v_id;
  if v_id is null then
    raise exception 'None of the copies checked out is under that email.';
  end if;
  return v_id;
end;
$$;
revoke execute on function public.return_by_email(bigint[], text) from public;
grant execute on function public.return_by_email(bigint[], text) to anon, authenticated;
