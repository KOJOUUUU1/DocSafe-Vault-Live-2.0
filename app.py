import datetime
import json
import logging
import os
import re
import time

from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS
from google import genai
from google.genai import types
from werkzeug.utils import secure_filename


# =====================================================
# 1. CONFIGURATION
# =====================================================

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(BASE_DIR, ".env"))

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("DocSafeVault")

app = Flask(__name__)

# Allow local frontend dev servers plus any extra comma-separated origins from env
_extra_origins = [
    o.strip() for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()
]
CORS(
    app,
    resources={
        r"/*": {
            "origins": [
                "http://127.0.0.1:5500",
                "http://localhost:5500",
                "http://127.0.0.1:5000",
                "http://localhost:5000",
                "http://127.0.0.1:8000",
                "http://localhost:8000",
                "null",
                *_extra_origins,
            ]
        }
    },
)

# Maximum total request size: 100 MB
app.config["MAX_CONTENT_LENGTH"] = 100 * 1024 * 1024

# Active VaultIQ model chain (override primary via GEMINI_MODEL in .env)
MODEL_NAME = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
_FALLBACK_CANDIDATES = [
    MODEL_NAME,
    "gemini-3.5-flash",
    "gemini-3.6-flash",
    "gemini-3.1-flash-lite",
]
MODEL_CHAIN = list(dict.fromkeys([m for m in _FALLBACK_CANDIDATES if m]))

# Individual file size limit: 50 MB (matches Supabase Free Tier per-file cap)
MAX_FILE_SIZE = 50 * 1024 * 1024

ALLOWED_TYPES = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
}

# Magic-byte signatures to block spoofed / renamed malicious uploads
FILE_SIGNATURES = {
    ".pdf": (b"%PDF",),
    ".jpg": (b"\xff\xd8\xff",),
    ".jpeg": (b"\xff\xd8\xff",),
    ".png": (b"\x89PNG",),
}


@app.after_request
def add_security_headers(response):
    """Prevent sensitive document responses and API data from being cached."""
    if request.path.startswith(("/verify", "/extract-expiry", "/chat", "/health", "/api/")):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    return response


# =====================================================
# 2. GEMINI INITIALIZATION
# =====================================================

api_key = os.getenv("GEMINI_API_KEY", "").strip()
client = genai.Client(api_key=api_key) if api_key else None

if not client:
    logger.warning(
        "GEMINI_API_KEY missing. Copy .env.example to .env and add your key "
        "to enable AI verification and expiry extraction."
    )


def require_gemini_client():
    if not client:
        raise RuntimeError(
            "VaultIQ engine is not configured on the backend. "
            "Copy .env.example to .env and add your API key."
        )
    return client


def is_transient_ai_error(error):
    text = str(error).upper()
    return any(
        token in text
        for token in ("503", "UNAVAILABLE", "HIGH DEMAND", "429", "RESOURCE_EXHAUSTED", "OVERLOADED", "500", "INTERNAL")
    )


def is_invalid_doc_error(error):
    text = str(error).upper()
    return any(
        token in text
        for token in ("INVALID_ARGUMENT", "DOCUMENT HAS NO PAGES", "UNABLE TO PROCESS INPUT", "CORRUPTED", "MALFORMED", "BAD_REQUEST")
    )


def format_public_ai_error(error):
    if is_transient_ai_error(error):
        return (
            "VaultIQ is temporarily experiencing high demand. "
            "Please wait a few seconds and try again."
        )
    if is_invalid_doc_error(error):
        return (
            "This file appears corrupted or unreadable. "
            "Please upload a clear, valid PDF, JPG, or PNG file."
        )
    return "VaultIQ could not process the request right now. Please try again."


def call_dv_ai_with_fallback(gemini, contents, config):
    """Try primary model with retry, then fall back cleanly on 503/429 spikes."""
    last_error = None
    for model_id in MODEL_CHAIN:
        for attempt in range(2):
            try:
                logger.info("Sending request to VaultIQ model %s (attempt %s)", model_id, attempt + 1)
                return gemini.models.generate_content(
                    model=model_id,
                    contents=contents,
                    config=config,
                ), model_id
            except Exception as err:
                last_error = err
                if not is_transient_ai_error(err):
                    raise
                logger.warning(
                    "Transient VaultIQ error on %s (attempt %s): %s",
                    model_id,
                    attempt + 1,
                    err,
                )
                if attempt == 0:
                    time.sleep(1.2)
    raise last_error


