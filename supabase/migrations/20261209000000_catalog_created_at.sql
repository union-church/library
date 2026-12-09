-- Adds the date a book was added to the public catalog view.
-- Appended last so the view's existing columns are unchanged.
create or replace view public.catalog with (security_invoker = true) as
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
  b.cover_url,
  b.created_at
from public.books b
left join public.loans l on l.book_id = b.id and l.reshelved_at is null
where b.withdrawn_at is null;
