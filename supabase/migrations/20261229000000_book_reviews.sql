-- Private theology review: which books the church elders have flagged, and why.
-- Only librarians can read or change it; the public catalog never includes it.
create table public.book_reviews (
  book_id bigint primary key references public.books(id) on delete cascade,
  tier smallint not null check (tier in (1, 2)),
  concern text,
  reviewed_at timestamptz not null default now()
);
alter table public.book_reviews enable row level security;
revoke all on public.book_reviews from anon, public;
grant select, insert, update, delete on public.book_reviews to authenticated;
create policy "librarians read reviews" on public.book_reviews for select to authenticated using (public.is_librarian());
create policy "librarians write reviews" on public.book_reviews for insert to authenticated with check (public.is_librarian());
create policy "librarians change reviews" on public.book_reviews for update to authenticated using (public.is_librarian()) with check (public.is_librarian());
create policy "librarians delete reviews" on public.book_reviews for delete to authenticated using (public.is_librarian());