# =====================================================
# 3. FILE VALIDATION & EXPIRY HELPERS
# =====================================================

def validate_file(uploaded_file):
    if not uploaded_file or not uploaded_file.filename:
        raise ValueError("Please upload a document.")

    original_name = os.path.basename(uploaded_file.filename).strip()
    safe_name = secure_filename(original_name) or "document"
    extension = os.path.splitext(safe_name)[1].lower()

    if extension not in ALLOWED_TYPES:
        raise ValueError(f"Unsupported file format: {original_name}")

    file_data = uploaded_file.read()

    if not file_data:
        raise ValueError(f"{original_name} is empty.")

    if len(file_data) > MAX_FILE_SIZE:
        raise ValueError(f"{original_name} exceeds the 50 MB file limit.")

    expected_sigs = FILE_SIGNATURES.get(extension, ())
    if expected_sigs and not any(file_data.startswith(sig) for sig in expected_sigs):
        raise ValueError(
            f"{original_name} does not look like a valid {extension.lstrip('.').upper()} file."
        )

    if len(file_data) < 16:
        raise ValueError(f"{original_name} appears corrupted or incomplete.")

    mime_type = ALLOWED_TYPES[extension]
    return original_name, safe_name, file_data, mime_type


def parse_iso_date(value):
    if not value or not isinstance(value, str):
        return None

    cleaned = value.strip()
    if cleaned.lower() in {"null", "none", "n/a", "na", "not applicable", ""}:
        return None

    try:
        parsed = datetime.date.fromisoformat(cleaned)
        return parsed.isoformat()
    except ValueError:
        return None


def compute_expiry_info(expiry_date_str, reminder_days=30):
    iso_date = parse_iso_date(expiry_date_str)
    if not iso_date:
        return {
            "expiry_date": None,
            "days_remaining": None,
            "expiry_status": "No Expiry",
        }

    today = datetime.date.today()
    expiry_date = datetime.date.fromisoformat(iso_date)
    days_remaining = (expiry_date - today).days

    if days_remaining < 0:
        status = "Expired"
    elif days_remaining <= reminder_days:
        status = "Expiring Soon"
    elif days_remaining <= 90:
        status = "Upcoming"
    else:
        status = "Valid"

    return {
        "expiry_date": iso_date,
        "days_remaining": days_remaining,
        "expiry_status": status,
    }


DATE_DMY_PATTERN = re.compile(r"\b(\d{1,2})[-./](\d{1,2})[-./](\d{4})\b")
DATE_YMD_PATTERN = re.compile(r"\b(\d{4})[-./](\d{1,2})[-./](\d{1,2})\b")


def normalize_dates_in_text(text):
    """Standardize any DD-MM-YYYY / DD.MM.YYYY / YYYY-MM-DD date in display text to DD/MM/YYYY."""
    if not isinstance(text, str):
        return text

    def ymd_repl(match):
        year, month, day = match.group(1), int(match.group(2)), int(match.group(3))
        if 1 <= month <= 12 and 1 <= day <= 31:
            return f"{day:02d}/{month:02d}/{year}"
        return match.group(0)

    def dmy_repl(match):
        day, month, year = int(match.group(1)), int(match.group(2)), match.group(3)
        if 1 <= day <= 31 and 1 <= month <= 12:
            return f"{day:02d}/{month:02d}/{year}"
        return match.group(0)

    result = DATE_YMD_PATTERN.sub(ymd_repl, text)
    result = DATE_DMY_PATTERN.sub(dmy_repl, result)
    return result


def normalize_person_name(value):
    """Convert 'SURNAME, GIVEN NAME' (e.g., Passport format) into 'GIVEN NAME SURNAME'."""
    if not isinstance(value, str):
        return value
    cleaned = " ".join(value.strip().split())
    if "," in cleaned:
        parts = [p.strip() for p in cleaned.split(",", 1)]
        if len(parts) == 2 and parts[0] and parts[1]:
            # Only flip when both sides look like name parts (no digits)
            if not re.search(r"\d", parts[0]) and not re.search(r"\d", parts[1]):
                return f"{parts[1]} {parts[0]}"
    return cleaned


