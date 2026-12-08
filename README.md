# Union Church Library

The church office library catalog. Members take a book off the shelf,
scan its barcode with their phone to check it out, and drop it in the
return bin when they're done. A librarian reshelves books from the bin and
adds new ones by scanning them.

- **Website:** plain HTML, CSS and JavaScript in `site/`, served by GitHub Pages
- **Database and sign-in:** Supabase (free plan)
- **Catalog:** imported from the church's LibraryThing export (1,267 titles, 1,282 copies)

## How it works

| Who | Signs in with | Can |
|---|---|---|
| Anyone else | nothing | see only the sign-in screen |
| Member | the shared church passcode, then picks their name | search, check out, return, add their own name |
| Librarian | own email and password | also reshelve, add and edit books, manage names, download data |

A book's status comes from its latest loan:
**on the shelf** → **checked out** → **in the return bin** → reshelved (back on the shelf).

The access rules live in the database (`supabase/migrations/`), not the
website, so the public code reveals nothing. Member names and loan history
never go in this repository.

### Barcode scanning

The barcode on a book's back cover is its ISBN. Tap **Scan**, point the
camera at it, and the app shows that book with the right button: check out,
return to the bin, or (for librarians) reshelved. Android phones use the
browser's built-in barcode reader. iPhones load a small reader the first
time someone scans. About 33 older books have no ISBN, so search for those
by title. Typing the ISBN works too.

Librarians add a book from **Librarian → Add a book → Scan barcode**. The
details are filled in from Open Library (or Google Books), and the category
is worked out from the Dewey number.

## Setup

### 1. Supabase database

In the Supabase dashboard for the library project:

1. **SQL Editor:** paste and run `supabase/migrations/20261208000000_library.sql`.
2. **SQL Editor:** paste and run `supabase/seed.sql` to load the catalog.
   (It's large; if the editor struggles, run it in two halves.)
3. **Authentication → Sign In / Providers:** turn **off** "Allow new users to sign up".
   Leave the Email provider on.
4. **Authentication → Users → Add user → Create new user**, with "Auto Confirm User" ticked:
   - the shared member login: email `members@library.invalid`, password = the church passcode
     (at least 6 characters). The email never receives mail; it just has to match `site/config.js`.
   - one login for each librarian, with their real email and their own password.
5. **SQL Editor:** make each librarian a librarian:
   ```sql
   insert into public.librarians (user_id, note)
   select id, email from auth.users where email = 'librarian@example.org';
   ```

### 2. Website settings

Fill in `site/config.js` from **Project Settings → API Keys** (and the
project URL from **Data API**): the project URL and the **publishable**
key (or the legacy "anon" key). Both are safe to publish. Never use the
secret or service_role key.

### 3. GitHub Pages

**Settings → Pages → Source: GitHub Actions.** Every push to `main` that
touches `site/` redeploys the site (`.github/workflows/pages.yml`).

### 4. Weekly backup

`.github/workflows/backup.yml` runs every Monday. It saves the book list
(no names, no loans) to `data/books.csv` and keeps the free Supabase project
from pausing. Set these under **Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
|---|---|---|
| Variable | `SUPABASE_URL` | project URL |
| Variable | `SUPABASE_KEY` | publishable key |
| Variable | `MEMBER_EMAIL` | `members@library.invalid` |
| Secret | `LIBRARY_PASSCODE` | the church passcode |

Run it once by hand from the **Actions** tab to check it works.

## Looking after it

- **Changing the passcode:** change the member user's password in
  Authentication → Users, update the `LIBRARY_PASSCODE` secret, and tell members.
  To also sign out every phone that's already signed in, run
  `delete from auth.sessions where user_id = (select id from auth.users where email = 'members@library.invalid');`
- **Member data:** names and loan history are only in Supabase. Download
  them now and then from **Librarian → Downloads**.
- **Someone took a book without scanning it:** a librarian can search for it,
  and "Reshelved" closes any loan. Members can undo a mistaken checkout
  within 15 minutes.
- **Removing a book:** Edit → Remove from catalog. Books with loan history
  are hidden rather than deleted.

## Re-importing from LibraryThing

```bash
python3 scripts/import_librarything.py path/to/librarything_export.json
```

This rewrites `data/books.csv`, `supabase/seed.sql` and
`data/import-report.txt` (possible duplicates and books with no author).
Keep the raw export out of the repo. The seed skips copies that already exist.
