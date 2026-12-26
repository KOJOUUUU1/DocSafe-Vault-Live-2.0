# DocSafe Vault — Updated with Expiry Date Tracking

Personal document management, AI consistency verification, and proactive expiry-date tracking prototype (Team **Windowers** — Techno India University × TalentFarm).

## What Was Added / Fixed

### New: Expiry Date Tracking & Reminders
- **AI Expiry Extraction (`app.py`):**
  - `/verify` now extracts `expiry_date` (`YYYY-MM-DD` or `null`), `document_type`, `confidence` (`high` / `uncertain`), and `note` for every uploaded document **in the same Gemini API call** (no extra API call).
  - Server-side `days_remaining` and `expiry_status` calculation (`Expired`, `Expiring Soon`, `Upcoming`, `Valid`, `Needs Review`, `No Expiry`).
  - Original filenames (including spaces) are mapped safely instead of breaking on `secure_filename()`.
  - New `/extract-expiry` endpoint lets users scan **1 or more documents** strictly for expiry dates (without needing 2 docs to compare).
  - Safe allowlisted routes (`/ui`, `/style.css`, `/script.js`) let you open the web app directly from Flask at `http://127.0.0.1:5000/ui`.
- **Database Schema (`database_setup.sql`):**
  - Complete idempotent SQL setup for both brand-new Supabase projects and Ayaan's existing project (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, RLS policies, and private `doc-vault` storage bucket policies).
  - Added columns: `expiry_date`, `expiry_source` (`none` / `ai_detected` / `manual` / `uncertain`), `expiry_note`, and `reminder_days` (`30` / `60` / `90`).
- **Frontend (`index.html`, `style.css`, `script.js`):**
  - Filled the empty 4th dashboard stat card with **Expiring / Expired** count + live **Expiry Alert Banner**.
  - Added **⏰ Expiry Reminders** sidebar tab (with live urgent count badge) grouped into *Expired*, *Due ≤ 30 days*, *Needs Manual Confirmation*, *31–60 days*, *61–90 days*, *Valid (>90 days)*, and *No Expiry*.
  - Added **Edit / Confirm Expiry Date** modal (handles blurry/uncertain OCR recovery + "does not expire" toggle + `30 / 60 / 90` day alert window).
  - Added Upload mode toggle (**Compare & Track Expiry (2+ docs)** vs **Scan Expiry Only (1+ doc)**) and optional manual expiry override.
  - Added **Expiry Date Check** section inside the Verification Report + **Export Action Checklist** & **Export Expiry Summary** downloads.
  - Added **Search & Category/Expiry filters** in *My Documents*.
  - Added **Try Demo Mode (Sample Data)** on the login screen (loads Ansh's Student Exchange Visa sample offline so anyone can test all features without API keys).
- **Bug Fixes:**
  - Fixed Recent Documents badge staying yellow even when status is `Consistent`.
  - Fixed hardcoded profile initial `"A"` — now shows logged-in user's name/email initial.
  - Graceful fallback banner if `database_setup.sql` hasn't been run yet in Supabase.
  - Replaced UTC date parsing with local-time date math to prevent off-by-one day bugs in IST.

## Quick Setup (Run Locally)

### 1. Configure Supabase Database (One Time)
1. Open your Supabase project → **SQL Editor**.
2. Paste the full contents of **`database_setup.sql`** and click **Run**.
   - Safe on **both** a new project and Ayaan's existing project (keeps existing rows).
3. If using your own Supabase project (not Ayaan's), update `SUPABASE_URL` and `SUPABASE_ANON_KEY` at the top of `script.js`.

### 2. Configure Gemini API Key (One Time)
1. Copy `.env.example` to `.env` inside `D:\Sudipta\DocSafe-Vault`.
2. Add your real key:
   ```env
   GEMINI_API_KEY=your_actual_gemini_api_key
   GEMINI_MODEL=gemini-3.5-flash-lite
   ```
   *(Never commit `.env` to GitHub — it is already in `.gitignore`.)*

### 3. Run the Backend & Open the Website
```powershell
cd D:\Sudipta\DocSafe-Vault
.\venv\Scripts\python.exe app.py
```
Then open **`http://127.0.0.1:5000/ui`** in your browser!
*(Or run VS Code Live Server on `index.html` at port `5500` — both work.)*

- To test instantly without Supabase/Gemini keys: click **Try Demo Mode (Sample Data)** on the login screen.
- In Demo Mode, try uploading a file with `"blur"` in the filename to test uncertain OCR recovery, or `"insurance"` to trigger an expired alert.

## Files Changed (to share back with Ayaan)
- `app.py` (updated)
- `index.html` (updated)
- `style.css` (updated)
- `script.js` (updated)
- `database_setup.sql` (new)
- `requirements.txt` (new)
- `.env.example` (new)
- `README.md` (new)
