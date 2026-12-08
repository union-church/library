#!/usr/bin/env python3
"""Weekly backup of the book list (no borrower names or loans) into
data/books.csv. Run by .github/workflows/backup.yml.

Reads the project URL and publishable key from site/config.js; the
catalog is public, so no secrets are needed. The request also counts as
activity, which keeps a free Supabase project from pausing.
"""

import csv
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COLUMNS = ["id", "lt_books_id", "copy_number", "title", "title_sort", "authors",
           "author_sort", "isbn", "publication", "year", "ddc", "category",
           "shelf", "language", "series", "format", "notes"]


def call(url, key, data=None):
    req = urllib.request.Request(url, data=json.dumps(data).encode() if data else None)
    req.add_header("apikey", key)
    req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def main():
    config = (ROOT / "site/config.js").read_text(encoding="utf-8")
    url = re.search(r'supabaseUrl:\s*"([^"]+)"', config).group(1).rstrip("/")
    key = re.search(r'supabaseKey:\s*"([^"]+)"', config).group(1)

    rows, page = [], 1000
    while True:
        batch = call(f"{url}/rest/v1/books?select={','.join(COLUMNS)}"
                     f"&withdrawn_at=is.null&order=id&offset={len(rows)}&limit={page}",
                     key)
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
