#!/usr/bin/env python3
"""Weekly backup of the book list (no member names or loans) into
data/books.csv. Run by .github/workflows/backup.yml.

Signing in also counts as activity, which keeps a free Supabase project
from pausing.

Needs these environment variables:
    SUPABASE_URL, SUPABASE_KEY   same values as site/config.js
    MEMBER_EMAIL                 the shared member login
    LIBRARY_PASSCODE             its password (a GitHub secret)
"""

import csv
import json
import os
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COLUMNS = ["id", "lt_books_id", "copy_number", "title", "title_sort", "authors",
           "author_sort", "isbn", "publication", "year", "ddc", "category",
           "shelf", "language", "series", "format", "notes"]


def call(url, key, data=None, token=None):
    req = urllib.request.Request(url, data=json.dumps(data).encode() if data else None)
    req.add_header("apikey", key)
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {token or key}")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def main():
    url = os.environ["SUPABASE_URL"].rstrip("/")
    key = os.environ["SUPABASE_KEY"]
    session = call(f"{url}/auth/v1/token?grant_type=password", key, {
        "email": os.environ["MEMBER_EMAIL"],
        "password": os.environ["LIBRARY_PASSCODE"],
    })
    token = session["access_token"]

    rows, page = [], 1000
    while True:
        batch = call(f"{url}/rest/v1/books?select={','.join(COLUMNS)}"
                     f"&withdrawn_at=is.null&order=id&offset={len(rows)}&limit={page}",
                     key, token=token)
        rows += batch
        if len(batch) < page:
            break
    if not rows:
        sys.exit("No books returned; not overwriting the backup.")

    with open(ROOT / "data/books.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS)
        w.writeheader()
        w.writerows(rows)
    # Always changes, so the weekly commit keeps GitHub from switching off
    # scheduled workflows in a quiet repo.
    (ROOT / "data/last-backup.txt").write_text(
        f"{datetime.now(timezone.utc):%Y-%m-%d %H:%M} UTC, {len(rows)} copies\n")
    print(f"Backed up {len(rows)} copies.")


if __name__ == "__main__":
    main()