def normalize_gender_value(value):
    """Standardize short gender codes (M/F/O) into full readable labels."""
    if not isinstance(value, str):
        return value
    cleaned = value.strip().lower().rstrip(".")
    mapping = {
        "m": "Male",
        "male": "Male",
        "f": "Female",
        "female": "Female",
        "t": "Transgender",
        "tg": "Transgender",
        "transgender": "Transgender",
        "o": "Other",
        "other": "Other",
    }
    return mapping.get(cleaned, value.strip())


def normalize_display_value(field_name, value):
    if value is None:
        return ""
    text = str(value)
    lower_field = str(field_name or "").lower()
    if "name" in lower_field:
        text = normalize_person_name(text)
    if "gender" in lower_field or "sex" in lower_field:
        text = normalize_gender_value(text)
    if any(k in lower_field for k in ("date", "dob", "birth", "valid", "expiry", "expire", "issue")):
        text = normalize_dates_in_text(text)
    else:
        text = normalize_dates_in_text(text)
    return text


def normalize_value_list(raw_values, field_name=""):
    """Normalize dict or list values from AI output into [{filename, value}]."""
    if isinstance(raw_values, dict):
        return [
            {"filename": str(k), "value": normalize_display_value(field_name, v)}
            for k, v in raw_values.items()
        ]
    if isinstance(raw_values, list):
        items = []
        for entry in raw_values:
            if isinstance(entry, dict):
                if "filename" in entry or "file_name" in entry:
                    val = entry.get("value") if entry.get("value") is not None else entry.get("extracted_value") or "Not available"
                    items.append({
                        "filename": str(entry.get("filename") or entry.get("file_name") or "Document"),
                        "value": normalize_display_value(field_name, val),
                    })
                else:
                    for k, v in entry.items():
                        items.append({"filename": str(k), "value": normalize_display_value(field_name, v)})
            else:
                items.append(normalize_display_value(field_name, entry))
        return items
    if raw_values is None:
        return []
    return [normalize_display_value(field_name, raw_values)]


def normalize_comparison_items(raw_items):
    """Ensure every matched/unmatched item uses {field, values: [{filename, value}]}."""
    if not isinstance(raw_items, list):
        return []
    normalized = []
    for item in raw_items:
        if isinstance(item, str):
            normalized.append(normalize_dates_in_text(item))
            continue
        if not isinstance(item, dict):
            normalized.append(normalize_dates_in_text(str(item)))
            continue
        field_name = str(item.get("field") or item.get("name") or item.get("label") or "Detail").strip()
        raw_vals = item.get("values")
        if raw_vals is None:
            raw_vals = item.get("document_values")
        if raw_vals is None and "value" in item:
            raw_vals = item.get("value")
        normalized.append({
            "field": field_name,
            "values": normalize_value_list(raw_vals, field_name),
        })
    return normalized


def normalize_expiry_entries(raw_entries, document_meta):
    """Map Gemini expiry extraction back to original uploaded filenames."""
    raw_entries = raw_entries if isinstance(raw_entries, list) else []

    by_safe = {}
    by_original = {}

    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        raw_name = str(entry.get("filename") or "").strip()
        if not raw_name:
            continue
        by_original[raw_name.lower()] = entry
        by_safe[secure_filename(raw_name).lower()] = entry

    normalized = []

    for meta in document_meta:
        orig_name = meta["original_name"]
        safe_name = meta["safe_name"]

        matched_entry = (
            by_original.get(orig_name.lower())
            or by_safe.get(safe_name.lower())
            or {}
        )

        raw_date = matched_entry.get("expiry_date")
        parsed_date = parse_iso_date(raw_date)
        raw_conf = str(matched_entry.get("confidence") or "").strip().lower()
        note = str(matched_entry.get("note") or "").strip()
        doc_type = str(matched_entry.get("document_type") or "Document").strip()

        if raw_date and not parsed_date:
            confidence = "uncertain"
            if not note:
                note = f"Could not parse detected date '{raw_date}'. Please confirm manually."
        elif raw_conf == "uncertain":
            confidence = "uncertain"
        elif raw_conf in {"high", "medium", "low"}:
            confidence = "uncertain" if raw_conf == "low" else "high"
        else:
            confidence = "high" if parsed_date else "none"

        expiry_info = compute_expiry_info(parsed_date)

        if confidence == "uncertain" and not parsed_date:
            expiry_info["expiry_status"] = "Needs Review"

        if not note:
            if confidence == "uncertain":
                note = "Date was blurry or ambiguous. Please review and enter manually."
            elif not parsed_date:
                note = "No expiry or valid-until date found on this document."

        normalized.append({
            "filename": orig_name,
            "document_type": doc_type,
            "expiry_date": expiry_info["expiry_date"],
            "days_remaining": expiry_info["days_remaining"],
            "expiry_status": expiry_info["expiry_status"],
            "confidence": confidence,
            "note": normalize_dates_in_text(note),
        })

    return normalized


