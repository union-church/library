#!/usr/bin/env python3
"""Convert a LibraryThing JSON export into the library's seed data.

Usage:
    python3 scripts/import_librarything.py path/to/librarything_export.json

Writes:
    data/books.csv          the cleaned catalog, one row per physical copy
    supabase/seed.sql       INSERT statements for the books table
    data/import-report.txt  records worth a librarian's second look

The raw export stays out of the repo: it carries prices and other fields
we don't need. Only the columns below are kept.
"""

import csv
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

COLUMNS = [
    "lt_books_id", "copy_number", "title", "title_sort", "authors",
    "author_sort", "isbn", "publication", "year", "ddc", "category",
    "language", "series", "format",
]

# Dewey ranges -> shelf categories. First match wins, so list narrow
# ranges before the wide ones that contain them.
CATEGORIES = [
    ((220, 220), "Bible: general & study"),
    ((221, 224), "Old Testament"),
    ((225, 229), "New Testament"),
    ((230, 239), "Theology & doctrine"),
    ((248, 248), "Christian living"),
    ((240, 249), "Devotional & ethics"),
    ((250, 259), "Pastoral ministry"),
    ((266, 266), "Missions"),
    ((269, 269), "Evangelism & renewal"),
    ((260, 268), "Church life"),
    ((270, 279), "Church history"),
    ((280, 289), "Denominations"),
    ((290, 299), "Other religions"),
    ((200, 219), "Religion: general"),
    ((100, 199), "Philosophy & psychology"),
    ((306, 306), "Marriage & family"),
    ((640, 649), "Marriage & family"),
    ((650, 659), "Leadership & work"),
    ((300, 399), "Society & education"),
    ((500, 699), "Science & health"),
    ((700, 799), "Arts & music"),
    ((800, 899), "Literature & fiction"),
    ((900, 999), "History, geography & biography"),
    ((400, 499), "Languages"),
    ((0, 99), "Reference"),
]


def category_for(ddc, genres):
    m = re.match(r"(\d{1,3})", ddc or "")
    if m:
        n = int(m.group(1))
        for (lo, hi), name in CATEGORIES:
            if lo <= n <= hi:
                return name
        return "Other"
    if any("Fiction" in g for g in genres):
        return "Literature & fiction"
    if "Biography & Memoir" in genres:
        return "History, geography & biography"
    return "Uncategorized"


def clean(s):
    return re.sub(r"\s+", " ", (s or "").strip())


def title_sort(title, sortchar):
    """LibraryThing's sortcharacter is the 1-based index where sorting
    starts, so "The Gospel" with sortcharacter 5 sorts as "Gospel"."""
    try:
        skip = max(int(sortchar) - 1, 0)
    except (TypeError, ValueError):
        skip = 0
    return (title[skip:] or title).strip()


def isbn13(raw):
    """Normalise to ISBN-13, the number printed as the book's barcode.
    Anything that isn't a valid ISBN is kept as typed."""
    s = re.sub(r"[^0-9Xx]", "", raw or "").upper()
    if len(s) == 10 and s[:9].isdigit():
        core = "978" + s[:9]
    elif len(s) == 13 and s.isdigit():
        core = s[:12]
    else:
        return (raw or "").strip()
    check = (10 - sum(int(c) * (3 if i % 2 else 1)
                      for i, c in enumerate(core)) % 10) % 10
    return core + str(check)


def pick_isbn(b):
    isbn = b.get("isbn")
    if isinstance(isbn, dict):
        # "2" holds the ISBN-13 when LibraryThing has one.
        raw = isbn.get("2") or isbn.get("0") or ""
    elif isinstance(isbn, list) and isbn:
        raw = isbn[0]
    else:
        raw = b.get("originalisbn") or ""
    return isbn13(raw)


def first(v):
    if isinstance(v, list):
        return v[0] if v else ""
    return v or ""


def convert(record):
    authors = [a for a in record.get("authors", []) if isinstance(a, dict)]
    names = [clean(a.get("fl")) for a in authors if a.get("fl")]
    author_sort = clean(record.get("primaryauthor")) or (
        clean(authors[0].get("lf")) if authors else "")
    year = re.match(r"\d{4}", record.get("date") or "")
    ddc = first(record.get("ddc", {}).get("code")) if isinstance(
        record.get("ddc"), dict) else ""
    fmt = first(record.get("format"))
    title = clean(record.get("title"))
    return {
        "lt_books_id": record["books_id"],
        "title": title,
        "title_sort": title_sort(title, record.get("sortcharacter")),
        "authors": ", ".join(names),
        "author_sort": author_sort,
        "isbn": pick_isbn(record),
        "publication": clean(record.get("publication")),
        "year": year.group(0) if year else "",
        "ddc": ddc,
        "category": category_for(ddc, record.get("genre") or []),
        "language": first(record.get("language")),
        "series": first(record.get("series")),
        "format": fmt.get("text", "") if isinstance(fmt, dict) else "",
    }


def sql_literal(v):
    if v == "" or v is None:
        return "null"
    if isinstance(v, int):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def main(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    rows = []
    for record in sorted(data.values(), key=lambda r: int(r["books_id"])):
        base = convert(record)
        try:
            copies = max(int(record.get("copies") or 1), 1)
        except ValueError:
            copies = 1
        for n in range(1, copies + 1):
            rows.append({**base, "copy_number": n})

    (ROOT / "data").mkdir(exist_ok=True)
    with open(ROOT / "data/books.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS)
        w.writeheader()
        w.writerows(rows)

    sql_cols = [c for c in COLUMNS]
    lines = [
        "-- Generated by scripts/import_librarything.py. Do not edit by hand.",
        "-- Loads the LibraryThing catalog. Safe to re-run: existing copies",
        "-- (same lt_books_id and copy_number) are left alone.",
        "insert into public.books (" + ", ".join(sql_cols) + ") values",
    ]
    values = []
    for r in rows:
        vals = []
        for c in sql_cols:
            v = r[c]
            if c in ("copy_number", "year") and v != "":
                v = int(v)
            vals.append(sql_literal(v))
        values.append("  (" + ", ".join(vals) + ")")
    lines.append(",\n".join(values))
    lines.append("on conflict (lt_books_id, copy_number) do nothing;")
    (ROOT / "supabase").mkdir(exist_ok=True)
    (ROOT / "supabase/seed.sql").write_text("\n".join(lines) + "\n",
                                           encoding="utf-8")

    # Things a librarian should eyeball.
    report = []
    by_key = defaultdict(list)
    for record in data.values():
        key = (clean(record.get("title")).lower(),
               clean(record.get("primaryauthor")).lower())
        by_key[key].append(record["books_id"])
    dups = {k: v for k, v in by_key.items() if len(v) > 1}
    report.append(f"Titles: {len(data)}  Physical copies: {len(rows)}\n")
    report.append("Same title and author entered more than once "
                  "(may be real extra copies, or duplicates):")
    for (t, a), ids in sorted(dups.items()):
        report.append(f"  {t!r} / {a or 'no author'}  -> LibraryThing ids {', '.join(ids)}")
    report.append("\nNo author recorded:")
    for record in data.values():
        if not record.get("primaryauthor"):
            report.append(f"  {record['books_id']}: {clean(record.get('title'))}")
    report.append("\nCategory counts:")
    for cat, n in Counter(r["category"] for r in rows).most_common():
        report.append(f"  {n:4d}  {cat}")
    (ROOT / "data/import-report.txt").write_text("\n".join(report) + "\n",
                                                 encoding="utf-8")
    print(f"Wrote {len(rows)} copies of {len(data)} titles.")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
