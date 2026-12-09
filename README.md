# UCI Library

The catalog for the UCI office library: https://union-church.github.io/library/

**Borrow:** find the book in the catalog (or tap **Scan to Check In/Out**
and scan its barcode), enter your email, and tap Check out. It's yours for
three weeks.

**Return:** tap **Scan to Check In/Out**, scan the book, tap Return, and put
it in the bin in the office. If more than one copy of that book is checked
out, it asks for the email you borrowed it with, so the right loan is closed. A librarian reshelves books from the bin.

- **Website:** plain HTML, CSS and JavaScript in `site/`, served by GitHub Pages
- **Database:** Supabase (free plan), project `fmlboxolbbquctfesffx`
- **Reminders:** a daily GitHub Action emails borrowers about due and overdue books
- **Catalog:** imported from the church's LibraryThing export (1,267 titles, 1,282 copies)

## How it works

There are no accounts and no member list. Borrowers identify themselves
by email only.

| Who | Can |
|---|---|
| Anyone with the link | browse and search; see whether a book is out and when it's due |
| Borrower (their email) | check out; see their books under My Books |
| Anyone holding the book | return it (email needed only when several copies are out) |
| Librarian (one shared password) | see who has what; reshelve; add and edit books; download data |

The access rules live in the database (`supabase/migrations/`), so the
public code reveals nothing. Borrower emails are never readable without a
librarian login, and never go into this repository. The website remembers a
borrower's email on their phone. On another device they "log in" under
My Books with just their email.

All librarians (the pastors) share one password. Sign in from the
**Librarian** link at the bottom of any page. To change the password, open
Supabase → **Authentication → Users**, pick `librarian@uci-library.invalid`
and set a new one; tell the others when you do.

The catalog lists each title once (1,066 titles), with its copies
(1,282 books). LibraryThing counts each duplicate copy as its own record,
which is why its export has 1,267.

Because there are no passwords, anyone who knows someone's email could see
which books they have out. That's the trade-off for not having accounts.

A book goes **available** → **checked out** (due in 3 weeks) → **returned**
(in the bin) → reshelved (available again).

### Barcode scanning

Tap **Scan to Check In/Out** and point the camera at the barcode on the back cover (the
ISBN). The app opens that book with the right button: check out, return,
or, for librarians, reshelve. iPhones load a small barcode reader the first
time. About 33 older books have no ISBN, so search for those by title.

Librarians add books from **Librarian → Add a book → Scan barcode**. The
details and cover are filled in from Open Library or Google Books.

### Covers

Covers come from Open Library, matched by ISBN or else by title and author
(`scripts/fetch_covers.py`, which writes
`supabase/covers.sql` to run in the SQL Editor). Books with no cover found
get a plain stand-in showing the title and author. A librarian can paste a
cover image link into a book's Edit form.

### Reminder emails

`scripts/send_reminders.py` runs every morning (`.github/workflows/reminders.yml`).
A borrower gets one email, listing every book they have out with its due date:

- 3 days before a book is due
- then once a week while it's overdue, for up to 5 weeks

The emails are plain text, sent from the library's own Gmail account, with
no HTML, images or tracking. They say why the person is receiving them and
invite a reply. Notes like this rarely get flagged as spam. To preview
without sending, run with `DRY_RUN=1`.

## Setup

### Reminder emails (one-time)

1. Use a Gmail account for the library (ideally one the church already owns).
   Turn on **2-Step Verification** in its Google Account, then create an
   **App password** (Google Account → Security → App passwords).
2. In Supabase, **Project Settings → API Keys**, copy a **secret** key
   (`sb_secret_…`). Never put it in the website.
3. In this repo, **Settings → Secrets and variables → Actions → New repository secret**:
   - `SUPABASE_SECRET_KEY`: the secret key
   - `SMTP_USER`: the Gmail address
   - `SMTP_PASSWORD`: the app password
4. Run **Due date reminders** once from the **Actions** tab. Until the
   secrets exist, it does nothing.

Replies go to that Gmail inbox, so someone should check it now and then.

### Starting from scratch

If the database ever needs rebuilding in a new Supabase project:

1. **SQL Editor:** run `supabase/migrations/20261208000000_library.sql`, then `supabase/migrations/20261209000000_catalog_created_at.sql`, then `supabase/seed.sql`.
2. **Authentication → Sign In / Providers:** turn off "Allow new users to sign up".
3. **Authentication → Users → Add user:** create the shared librarian
   login `librarian@uci-library.invalid` with the librarian password (tick
   Auto Confirm). The migration makes that login a librarian automatically.
4. Put the project URL and **publishable** key in `site/config.js`.
5. **Settings → Pages → Source: GitHub Actions.** Pushing to `main` deploys the site.

## Looking after it

- **Weekly backup:** `.github/workflows/backup.yml` saves the book list (no
  emails) to `data/books.csv` every Monday. That also keeps the free
  Supabase project from pausing.
- **Loan history** is only in Supabase. Download it now and then from
  **Librarian → Download**.
- **Someone took a book without checking it out, or returned it without
  tapping Return:** a librarian finds it and taps Reshelve, which closes the loan.
- **Extending a loan:** change its `due_at` in the Supabase table editor.
- **Removing a book:** Edit → Remove from catalog. Books with loan history
  are hidden rather than deleted.

## Re-importing from LibraryThing

```bash
python3 scripts/import_librarything.py path/to/librarything_export.json
```

This rewrites `data/books.csv`, `supabase/seed.sql` and `data/import-report.txt`
(possible duplicates and books with no author). Keep the raw export out of
the repo.