def collect_uploaded_documents(file_list, min_count=1):
    non_empty = [f for f in file_list if f and f.filename]
    if len(non_empty) < min_count:
        label = "document" if min_count == 1 else "documents"
        raise ValueError(f"Please upload at least {min_count} valid {label}.")

    document_parts = []
    document_meta = []

    for uploaded_file in non_empty:
        original_name, safe_name, file_data, mime_type = validate_file(
            uploaded_file
        )
        document_meta.append({
            "original_name": original_name,
            "safe_name": safe_name,
        })
        document_parts.append(
            types.Part.from_bytes(
                data=file_data,
                mime_type=mime_type,
            )
        )
        logger.info("Received document: %s (%s bytes)", original_name, len(file_data))

    return document_parts, document_meta


# =====================================================
# 4. HEALTH CHECK & OPTIONAL SAFE UI SERVING
# =====================================================

@app.route("/health", methods=["GET"])
@app.route("/api/health", methods=["GET"])
def health_check():
    return jsonify({
        "message": "DocSafe Vault API is running.",
        "status": "online",
        "gemini_configured": bool(client),
        "model": MODEL_NAME,
        "today": datetime.date.today().isoformat(),
    }), 200


@app.route("/", methods=["GET"])
def home():
    # Return JSON for API clients/health probes, serve web app for browsers
    accept = request.headers.get("Accept", "")
    if "text/html" in accept or request.args.get("view") == "ui":
        return send_from_directory(BASE_DIR, "index.html")
    return health_check()


@app.route("/ui", methods=["GET"])
def serve_ui():
    return send_from_directory(BASE_DIR, "index.html")


@app.route("/style.css", methods=["GET"])
def serve_css():
    return send_from_directory(BASE_DIR, "style.css")


@app.route("/script.js", methods=["GET"])
def serve_js():
    return send_from_directory(BASE_DIR, "script.js")


@app.route("/manifest.json", methods=["GET"])
def serve_manifest():
    return send_from_directory(BASE_DIR, "manifest.json", mimetype="application/manifest+json")


@app.route("/sw.js", methods=["GET"])
def serve_sw():
    response = send_from_directory(BASE_DIR, "sw.js", mimetype="application/javascript")
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.route("/icon.svg", methods=["GET"])
def serve_icon():
    return send_from_directory(BASE_DIR, "icon.svg", mimetype="image/svg+xml")


# =====================================================
# 5. DOCUMENT CONSISTENCY + EXPIRY VERIFICATION
# =====================================================

