-- Pulled books: hidden from the public catalog and from checkout, still visible to librarians.
alter table public.books add column in_distribution boolean not null default true;

drop policy "anyone reads the catalog" on public.books;
create policy "anyone reads the catalog" on public.books for select to anon, authenticated
  using ((withdrawn_at is null and in_distribution) or public.is_librarian());

create or replace view public.catalog with (security_invoker = true) as
 SELECT b.id, b.title, b.title_sort, b.authors, b.author_sort, b.isbn, b.publication, b.year, b.ddc,
    b.category, b.language, b.series, b.format, b.shelf, b.notes, b.copy_number,
    l.checked_out_at, l.due_at, l.returned_at,
    CASE
        WHEN l.id IS NULL THEN 'on_shelf'::text
        WHEN l.returned_at IS NULL THEN 'checked_out'::text
        ELSE 'in_bin'::text
    END AS status,
    b.cover_url, b.created_at, b.in_distribution
   FROM books b
     LEFT JOIN loans l ON l.book_id = b.id AND l.reshelved_at IS NULL
  WHERE b.withdrawn_at IS NULL;

-- checkout() also refuses a pulled book.
create or replace function public.checkout(p_book_id bigint, p_email text)
 returns timestamp with time zone
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_due   timestamptz;
begin
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Please enter a valid email address.';
  end if;
  if not exists (select 1 from public.books
                 where id = p_book_id and withdrawn_at is null and in_distribution) then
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
$function$;
