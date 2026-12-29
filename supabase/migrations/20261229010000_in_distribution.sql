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

-- checkout() also refuses a pulled book: add "and in_distribution" to its books lookup.