@app.route("/verify", methods=["POST"])
def verify_documents():
    try:
        gemini = require_gemini_client()

        uploaded_files = request.files.getlist("documents")
        document_parts, document_meta = collect_uploaded_documents(
            uploaded_files, min_count=2
        )

        filenames_text = "\n".join(
            f"{i + 1}. {meta['original_name']}"
            for i, meta in enumerate(document_meta)
        )

        today_str = datetime.date.today().isoformat()

        prompt = f"""
You are the document consistency and expiry-date extraction engine
for DocSafe Vault.

Today's date is {today_str}.

Analyze the attached documents to:
(A) Compare personal details across the documents.
(B) Extract any expiry / valid-until / policy-end / renewal-due date on each document.

DOCUMENT FILENAMES:
{filenames_text}

Compare:
- Full name
- Date of birth
- Address
- Gender, where relevant
- Document numbers, where relevant
- Other shared personal details

CONSISTENCY RULES:
1. Associate every value with the exact filename listed above.
2. Do not treat missing information as a mismatch.
3. Do not invent or guess information.
4. Ignore harmless capitalization, punctuation, name-order (Surname/Given Name), and date-separator differences.
5. For Full Name, ALWAYS format in natural "GIVEN NAME SURNAME" order (never "SURNAME, GIVEN NAME" — for example, combine Passport Surname "GHOROI" and Given Name "SUSANTA" as "SUSANTA GHOROI").
6. For ALL dates shown in matched_information, unmatched_information, and summary, ALWAYS use the single format DD/MM/YYYY (use "/" only, never "-" or ".").
7. Handle rotated or sideways scanned images properly by reading them in their upright orientation.
8. Mark unreadable or uncertain information as uncertain.
9. A mismatch is not proof of fraud.
10. Never claim that a document is genuine or officially verified.

EXPIRY EXTRACTION RULES:
1. For EVERY filename listed above, return one item in "document_expiry_dates".
2. Convert expiry / valid-until / valid-through dates to strict ISO format YYYY-MM-DD.
3. Do NOT use Date of Birth or Date of Issue as the expiry date.
4. If a document type does not normally expire (e.g., Aadhaar, PAN, Birth Certificate, Marksheet, School Report Card), return "expiry_date": null, "confidence": "high", and explain briefly in "note".
5. If an expiry date is present but blurry, cropped, faded, or ambiguous (such as unclear DD/MM vs MM/DD), return "expiry_date": null, "confidence": "uncertain", and explain why in "note". Never guess.
6. For Indian documents, dates are usually DD/MM/YYYY.

DOCUMENT TYPE CLASSIFICATION RULES:
- Read the actual title, headings, and content of the document carefully — never guess from the school/college/govt logo alone.
- Academic docs:
  - "School Report Card" if it lists school subjects with term/periodic marks, grades, attendance, remarks, or promotion status.
  - "Class 10 Marksheet / Board Cert" or "Class 12 Marksheet / Board Cert" for secondary/higher-secondary board certificates.
  - "Semester Marksheet" or "Degree / Diploma Certificate" for college/university marksheets and degrees.
  - "College Bonafide" / "Bonafide Certificate" ONLY if it explicitly certifies the student is currently enrolled/studying (e.g., "bonafide student" or "is studying in").
  - "Transfer / Migration Certificate", "Character Certificate", "Student ID Card", "Admit Card / Hall Ticket", "Fee Receipt".
- Identity & Civil: "Aadhaar Card", "PAN Card", "Passport", "Visa", "Voter ID (EPIC)", "Ration Card", "Birth Certificate", "Marriage Certificate", "Death Certificate", "Domicile / Residence Certificate", "Caste Certificate", "Income Certificate", "Disability Certificate (UDID)", "Senior Citizen Card", "OCI / PIO Card", "Arms Licence", "Police Clearance Certificate".
- Transport & Vehicle: "Driving Licence", "Vehicle RC", "PUC Certificate", "Vehicle Insurance", "FASTag Details", "Road Tax Receipt", "Fitness Certificate", "Vehicle Service Record", "International Driving Permit".
- Finance, Tax & Business: "Bank Passbook / Cancelled Cheque", "Bank Statement", "ITR Acknowledgement", "Form 16 / 26AS", "FD / RD Receipt", "LIC / Life Insurance Policy", "Mutual Fund / Demat Statement", "PPF / EPF / UAN Record", "Loan Agreement / NOC", "EMI / Repayment Receipt", "Credit Card Statement", "GST Registration / Return", "Trade / Business Licence", "Udyam / MSME Certificate", "Offer / Appointment Letter", "Experience / Relieving Letter", "Salary Slip / Form 16".
- Property, Home & Utilities: "Property Deed / Sale Deed", "Mutation / Porcha / Khata", "Property Tax Receipt", "Rent / Lease Agreement", "Electricity Bill", "Water Bill", "Gas Connection / LPG Booklet", "Broadband / Postpaid Bill", "Society Maintenance Receipt", "Home Insurance Policy", "Home Loan Document", "Building Plan / NOC".
- Health & Medical: "Health Insurance Policy", "Ayushman Bharat / ABHA Card", "Vaccination Certificate", "Medical Prescription", "Lab / Diagnostic Report", "Hospital Discharge Summary", "Medical Bill / Claim Receipt", "Eye / Dental Record".
- Daily Life & Legal: "Warranty Card", "Purchase Invoice / Bill", "Mobile / Laptop IMEI Bill", "Gold / Jewellery Invoice", "Travel Ticket / Boarding Pass", "Hotel / Tour Booking", "Affidavit / Notary Document", "Will / Power of Attorney", "Pet Vaccination Record", "Subscription / Membership Card".
- Never use vague labels like "Document" or "Travel / Visa" when a specific type above matches.

Return JSON in this exact structure:

{{
    "overall_status": "Match",
    "summary": "Short explanation covering consistency and any expired/expiring documents.",
    "matched_information": [
        {{
            "field": "Full Name",
            "values": [
                {{"filename": "exact filename from list above", "value": "extracted value"}}
            ]
        }}
    ],
    "unmatched_information": [
        {{
            "field": "Date of Birth",
            "values": [
                {{"filename": "exact filename from list above", "value": "extracted value"}}
            ]
        }}
    ],
    "missing_information": [
        {{
            "field": "Address",
            "filenames": ["exact filename where missing"]
        }}
    ],
    "uncertain_information": [
        {{
            "field": "Field or date name",
            "reason": "Why it could not be read confidently"
        }}
    ],
    "document_expiry_dates": [
        {{
            "filename": "exact filename from list above",
            "document_type": "specific type: Passport, Driving Licence, Aadhaar Card, PAN Card, Voter ID, Vehicle RC, PUC Certificate, Vehicle Insurance, Health Insurance, School Report Card, Marksheet, College Bonafide Certificate, Transfer Certificate, Warranty Bill, Rent Agreement, Medical Prescription, Tax / Bank Statement, Fee Receipt, Birth Certificate, etc.",
            "expiry_date": "YYYY-MM-DD or null",
            "confidence": "high or uncertain",
            "note": "Short explanation of what was found or why it could not be read."
        }}
    ]
}}

Use only Match, Mismatch, or Inconclusive for overall_status.
Return only valid JSON.
"""

        response, used_model = call_dv_ai_with_fallback(
            gemini,
            [prompt, *document_parts],
            types.GenerateContentConfig(
                response_mime_type="application/json",
                temperature=0.1,
            ),
        )
        logger.info("VaultIQ verification succeeded using %s", used_model)

        if not response.text:
            raise ValueError("Gemini returned an empty response.")

        result = json.loads(response.text)

        if not isinstance(result, dict):
            raise ValueError("Gemini returned an invalid JSON structure.")

        if result.get("overall_status") not in ["Match", "Mismatch", "Inconclusive"]:
            result["overall_status"] = "Inconclusive"

        result["summary"] = normalize_dates_in_text(result.get("summary") or "Analysis completed.")
        result["matched_information"] = normalize_comparison_items(result.get("matched_information"))
        result["unmatched_information"] = normalize_comparison_items(result.get("unmatched_information"))
        result.setdefault("missing_information", [])
        result.setdefault("uncertain_information", [])
        result["document_expiry_dates"] = normalize_expiry_entries(
            result.get("document_expiry_dates"), document_meta
        )
        result["today"] = today_str

        logger.info("Gemini document verification + expiry scan completed.")
        return jsonify(result), 200

    except ValueError as error:
        logger.warning("Document verification validation error: %s", error)
        return jsonify({"error": str(error), "error_type": "ValidationError"}), 400

    except RuntimeError as error:
        logger.error("Configuration error: %s", error)
        return jsonify({"error": str(error), "error_type": "ConfigurationError"}), 503

    except Exception as error:
        logger.exception("DOCUMENT VERIFICATION FAILED")
        if is_transient_ai_error(error):
            status_code = 503
            err_type = "ServiceUnavailable"
        elif is_invalid_doc_error(error):
            status_code = 400
            err_type = "InvalidDocument"
        else:
            status_code = 500
            err_type = type(error).__name__
        return jsonify({
            "error": format_public_ai_error(error),
            "error_type": err_type,
        }), status_code


