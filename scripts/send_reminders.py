#!/usr/bin/env python3
"""Email borrowers about books that are due soon or overdue.

Run daily by .github/workflows/reminders.yml. The database decides who
needs an email today (see reminders_due() in the migration): three days
before a due date, then once a week while a book is overdue, for up to
five weeks. Each person gets at most one email, listing every book they
have out.

The emails are plain text from a real mailbox, with no HTML, images or
tracking, so they read and deliver like a personal note.

Environment:
    SUPABASE_SECRET_KEY   Supabase secret key (GitHub secret)
    SMTP_USER             SMTP login (GitHub secret). For Gmail, the address.
    SMTP_PASSWORD         SMTP password or key (GitHub secret). For Gmail, an app password.
    SMTP_FROM             optional, the From address; default SMTP_USER
    SMTP_HOST             optional, default smtp.gmail.com
    SMTP_PORT             optional, default 465 (SSL); any other port uses STARTTLS
    DRY_RUN=1             print the emails instead of sending them
"""

import json
import os
import re
import smtplib
import sys
import urllib.request
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
TZ = ZoneInfo("Europe/Istanbul")
SITE = "https://union-church.github.io/library/"
FROM_NAME = "UCI Library"


def rpc(url, key, name, args=None):
    req = urllib.request.Request(f"{url}/rest/v1/rpc/{name}",
                                 data=json.dumps(args or {}).encode(), method="POST")
    req.add_header("apikey", key)
    req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read()
        return json.loads(body) if body else None


def day(dt):
    return f"{dt:%A}, {dt.day} {dt:%B}"


def compose(books, today):
    """Subject and body for one borrower. books are sorted by due date."""
    dues = [datetime.fromisoformat(b["due_at"]).astimezone(TZ).date() for b in books]
    overdue = [d for d in dues if d < today]
    first = dues[0]
    many = len(books) > 1

    if overdue:
        subject = f"Library book{'s' if len(overdue) > 1 else ''} past due"
        opening = ("A note from the UCI office library: "
                   + ("some of your books are" if len(overdue) > 1 else "a book you borrowed is")
                   + " past the due date.")
    else:
        subject = (f"Library books, next due {day(first)}" if many
                   else f"Library book due {day(first)}")
        opening = ("A note from the UCI office library about the "
                   + ("books" if many else "book") + " you have checked out.")

    lines = []
    for b, due in zip(books, dues):
        who = f" by {b['authors']}" if b.get("authors") else ""
        if due < today:
            when = f"was due {day(due)}"
        elif due == today:
            when = "due today"
        else:
            when = f"due {day(due)}"
        lines.append(f"- {b['title']}{who}\n  {when}")

    body = f"""Hello,

{opening}

{chr(10).join(lines)}

When you have finished, please put {'them' if many else 'it'} in the return bin in the office and mark {'them' if many else 'it'} returned here:
{SITE}#/mine

If you need longer, just reply to this email. If you have already returned {'them' if many else 'it'}, thank you, and please ignore this note.

UCI Library

You are receiving this because this email address was used to check out books from the UCI office library.
"""
    return subject, body


def main():
    config = (ROOT / "site/config.js").read_text(encoding="utf-8")
    url = re.search(r'supabaseUrl:\s*"([^"]+)"', config).group(1).rstrip("/")
    key = os.environ.get("SUPABASE_SECRET_KEY")
    user = os.environ.get("SMTP_USER")
    password = os.environ.get("SMTP_PASSWORD")
    dry = os.environ.get("DRY_RUN") == "1"
    if not key or (not dry and not (user and password)):
        print("Reminder secrets are not set up yet; nothing sent.")
        return

    people = rpc(url, key, "reminders_due") or []
    if not people:
        print("No reminders due today.")
        return
    today = datetime.now(timezone.utc).astimezone(TZ).date()

    smtp = None
    if not dry:
        host = os.environ.get("SMTP_HOST") or "smtp.gmail.com"
        port = int(os.environ.get("SMTP_PORT") or 465)
        if port == 465:
            smtp = smtplib.SMTP_SSL(host, port, timeout=30)
        else:
            smtp = smtplib.SMTP(host, port, timeout=30)
            smtp.starttls()
        smtp.login(user, password)

    sent = failed = 0
    sender = os.environ.get("SMTP_FROM") or user or "library@example.org"
    for person in people:
        subject, body = compose(person["books"], today)
        msg = EmailMessage()
        msg["From"] = formataddr((FROM_NAME, sender))
        msg["To"] = person["email"]
        msg["Subject"] = subject
        msg["Date"] = formatdate(localtime=True)
        msg["Message-ID"] = make_msgid(domain=sender.split("@")[-1])
        msg.set_content(body)
        if dry:
            print(f"--- To: {person['email']}\nSubject: {subject}\n\n{body}")
            continue
        try:
            smtp.send_message(msg)
        except smtplib.SMTPException as e:
            failed += 1
            print(f"Could not send to one borrower: {e}", file=sys.stderr)
            continue
        rpc(url, key, "mark_reminded", {"p_loan_ids": [b["loan_id"] for b in person["books"]]})
        sent += 1

    if smtp:
        smtp.quit()
    print(f"Sent {sent} reminder(s)." + (f" {failed} failed." if failed else ""))
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
