"""
DocSafe Vault — Daily SMTP Email Expiry Reminders (No XAMPP required)
--------------------------------------------------------------------
Queries Supabase `public.documents` via REST using your service-role key,
finds documents expiring within each document's `reminder_days` window
that haven't been reminded yet (`reminded_at IS NULL`), sends an email via
SMTP, and marks `reminded_at` so users aren't spammed twice.

Run manually or schedule daily (Windows Task Scheduler / Render Cron Job):
    python send_reminders.py --dry-run
    python send_reminders.py
"""

import argparse
import datetime
import os
import smtplib
import sys
from email.message import EmailMessage

import requests
from dotenv import load_dotenv

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(BASE_DIR, ".env"))

RENEWAL_LINKS = {
    "passport": "https://www.passportindia.gov.in/",
    "driving licence": "https://parivahan.gov.in/",
    "driving license": "https://parivahan.gov.in/",
    "vehicle rc": "https://parivahan.gov.in/",
    "puc": "https://parivahan.gov.in/",
    "vehicle insurance": "https://parivahan.gov.in/",
    "health insurance": "https://irdai.gov.in/",
    "aadhaar": "https://myaadhaar.uidai.gov.in/",
    "pan": "https://www.protean-tinpan.com/",
    "voter": "https://voters.eci.gov.in/",
    "ration": "https://nfsa.gov.in/",
}


def get_renewal_url(doc):
    text = f"{doc.get('category', '')} {doc.get('display_name', '')} {doc.get('file_name', '')}".replace("_", " ").lower()
    for key, url in RENEWAL_LINKS.items():
        if key in text:
            return url
    return None


def fetch_due_documents(supabase_url, service_key):
    headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
    }
    url = f"{supabase_url}/rest/v1/documents"
    params = {
        "select": "id,user_id,file_name,display_name,category,expiry_date,reminder_days,owner_profile,folder_name,reminded_at",
        "expiry_date": "not.is.null",
        "reminded_at": "is.null",
    }
    res = requests.get(url, headers=headers, params=params, timeout=20)
    res.raise_for_status()

    today = datetime.date.today()
    due = []
    for doc in res.json():
        try:
            exp = datetime.date.fromisoformat(str(doc["expiry_date"])[:10])
        except ValueError:
            continue
        window = int(doc.get("reminder_days") or 30)
        days_left = (exp - today).days
        if days_left <= window:
            doc["_days_left"] = days_left
            doc["_exp_date"] = exp
            due.append(doc)
    return due


def get_user_email(supabase_url, service_key, user_id, cache):
    if user_id in cache:
        return cache[user_id]
    headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
    }
    res = requests.get(f"{supabase_url}/auth/v1/admin/users/{user_id}", headers=headers, timeout=15)
    if res.ok:
        email = res.json().get("email")
        cache[user_id] = email
        return email
    return None


def mark_reminded(supabase_url, service_key, doc_id):
    headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Content-Type": "application/json",
    }
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    res = requests.patch(
        f"{supabase_url}/rest/v1/documents?id=eq.{doc_id}",
        headers=headers,
        json={"reminded_at": now_iso},
        timeout=15,
    )
    res.raise_for_status()


def send_email(smtp_host, smtp_port, smtp_user, smtp_pass, from_email, to_email, doc):
    title = doc.get("display_name") or doc.get("file_name") or "Document"
    owner = doc.get("owner_profile") or "Self"
    exp = doc["_exp_date"]
    days_left = doc["_days_left"]
    renewal_url = get_renewal_url(doc)

    status_line = (
        f"EXPIRED {abs(days_left)} day(s) ago on {exp:%d/%m/%Y}."
        if days_left < 0
        else f"expires in {days_left} day(s) on {exp:%d/%m/%Y}."
    )

    body = [
        "Hello,",
        "",
        f"Reminder from DocSafe Vault ({owner}):",
        f"Your {doc.get('category', 'document')} — {title} — {status_line}",
    ]
    if doc.get("folder_name"):
        body.append(f"Folder: {doc['folder_name']}")
    if renewal_url:
        body.append(f"\nOfficial portal / renewal info: {renewal_url}")
    body.append("\nOpen DocSafe Vault to review or update the expiry date after renewal.")

    msg = EmailMessage()
    msg["Subject"] = f"DocSafe Vault Reminder: {title} ({exp:%d/%m/%Y})"
    msg["From"] = from_email
    msg["To"] = to_email
    msg.set_content("\n".join(body))

    with smtplib.SMTP(smtp_host, smtp_port, timeout=20) as server:
        server.starttls()
        server.login(smtp_user, smtp_pass)
        server.send_message(msg)


def main():
    parser = argparse.ArgumentParser(description="Send daily DocSafe Vault expiry reminders via SMTP.")
    parser.add_argument("--dry-run", action="store_true", help="Print due reminders without sending emails.")
    args = parser.parse_args()

    supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    service_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    smtp_host = os.getenv("SMTP_HOST", "smtp.gmail.com").strip()
    smtp_port = int(os.getenv("SMTP_PORT", "587"))
    smtp_user = os.getenv("SMTP_USER", "").strip()
    smtp_pass = os.getenv("SMTP_PASS", "").strip()
    from_email = os.getenv("FROM_EMAIL", smtp_user).strip()

    if not supabase_url or not service_key:
        print("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.")
        print("Add them to .env before running send_reminders.py.")
        return 0 if args.dry_run else 1

    if not args.dry_run and not (smtp_user and smtp_pass and from_email):
        print("Missing SMTP_USER / SMTP_PASS / FROM_EMAIL in .env.")
        return 1

    due_docs = fetch_due_documents(supabase_url, service_key)
    print(f"Found {len(due_docs)} document(s) due for reminder.")

    email_cache = {}
    sent = 0
    for doc in due_docs:
        to_email = get_user_email(supabase_url, service_key, doc["user_id"], email_cache)
        label = doc.get("display_name") or doc.get("file_name")
        if args.dry_run:
            print(f"[DRY RUN] Would remind {to_email or doc['user_id']} -> {label} ({doc['_days_left']}d)")
            continue
        if not to_email:
            print(f"Skipping {label}: no email found for user {doc['user_id']}")
            continue
        try:
            send_email(smtp_host, smtp_port, smtp_user, smtp_pass, from_email, to_email, doc)
            mark_reminded(supabase_url, service_key, doc["id"])
            sent += 1
            print(f"Sent reminder to {to_email} -> {label}")
        except Exception as err:
            print(f"Failed for {to_email} ({label}): {err}", file=sys.stderr)

    if not args.dry_run:
        print(f"Done. Sent {sent} reminder email(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