# =====================================================
# 6. SINGLE OR MULTI-DOCUMENT EXPIRY EXTRACTION
# =====================================================

@app.route("/extract-expiry", methods=["POST"])
def extract_expiry():
    try:
        gemini = require_gemini_client()

        uploaded_files = request.files.getlist("documents")
        document_parts, document_meta = collect_uploaded_documents(
            uploaded_files, min_count=1
        )

        filenames_text = "\n".join(
            f"{i + 1}. {meta['original_name']}"
            for i, meta in enumerate(document_meta)
        )

        today_str = datetime.date.today().isoformat()

        prompt = f"""
You are the document expiry-date extraction engine for DocSafe Vault.
Today's date is {today_str}.

Inspect each attached document carefully (handle rotated/sideways scans in their upright orientation) and extract:
1. Specific document type based on the actual title/headings/content — cover any Indian household document accurately (e.g., "Aadhaar Card", "PAN Card", "Passport", "Visa", "Voter ID (EPIC)", "Ration Card", "Birth Certificate", "Marriage Certificate", "Domicile / Residence Certificate", "Caste Certificate", "Income Certificate", "Driving Licence", "Vehicle RC", "PUC Certificate", "Vehicle Insurance", "Road Tax Receipt", "School Report Card", "Class 10 Marksheet / Board Cert", "Class 12 Marksheet / Board Cert", "Semester Marksheet", "Degree / Diploma Certificate", "College Bonafide", "Transfer / Migration Certificate", "Offer / Appointment Letter", "Salary Slip / Form 16", "Bank Statement", "ITR Acknowledgement", "FD / RD Receipt", "LIC / Life Insurance Policy", "PPF / EPF / UAN Record", "GST Registration / Return", "Trade / Business Licence", "Udyam / MSME Certificate", "Property Deed / Sale Deed", "Mutation / Porcha / Khata", "Property Tax Receipt", "Rent / Lease Agreement", "Electricity Bill", "Water Bill", "Gas Connection / LPG Booklet", "Health Insurance Policy", "Ayushman Bharat / ABHA Card", "Vaccination Certificate", "Medical Prescription", "Lab / Diagnostic Report", "Hospital Discharge Summary", "Warranty Card", "Purchase Invoice / Bill", "Gold / Jewellery Invoice", "Affidavit / Notary Document", "Fee Receipt"). Do NOT use vague labels like "Document" or "Travel / Visa".
2. Expiry / valid-until / policy-end / renewal-due date.

DOCUMENT FILENAMES:
{filenames_text}

RULES:
1. Return one entry per filename listed above in "document_expiry_dates".
2. Use the exact filename from the list above.
3. Convert expiry_date to strict ISO format YYYY-MM-DD (Indian documents usually use DD/MM/YYYY).
4. Do NOT mistake Date of Birth or Date of Issue for the expiry date.
5. If a document does not expire (e.g., Aadhaar Card, PAN Card, School Report Card, Marksheet, Birth Certificate), set "expiry_date": null and "confidence": "high".
6. If a date is blurry, cropped, faded, or ambiguous, set "expiry_date": null, "confidence": "uncertain", and explain why in "note". Never guess.
7. Classification accuracy: If a document shows subjects, marks, grades, attendance, or exam results, label it "School Report Card" or "Marksheet" — NEVER "Bonafide Certificate". Only use "Bonafide Certificate" if it explicitly states the person is a bonafide/currently enrolled student.

Return ONLY valid JSON:
{{
    "document_expiry_dates": [
        {{
            "filename": "exact filename",
            "document_type": "specific type like Passport, Driving Licence, Aadhaar Card, PAN Card, Vehicle Insurance",
            "expiry_date": "YYYY-MM-DD or null",
            "confidence": "high or uncertain",
            "note": "Brief explanation"
        }}
    ]
}}
"""

        response, used_model = call_dv_ai_with_fallback(
            gemini,
            [prompt, *document_parts],
            types.GenerateContentConfig(
                response_mime_type="application/json",
                temperature=0.1,
            ),
        )
        logger.info("VaultIQ expiry extraction succeeded using %s", used_model)

        if not response.text:
            raise ValueError("Gemini returned an empty response.")

        result = json.loads(response.text)
        entries = normalize_expiry_entries(
            result.get("document_expiry_dates") if isinstance(result, dict) else [],
            document_meta,
        )

        return jsonify({
            "document_expiry_dates": entries,
            "today": today_str,
        }), 200

    except ValueError as error:
        return jsonify({"error": str(error), "error_type": "ValidationError"}), 400

    except RuntimeError as error:
        return jsonify({"error": str(error), "error_type": "ConfigurationError"}), 503

    except Exception as error:
        logger.exception("EXPIRY EXTRACTION FAILED")
        if is_transient_ai_error(error):
            status_code = 503
            err_type = "ServiceUnavailable"
        elif is_invalid_doc_error(error):
            status_code = 400
            err_type = "InvalidDocument"
        else:
            status_code = 500
            err_type = type(error).__name__
        return jsonify({
            "error": format_public_ai_error(error),
            "error_type": err_type,
        }), status_code


