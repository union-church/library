-- Church library: tables, status view, access rules and the small set of
-- functions members use to check books out and in.
--
-- Who can do what (enforced here, not in the website):
--   not signed in        nothing
--   shared member login  read everything; check out, return, add own name
--   librarian            everything above, plus edit books and members,
--                        reshelve returned books, fix loans
--
-- Run this once in the Supabase SQL editor (or `supabase db push`).

-- ---------------------------------------------------------------- tables

create table public.members (
  id          bigint generated always as identity primary key,
  name        text not null check (length(btrim(name)) between 1 and 80),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
create unique index members_name_key on public.members (lower(btrim(name)));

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
  withdrawn_at  timestamptz,     -- set instead of deleting a book with history
  created_at    timestamptz not null default now(),
  unique (lt_books_id, copy_number)
);

-- A loan runs from checkout until the book is back on the shelf.
--   returned_at   borrower put it in the return bin
--   reshelved_at  a librarian put it back; the loan is closed
create table public.loans (
  id              bigint generated always as identity primary key,
  book_id         bigint not null references public.books (id),
  member_id       bigint not null references public.members (id),
  checked_out_at  timestamptz not null default now(),
  returned_at     timestamptz,
  reshelved_at    timestamptz,
  check (returned_at  is null or returned_at  >= checked_out_at),
  check (reshelved_at is null or (returned_at is not null and reshelved_at >= returned_at))
);
-- At most one open loan per copy.
create unique index loans_one_open_per_book on public.loans (book_id)
  where reshelved_at is null;
create index loans_member_idx on public.loans (member_id);

-- ------------------------------------------------------------ status view

-- Status comes from the open loan, so it is never stored twice.
create view public.catalog with (security_invoker = true) as
select
  b.id, b.title, b.title_sort, b.authors, b.author_sort, b.isbn,
  b.publication, b.year, b.ddc, b.category, b.language, b.series,
  b.format, b.shelf, b.notes, b.copy_number,
  l.id              as loan_id,
  l.member_id,
  m.name            as member_name,
  l.checked_out_at,
  l.returned_at,
  case
    when l.id is null          then 'on_shelf'
    when l.returned_at is null then 'checked_out'
    else                            'in_bin'
  end               as status
from public.books b
left join public.loans   l on l.book_id = b.id and l.reshelved_at is null
left join public.members m on m.id = l.member_id
where b.withdrawn_at is null;

-- ------------------------------------------------------------- functions

create function public.is_librarian() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.librarians where user_id = auth.uid());
$$;

create function public.checkout(p_book_id bigint, p_member_id bigint)
returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_loan bigint;
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if not exists (select 1 from public.books
                 where id = p_book_id and withdrawn_at is null) then
    raise exception 'That book is not in the catalog';
  end if;
  if not exists (select 1 from public.members
                 where id = p_member_id and active) then
    raise exception 'That name is not on the member list';
  end if;
  insert into public.loans (book_id, member_id)
  values (p_book_id, p_member_id)
  returning id into v_loan;
  return v_loan;
exception
  when unique_violation then
    raise exception 'Someone already has that book checked out';
end;
$$;

-- Borrower puts the book in the return bin.
create function public.return_loan(p_loan_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  update public.loans set returned_at = now()
   where id = p_loan_id and returned_at is null and reshelved_at is null;
  if not found then
    raise exception 'That loan is already returned';
  end if;
end;
$$;

-- Undo a checkout made by mistake, within 15 minutes.
create function public.cancel_checkout(p_loan_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  delete from public.loans
   where id = p_loan_id and returned_at is null
     and checked_out_at > now() - interval '15 minutes';
  if not found then
    raise exception 'Too late to undo. Return it to the bin instead.';
  end if;
end;
$$;

-- Librarian puts a book back on the shelf. Also closes a loan that was
-- never marked returned (book found on the shelf).
create function public.reshelve(p_loan_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_librarian() then
    raise exception 'Only a librarian can reshelve' using errcode = '42501';
  end if;
  update public.loans
     set returned_at  = coalesce(returned_at, now()),
         reshelved_at = now()
   where id = p_loan_id and reshelved_at is null;
  if not found then
    raise exception 'That loan is already closed';
  end if;
end;
$$;

-- A member not yet on the list adds their own name. Returns the member id,
-- reusing an existing entry with the same name.
create function public.add_member(p_name text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_id bigint;
  v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if length(v_name) = 0 or length(v_name) > 80 then
    raise exception 'Please enter your name (up to 80 characters)';
  end if;
  select id into v_id from public.members where lower(btrim(name)) = lower(v_name);
  if v_id is not null then
    update public.members set active = true where id = v_id;
    return v_id;
  end if;
  insert into public.members (name) values (v_name) returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------- access rules

alter table public.members    enable row level security;
alter table public.librarians enable row level security;
alter table public.books      enable row level security;
alter table public.loans      enable row level security;

-- Signed-out visitors get nothing at all.
revoke all on public.members, public.librarians, public.books,
              public.loans, public.catalog from anon;
revoke execute on function public.is_librarian(), public.checkout(bigint, bigint),
       public.return_loan(bigint), public.cancel_checkout(bigint),
       public.reshelve(bigint), public.add_member(text) from public, anon;
grant  execute on function public.is_librarian(), public.checkout(bigint, bigint),
       public.return_loan(bigint), public.cancel_checkout(bigint),
       public.reshelve(bigint), public.add_member(text) to authenticated;

-- Everyone signed in can read the catalog, member names and loans.
create policy "signed in can read" on public.books
  for select to authenticated using (true);
create policy "signed in can read" on public.members
  for select to authenticated using (true);
create policy "signed in can read" on public.loans
  for select to authenticated using (true);
create policy "see own librarian row" on public.librarians
  for select to authenticated using (user_id = auth.uid());

-- Only librarians change books and members directly, and fix loans.
-- Members change loans only through the functions above.
create policy "librarians insert" on public.books
  for insert to authenticated with check (public.is_librarian());
create policy "librarians update" on public.books
  for update to authenticated using (public.is_librarian()) with check (public.is_librarian());
create policy "librarians delete" on public.books
  for delete to authenticated using (public.is_librarian());

create policy "librarians insert" on public.members
  for insert to authenticated with check (public.is_librarian());
create policy "librarians update" on public.members
  for update to authenticated using (public.is_librarian()) with check (public.is_librarian());
create policy "librarians delete" on public.members
  for delete to authenticated using (public.is_librarian());

create policy "librarians update" on public.loans
  for update to authenticated using (public.is_librarian()) with check (public.is_librarian());
create policy "librarians delete" on public.loans
  for delete to authenticated using (public.is_librarian());