# =====================================================
# 6B. VAULTIQ HELP CHATBOT
# =====================================================

@app.route("/chat", methods=["POST"])
def vaultiq_chat():
    try:
        gemini = require_gemini_client()
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({"error": "Invalid JSON request body."}), 400

        user_message = str(data.get("message") or "").strip()
        if not user_message:
            return jsonify({"error": "Please enter a question."}), 400
        if len(user_message) > 2000:
            return jsonify({"error": "Message is too long (max 2000 characters)."}), 400

        history = data.get("history") if isinstance(data.get("history"), list) else []
        doc_summary = str(data.get("context") or "").strip()[:2000]
        today_str = datetime.date.today().isoformat()

        history_lines = []
        for turn in history[-8:]:
            if not isinstance(turn, dict):
                continue
            role = "User" if turn.get("role") == "user" else "VaultIQ"
            text = str(turn.get("text") or "").strip()[:600]
            if text:
                history_lines.append(f"{role}: {text}")
        history_block = "\n".join(history_lines) if history_lines else "None yet."

        context_block = (
            f"USER'S CURRENT VAULT SUMMARY (metadata only, no raw IDs):\n{doc_summary}"
            if doc_summary
            else "USER'S CURRENT VAULT SUMMARY: Not shared or empty."
        )

        prompt = f"""
You are VaultIQ, the friendly, practical document assistant built into DocSafe Vault.
Today's date is {today_str}.

Help users with:
- Fixing cross-document mismatches (e.g., name spelling or DOB differences on Aadhaar, PAN, Passport, Marksheets, College Bonafide Certificates).
- Renewing expiring documents in India (official portals like Passport Seva passportindia.gov.in, Parivahan parivahan.gov.in, myAadhaar myaadhaar.uidai.gov.in, Protean PAN protean-tinpan.com, DigiLocker digilocker.gov.in, NFSA nfsa.gov.in), typical steps, and supporting proofs needed.
- Checking which of their saved documents are expired or expiring soon using the vault summary below.
- Using DocSafe Vault features (Upload, Verification, Expiry Reminders, Settings).

RULES:
1. Keep answers clear, concise, and step-by-step (short bullets when helpful).
2. Always format dates as DD/MM/YYYY.
3. Never invent fake laws, fees, or exact processing guarantees — tell users to verify final rules on official portals.
4. Reply in the same language style as the user (English, or simple Hinglish/Banglish if the user asks in that language).
5. Never ask users to paste sensitive ID numbers, passwords, or OTPs into chat.

{context_block}

RECENT CONVERSATION:
{history_block}

User: {user_message}
VaultIQ:
"""

        response, used_model = call_dv_ai_with_fallback(
            gemini,
            prompt,
            types.GenerateContentConfig(
                temperature=0.35,
            ),
        )
        logger.info("VaultIQ chat reply generated using %s", used_model)

        reply = (response.text or "").strip()
        if not reply:
            raise ValueError("VaultIQ returned an empty reply.")

        return jsonify({"reply": reply, "model": "VaultIQ"}), 200

    except ValueError as error:
        return jsonify({"error": str(error), "error_type": "ValidationError"}), 400

    except RuntimeError as error:
        return jsonify({"error": str(error), "error_type": "ConfigurationError"}), 503

    except Exception as error:
        logger.exception("VAULTIQ CHAT FAILED")
        status_code = 503 if is_transient_ai_error(error) else 500
        return jsonify({
            "error": format_public_ai_error(error),
            "error_type": "ServiceUnavailable" if status_code == 503 else type(error).__name__,
        }), status_code


# =====================================================
# 7. FILE SIZE ERROR HANDLER
# =====================================================

@app.errorhandler(413)
def file_too_large(error):
    return jsonify({
        "error": "Total upload size cannot exceed 100 MB."
    }), 413


# =====================================================
# 8. START FLASK SERVER
# =====================================================

if __name__ == "__main__":
    port = int(os.getenv("PORT", "5000"))
    host = os.getenv("HOST", "127.0.0.1")
    logger.info("Starting DocSafe Vault API on http://%s:%s ...", host, port)
    app.run(host=host, port=port, debug=False)
