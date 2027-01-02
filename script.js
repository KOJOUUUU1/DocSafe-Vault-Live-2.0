// ==========================================
// DOCSAFE VAULT - MAIN JAVASCRIPT
// Includes: Supabase Vault, AI Verification,
//           Expiry Date Tracking & Reminders,
//           Manual OCR Confirmation & Demo Mode
// ==========================================

// ---------- SUPABASE & API CONFIGURATION ----------

const SUPABASE_URL = "https://rjnwrienbyjdyruppxow.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_WuieaLGPtkO5eYwooLtC9w_jimBZWJz";

const supabaseClient =
    window.supabase && SUPABASE_URL && SUPABASE_ANON_KEY
        ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
        : null;

const BUCKET_NAME = "doc-vault";

// Automatically use same origin when hosted or served from Flask; use localhost:5000 only for Live Server / file://
const API_URL =
    window.location.protocol === "file:" || window.location.port === "5500"
        ? "http://127.0.0.1:5000"
        : window.location.origin;

let documents = [];
let verificationReport = null;
let verificationHistory = [];
let activeHistoryId = null;
let verificationSource = "direct"; // "upload" | "documents" | "direct"
let uploadMode = "verify"; // "verify" | "expiry"
let isDemoMode = false;
let hasExpiryColumns = true;
let hasPhase3Columns = true;
let selectedUploadFiles = [];

function buildSmartDocumentName(docType, ownerProfile, expiryDate, originalFileName) {
    const extMatch = String(originalFileName || "").match(/(\.[a-z0-9]+)$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : "";
    const baseType = String(docType || "Document")
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "Document";
    const owner = String(ownerProfile || "Self")
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "Self";
    const expYear = expiryDate && /^\d{4}-\d{2}-\d{2}/.test(expiryDate)
        ? `_Exp${expiryDate.slice(0, 4)}`
        : "";
    return `${baseType}_${owner}${expYear}${ext}`;
}

function downloadExpiryICS(doc) {
    if (!doc?.expiry_date) {
        showToast("Set an expiry date first before adding to calendar.", "warning");
        return;
    }
    const cleanDate = String(doc.expiry_date).slice(0, 10).replace(/-/g, "");
    const nextDateObj = parseLocalDate(doc.expiry_date);
    if (!nextDateObj) {
        showToast("Invalid expiry date.", "error");
        return;
    }
    nextDateObj.setDate(nextDateObj.getDate() + 1);
    const endDate = formatLocalISO(nextDateObj).replace(/-/g, "");
    const remDays = Number(doc.reminder_days) || 30;
    const title = `${doc.display_name || doc.file_name} (${getDocDisplayType(doc)}) — Expiry`;
    const descParts = [
        `DocSafe Vault reminder for ${doc.owner_profile || "Self"}.`,
        doc.folder_name ? `Folder: ${doc.folder_name}.` : "",
        doc.physical_location ? `Physical copy: ${doc.physical_location}.` : ""
    ].filter(Boolean);
    const renewal = getRenewalInfo(doc);
    if (renewal?.url) descParts.push(`Official portal: ${renewal.url}`);

    const uid = `${doc.id || Date.now()}@docsafe-vault`;
    const dtstamp = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
    const escICS = (s) => String(s || "").replace(/[\\,;]/g, "\\$&").replace(/\n/g, "\\n");

    const ics = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//DocSafe Vault//Expiry Tracker//EN",
        "CALSCALE:GREGORIAN",
        "BEGIN:VEVENT",
        `UID:${uid}`,
        `DTSTAMP:${dtstamp}`,
        `DTSTART;VALUE=DATE:${cleanDate}`,
        `DTEND;VALUE=DATE:${endDate}`,
        `SUMMARY:${escICS(title)}`,
        `DESCRIPTION:${escICS(descParts.join(" "))}`,
        "BEGIN:VALARM",
        `TRIGGER:-P${remDays}D`,
        "ACTION:DISPLAY",
        `DESCRIPTION:${escICS(`Reminder: ${title} is due in ${remDays} days.`)}`,
        "END:VALARM",
        "END:VEVENT",
        "END:VCALENDAR"
    ].join("\r\n");

    const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${(doc.display_name || doc.file_name || "document").replace(/[^a-zA-Z0-9._-]/g, "_")}_expiry.ics`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showToast(`Calendar reminder (.ics) downloaded — alert ${remDays}d before expiry!`, "success");
}

function isMissingPhase3ColumnError(error) {
    const msg = String(error?.message || error?.details || "").toLowerCase();
    return (
        error?.code === "PGRST204" ||
        error?.code === "42703" ||
        msg.includes("owner_profile") ||
        msg.includes("folder_name") ||
        msg.includes("physical_location") ||
        msg.includes("display_name")
    );
}
let backendGeminiReady = false;
let previewRotationDeg = 0;
const localFilePreviews = new Map();

function normalizeDisplayDates(text) {
    if (text === null || text === undefined) return "";
    let s = String(text);
    // YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD -> DD/MM/YYYY
    s = s.replace(/\b(\d{4})[-./](\d{1,2})[-./](\d{1,2})\b/g, (m, y, mo, d) => {
        const mNum = Number(mo), dNum = Number(d);
        if (mNum >= 1 && mNum <= 12 && dNum >= 1 && dNum <= 31) {
            return `${String(dNum).padStart(2, "0")}/${String(mNum).padStart(2, "0")}/${y}`;
        }
        return m;
    });
    // DD-MM-YYYY / DD.MM.YYYY -> DD/MM/YYYY
    s = s.replace(/\b(\d{1,2})[-./](\d{1,2})[-./](\d{4})\b/g, (m, d, mo, y) => {
        const dNum = Number(d), mNum = Number(mo);
        if (dNum >= 1 && dNum <= 31 && mNum >= 1 && mNum <= 12) {
            return `${String(dNum).padStart(2, "0")}/${String(mNum).padStart(2, "0")}/${y}`;
        }
        return m;
    });
    return s;
}

function normalizeDisplayPersonName(text) {
    const cleaned = String(text ?? "").replace(/\s+/g, " ").trim();
    if (cleaned.includes(",")) {
        const parts = cleaned.split(",").map(p => p.trim());
        if (parts.length === 2 && parts[0] && parts[1] && !/\d/.test(parts[0]) && !/\d/.test(parts[1])) {
            return `${parts[1]} ${parts[0]}`;
        }
    }
    return cleaned;
}

function normalizeDisplayGender(text) {
    const key = String(text ?? "").trim().toLowerCase().replace(/\.$/, "");
    const map = {
        m: "Male",
        male: "Male",
        f: "Female",
        female: "Female",
        t: "Transgender",
        tg: "Transgender",
        transgender: "Transgender",
        o: "Other",
        other: "Other"
    };
    return map[key] || String(text ?? "");
}

function formatReportValue(fieldName, value) {
    const raw = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "Not available");
    const lowerField = String(fieldName || "").toLowerCase();
    const withDates = normalizeDisplayDates(raw);
    if (lowerField.includes("gender") || lowerField.includes("sex")) {
        return normalizeDisplayGender(withDates);
    }
    return lowerField.includes("name") ? normalizeDisplayPersonName(withDates) : withDates;
}

function saveReportToHistory(result, sourceLabel = "Latest Check") {
    if (!result) return;
    const files = Array.isArray(result.document_expiry_dates)
        ? result.document_expiry_dates.map(e => e.filename).filter(Boolean)
        : [];
    const entry = {
        id: `rep-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        timestamp: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
        label: sourceLabel,
        status: result.overall_status || (result.expiry_only ? "Expiry Scan" : "Inconclusive"),
        files,
        report: result
    };
    verificationHistory.unshift(entry);
    if (verificationHistory.length > 10) verificationHistory.length = 10;
    activeHistoryId = entry.id;
    renderHistorySwitcher();
}

function findHistoryForFile(filename) {
    return verificationHistory.find(h => h.files.includes(filename)) || null;
}

function updateVerificationFlowUI() {
    const navEl = document.querySelector(".sidebar-nav");
    const arrowDocs = document.getElementById("arrow-from-documents");
    const arrowUpload = document.getElementById("arrow-from-upload");
    const sourceDot = document.getElementById("nav-verify-source-tag");
    const flowBanner = document.getElementById("verification-flow-banner");

    if (navEl) {
        navEl.classList.remove("from-upload", "from-documents");
    }
    if (arrowDocs) arrowDocs.style.display = "none";
    if (arrowUpload) arrowUpload.style.display = "none";
    if (sourceDot) {
        sourceDot.style.display = "none";
        sourceDot.className = "nav-source-dot";
        sourceDot.textContent = "";
    }
    if (flowBanner) {
        flowBanner.style.display = "none";
        flowBanner.className = "flow-indicator-banner";
        flowBanner.innerHTML = "";
    }

    if (!verificationReport || currentPageId !== "verification") return;

    if (verificationSource === "upload") {
        navEl?.classList.add("from-upload");
        if (arrowUpload) arrowUpload.style.display = "inline-grid";
        if (sourceDot) {
            sourceDot.classList.add("upload");
            sourceDot.textContent = "Recent";
            sourceDot.style.display = "inline-block";
        }
        if (flowBanner) {
            flowBanner.classList.add("from-upload");
            flowBanner.innerHTML = `
                <span class="flow-arrow-pill">⬆️ Upload Documents  →  🔍 Verification</span>
                <span>Showing your most recent uploaded document check.</span>
            `;
            flowBanner.style.display = "flex";
        }
    } else if (verificationSource === "documents") {
        navEl?.classList.add("from-documents");
        if (arrowDocs) arrowDocs.style.display = "inline-grid";
        if (sourceDot) {
            sourceDot.classList.add("documents");
            sourceDot.textContent = "Saved";
            sourceDot.style.display = "inline-block";
        }
        if (flowBanner) {
            flowBanner.classList.add("from-documents");
            flowBanner.innerHTML = `
                <span class="flow-arrow-pill">📁 My Documents  →  🔍 Verification</span>
                <span>Opened saved verification report from your document vault.</span>
            `;
            flowBanner.style.display = "flex";
        }
    }
}

function renderHistorySwitcher() {
    const bar = document.getElementById("verification-history-bar");
    if (!bar) return;
    if (verificationHistory.length <= 1) {
        bar.style.display = "none";
        bar.innerHTML = "";
        return;
    }
    bar.style.display = "flex";
    bar.innerHTML = verificationHistory.map(item => `
        <button type="button"
            class="history-chip ${item.id === activeHistoryId ? "active" : ""}"
            data-history-id="${escapeHTML(item.id)}">
            ${escapeHTML(item.label)} · ${escapeHTML(item.status)} (${escapeHTML(item.timestamp)})
        </button>
    `).join("");
}

document.getElementById("verification-history-bar")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-history-id]");
    if (!chip) return;
    const entry = verificationHistory.find(h => h.id === chip.dataset.historyId);
    if (!entry) return;
    activeHistoryId = entry.id;
    verificationReport = entry.report;
    verificationSource = entry.label.toLowerCase().includes("upload") ? "upload" : "documents";
    displayVerificationReport(entry.report);
    renderHistorySwitcher();
    updateVerificationFlowUI();
    if (pageId === "settings") {
        populateSettingsPage();
    }
});

function registerLocalPreviews(files) {
    Array.from(files || []).forEach(file => {
        const existing = localFilePreviews.get(file.name);
        if (existing?.url) {
            try { URL.revokeObjectURL(existing.url); } catch {}
        }
        const isImage = file.type.startsWith("image/") || /\.(png|jpe?g)$/i.test(file.name);
        const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
        localFilePreviews.set(file.name, {
            url: URL.createObjectURL(file),
            isImage,
            isPdf
        });
    });
}

function openLocalPreviewModal(filename, docType) {
    const preview = localFilePreviews.get(filename);
    const modal = document.getElementById("preview-modal");
    const titleEl = document.getElementById("preview-modal-title");
    const subEl = document.getElementById("preview-modal-subtitle");
    const bodyEl = document.getElementById("preview-modal-body");

    if (!preview || !modal || !bodyEl) {
        showToast("Preview unavailable for this file.", "info");
        return;
    }

    titleEl.textContent = docType || "Document Preview";
    subEl.textContent = filename;
    previewRotationDeg = 0;

    const rotateBtn = document.getElementById("preview-rotate-btn");
    if (rotateBtn) rotateBtn.style.display = preview.isImage ? "inline-block" : "none";

    if (preview.isImage) {
        bodyEl.innerHTML = `<img id="preview-modal-img" src="${escapeHTML(preview.url)}" alt="${escapeHTML(docType || filename)}">`;
    } else if (preview.isPdf) {
        bodyEl.innerHTML = `<iframe src="${escapeHTML(preview.url)}" title="${escapeHTML(filename)}"></iframe>`;
    } else {
        bodyEl.innerHTML = `<p class="muted-empty">Cannot preview this file type inline.</p>`;
    }

    modal.style.display = "flex";
    if (!history.state?.modal) {
        history.pushState(
            {
                page: currentPageId,
                source: verificationSource,
                historyId: activeHistoryId,
                modal: "preview"
            },
            "",
            `#${currentPageId}`
        );
    }
}

document.getElementById("preview-rotate-btn")?.addEventListener("click", () => {
    const img = document.getElementById("preview-modal-img");
    if (!img) return;
    previewRotationDeg = (previewRotationDeg + 90) % 360;
    img.style.transform = `rotate(${previewRotationDeg}deg)`;
});

function closePreviewModal() {
    closeAllModals(false);
}

document.getElementById("preview-modal-close")?.addEventListener("click", closePreviewModal);
document.getElementById("preview-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "preview-modal") closePreviewModal();
});

async function checkBackendStatus() {
    try {
        const res = await fetch(`${API_URL}/`, { method: "GET" });
        if (!res.ok) return false;
        const data = await res.json();
        backendGeminiReady = Boolean(data.gemini_configured);
        return backendGeminiReady;
    } catch {
        backendGeminiReady = false;
        return false;
    }
}


// ---------- AUTHENTICATION UI ----------

const authStyle = document.createElement("style");

authStyle.textContent = `
    #auth-screen {
        position: fixed;
        inset: 0;
        z-index: 99999;
        background: linear-gradient(135deg, #10213d 0%, #1d4e78 100%);
        display: flex;
        align-items: flex-start;
        justify-content: center;
        overflow-y: auto;
        padding: 18px;
        font-family: 'Inter', Arial, sans-serif;
    }

    .auth-card {
        background: white;
        padding: 24px 28px;
        border-radius: 16px;
        width: 100%;
        max-width: 420px;
        margin: auto;
        box-shadow: 0 18px 45px rgba(0,0,0,.22);
    }

    .auth-card h1 {
        margin: 0 0 5px;
        color: #10213d;
        font-size: 22px;
    }

    .auth-tabs {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 6px;
        background: #f1f5f9;
        padding: 4px;
        border-radius: 10px;
        margin: 12px 0 16px;
    }

    .auth-tab-btn {
        background: transparent !important;
        color: #475569 !important;
        padding: 9px !important;
        border-radius: 8px !important;
        font-size: 13px !important;
        font-weight: 600 !important;
        margin: 0 !important;
    }

    .auth-tab-btn.active {
        background: #ffffff !important;
        color: #10213d !important;
        box-shadow: 0 2px 6px rgba(16, 33, 61, 0.08);
    }

    .auth-pw-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
    }

    #auth-forgot-link {
        width: auto !important;
        background: transparent !important;
        color: #1764ad !important;
        font-size: 11.5px !important;
        font-weight: 600 !important;
        padding: 0 !important;
        margin: 0 !important;
    }

    #auth-forgot-link:hover {
        text-decoration: underline;
        background: transparent !important;
    }

    #auth-google-btn,
    #auth-facebook-btn {
        background: #ffffff !important;
        color: #1e293b !important;
        border: 1px solid #cbd5e1 !important;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        margin-top: 8px;
    }

    #auth-google-btn:hover,
    #auth-facebook-btn:hover {
        background: #f8fafc !important;
    }

    #auth-facebook-btn {
        border-color: #bfdbfe !important;
        color: #1877f2 !important;
    }

    #auth-back-login {
        background: transparent !important;
        color: #1764ad !important;
        margin-top: 6px;
        font-size: 13px;
    }

    .auth-cloud-note {
        font-size: 11px !important;
        color: #0f766e !important;
        background: #ecfdf5;
        border: 1px solid #a7f3d0;
        border-radius: 8px;
        padding: 7px 10px;
        margin: 12px 0 0 !important;
        text-align: center;
    }

    .auth-card p {
        color: #64748b;
        margin-bottom: 14px;
        font-size: 12.5px;
        line-height: 1.45;
    }

    .auth-card label {
        display: block;
        font-size: 12px;
        font-weight: 600;
        color: #334663;
    }

    .auth-card input {
        width: 100%;
        box-sizing: border-box;
        padding: 10px 12px;
        margin: 5px 0 11px;
        border: 1px solid #d5dfec;
        border-radius: 8px;
        font-size: 13.5px;
    }

    .auth-card button {
        width: 100%;
        padding: 10.5px 12px;
        border: 0;
        border-radius: 8px;
        background: #16a58b;
        color: white;
        font-size: 13.5px;
        font-weight: 600;
        cursor: pointer;
        margin-top: 5px;
        transition: .15s;
    }

    .auth-card button:hover {
        background: #118a74;
    }

    .auth-card button:disabled {
        opacity: .6;
        cursor: wait;
    }

    #auth-toggle {
        background: transparent;
        color: #1764ad;
        margin-top: 8px;
        font-size: 13px;
    }

    #auth-toggle:hover {
        background: #f1f5f9;
    }

    .auth-divider {
        display: flex;
        align-items: center;
        gap: 10px;
        margin: 16px 0 12px;
        color: #94a3b8;
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.8px;
    }

    .auth-divider::before,
    .auth-divider::after {
        content: "";
        flex: 1;
        height: 1px;
        background: #e2e8f0;
    }

    #demo-login-btn {
        background: #edf5ff;
        color: #17497d;
        border: 1px solid #c6defc;
    }

    #demo-login-btn:hover {
        background: #dcebff;
    }

    .auth-demo-note {
        font-size: 11px !important;
        color: #7b879b !important;
        text-align: center;
        margin: 8px 0 0 !important;
    }

    #auth-message {
        font-size: 13px;
        margin-top: 12px;
        color: #b91c1c;
    }
`;

document.head.appendChild(authStyle);

const authScreen = document.createElement("div");
authScreen.id = "auth-screen";

authScreen.innerHTML = `
    <div class="auth-card">
        <h1>🛡️ DocSafe Vault</h1>
        <p id="auth-subtitle">
            Sign in to access your private cloud vault, AI verification & expiry alerts.
        </p>

        <div class="auth-tabs" id="auth-tabs">
            <button type="button" class="auth-tab-btn active" data-auth-mode="login">Sign In</button>
            <button type="button" class="auth-tab-btn" data-auth-mode="signup">Create Account</button>
        </div>

        <form id="auth-form">
            <div id="name-field" style="display:none">
                <label for="auth-name">Full Name</label>
                <input id="auth-name" type="text" placeholder="Enter your full name">
            </div>

            <label for="auth-email">Email Address</label>
            <input id="auth-email" type="email" placeholder="you@example.com" required>

            <div id="password-group">
                <div class="auth-pw-row">
                    <label for="auth-password">Password</label>
                    <button type="button" id="auth-forgot-link">Forgot password?</button>
                </div>
                <div class="pw-input-wrap">
                    <input
                        id="auth-password"
                        type="password"
                        placeholder="Enter password (min. 6 characters)"
                        minlength="6"
                        required
                    >
                    <button type="button" class="pw-eye-btn" data-toggle-pw="auth-password" aria-label="Show password">👁️</button>
                </div>
            </div>

            <button id="auth-submit" type="submit">Sign In</button>
        </form>

        <button id="auth-back-login" type="button" style="display:none">
            ← Back to Sign In
        </button>

        <div class="auth-divider">or</div>

        <button id="auth-google-btn" type="button">
            <span>🔵</span> Continue with Google
        </button>

        <button id="auth-facebook-btn" type="button">
            <span>📘</span> Continue with Facebook
        </button>

        <button id="demo-login-btn" type="button">
            🚀 Try Demo Mode (Sample Data)
        </button>
        <p class="auth-demo-note">
            Loads Ansh's Student Exchange Visa sample offline — no API keys required.
        </p>

        <p class="auth-cloud-note">
            ☁️ Sign In / Create Account saves your documents securely in Supabase Cloud across all devices.
        </p>

        <div id="auth-message"></div>
    </div>
`;

document.body.appendChild(authScreen);

let authMode = "login"; // "login" | "signup" | "reset"

function setAuthMode(mode) {
    authMode = mode;
    const tabs = document.getElementById("auth-tabs");
    const nameField = document.getElementById("name-field");
    const pwGroup = document.getElementById("password-group");
    const pwInput = document.getElementById("auth-password");
    const forgotLink = document.getElementById("auth-forgot-link");
    const backBtn = document.getElementById("auth-back-login");
    const subtitle = document.getElementById("auth-subtitle");
    const submitBtn = document.getElementById("auth-submit");
    const message = document.getElementById("auth-message");

    document.querySelectorAll(".auth-tab-btn").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.authMode === mode);
    });

    message.textContent = "";

    if (mode === "reset") {
        tabs.style.display = "none";
        nameField.style.display = "none";
        pwGroup.style.display = "none";
        pwInput.required = false;
        backBtn.style.display = "block";
        subtitle.textContent = "Enter your email address and we'll send you a password reset link.";
        submitBtn.textContent = "Send Reset Link";
    } else if (mode === "signup") {
        tabs.style.display = "grid";
        nameField.style.display = "block";
        pwGroup.style.display = "block";
        pwInput.required = true;
        forgotLink.style.display = "none";
        backBtn.style.display = "none";
        subtitle.textContent = "Create your encrypted cloud document vault account.";
        submitBtn.textContent = "Create Account";
    } else {
        tabs.style.display = "grid";
        nameField.style.display = "none";
        pwGroup.style.display = "block";
        pwInput.required = true;
        forgotLink.style.display = "inline-block";
        backBtn.style.display = "none";
        subtitle.textContent = "Sign in to access your private cloud vault, AI verification & expiry alerts.";
        submitBtn.textContent = "Sign In";
    }
}

document.querySelectorAll(".auth-tab-btn").forEach(btn => {
    btn.addEventListener("click", () => setAuthMode(btn.dataset.authMode));
});

document.getElementById("auth-forgot-link").addEventListener("click", () => setAuthMode("reset"));
document.getElementById("auth-back-login").addEventListener("click", () => setAuthMode("login"));

function friendlyAuthError(rawMessage) {
    const msg = String(rawMessage || "");
    const lower = msg.toLowerCase();
    if (lower.includes("invalid login credentials")) return "Incorrect email or password. Please try again.";
    if (lower.includes("already registered")) return "This email is already registered. Switch to Sign In.";
    if (lower.includes("email not confirmed")) return "Please verify your email from your inbox before signing in.";
    if (lower.includes("rate limit")) return "Too many attempts. Please wait a minute and try again.";
    return msg;
}

async function startOAuthLogin(provider, label) {
    const message = document.getElementById("auth-message");
    if (!supabaseClient) {
        message.style.color = "#b91c1c";
        message.textContent = "Supabase is not configured. Use Demo Mode or check script.js.";
        return;
    }
    try {
        const { error } = await supabaseClient.auth.signInWithOAuth({
            provider,
            options: { redirectTo: window.location.origin + window.location.pathname }
        });
        if (error) throw error;
    } catch (err) {
        message.style.color = "#b91c1c";
        message.textContent = `${label} sign-in is not enabled on this Supabase project yet. Enable it under Supabase → Authentication → Providers.`;
    }
}

document.getElementById("auth-google-btn").addEventListener("click", () => startOAuthLogin("google", "Google"));
document.getElementById("auth-facebook-btn").addEventListener("click", () => startOAuthLogin("facebook", "Facebook"));

document.getElementById("auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();

    const message = document.getElementById("auth-message");
    if (!supabaseClient) {
        message.style.color = "#b91c1c";
        message.textContent = "Supabase is not configured. Use Demo Mode or check script.js.";
        return;
    }

    const email = document.getElementById("auth-email").value.trim();
    const password = document.getElementById("auth-password").value;
    const fullName = document.getElementById("auth-name").value.trim();
    const submitButton = document.getElementById("auth-submit");

    if (authMode === "signup" && !fullName) {
        message.style.color = "#b91c1c";
        message.textContent = "Please enter your full name.";
        return;
    }

    submitButton.disabled = true;
    message.style.color = "#475569";
    message.textContent = "Please wait...";

    try {
        if (authMode === "reset") {
            const { error } = await supabaseClient.auth.resetPasswordForEmail(email, {
                redirectTo: window.location.origin + window.location.pathname
            });
            if (error) throw error;
            message.style.color = "#15803d";
            message.textContent = "Password reset link sent! Check your email inbox (and spam folder).";
        } else if (authMode === "signup") {
            const { data, error } = await supabaseClient.auth.signUp({
                email,
                password,
                options: { data: { full_name: fullName } }
            });
            if (error) throw error;
            message.style.color = "#15803d";
            message.textContent = data.session
                ? "Account created successfully!"
                : "Account created! Check your email to confirm before signing in.";
        } else {
            const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
            if (error) throw error;
            message.style.color = "#15803d";
            message.textContent = "Login successful!";
        }
    } catch (error) {
        message.style.color = "#b91c1c";
        message.textContent = friendlyAuthError(error.message);
    } finally {
        submitButton.disabled = false;
    }
});

// Delegated Show / Hide Password toggle (works on Auth + Settings)
document.addEventListener("click", (event) => {
    const toggleBtn = event.target.closest("[data-toggle-pw]");
    if (!toggleBtn) return;
    const input = document.getElementById(toggleBtn.dataset.togglePw);
    if (!input) return;
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    toggleBtn.textContent = isHidden ? "🙈" : "👁️";
    toggleBtn.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
});


// ---------- NAVIGATION ----------

const VALID_PAGES = new Set(["dashboard", "documents", "verification", "upload", "reminders", "settings"]);
let currentPageId = "dashboard";
let isRestoringHistory = false;

function showLoginScreen() {
    authScreen.style.display = "flex";
    const logoutBtn = document.getElementById("logout-btn");
    if (logoutBtn) logoutBtn.style.display = "none";
    if (window.location.hash !== "#login") {
        history.replaceState({ page: "login" }, "", "#login");
    }
}

function getPageFromHash() {
    const raw = (window.location.hash || "").replace(/^#/, "").trim().toLowerCase();
    return VALID_PAGES.has(raw) ? raw : "dashboard";
}

function closeAllModals(fromHistory = false) {
    const expiryModalEl = document.getElementById("expiry-modal");
    const previewModalEl = document.getElementById("preview-modal");
    const previewBodyEl = document.getElementById("preview-modal-body");

    const wasOpen =
        (expiryModalEl && expiryModalEl.style.display !== "none") ||
        (previewModalEl && previewModalEl.style.display !== "none");

    if (expiryModalEl) expiryModalEl.style.display = "none";
    if (previewModalEl) previewModalEl.style.display = "none";
    if (previewBodyEl) previewBodyEl.innerHTML = "";

    if (!fromHistory && wasOpen && history.state?.modal) {
        history.back();
    }
}

function showPage(pageId, options = {}) {
    if (!VALID_PAGES.has(pageId)) pageId = "dashboard";

    const { source, fromHistory = false, replace = false } = options;

    document.querySelectorAll(".page").forEach(page => page.classList.remove("active"));
    document.querySelectorAll(".nav-btn").forEach(button => button.classList.remove("active"));

    if (pageId === "verification" && source) {
        verificationSource = source;
    }

    const selectedPage = document.getElementById(pageId);
    if (selectedPage) selectedPage.classList.add("active");

    const selectedButton = document.querySelector(`.nav-btn[data-page="${pageId}"]`);
    if (selectedButton) selectedButton.classList.add("active");

    const titles = {
        dashboard: ["Dashboard", "Secure Document Management, AI Verification & Expiry Tracking"],
        documents: ["My Documents", "Browse, filter, preview, and open saved verification reports"],
        verification: ["Document Verification", "Cross-document comparison & detected expiry dates"],
        upload: ["Upload Documents", "Check consistency and detect expiry dates automatically"],
        reminders: ["Expiry Reminders", "Proactive 30 / 60 / 90 day renewal tracking & manual review"],
        settings: ["Account & Security Settings", "Manage profile, password, cloud storage & alert preferences"]
    };

    const pageTitle = document.getElementById("page-title");
    const pageSubtitle = document.getElementById("page-subtitle");
    const meta = titles[pageId] || ["DocSafe Vault", "Secure Document Management"];

    if (pageTitle) pageTitle.textContent = meta[0];
    if (pageSubtitle) pageSubtitle.textContent = meta[1];

    const prevPage = currentPageId;
    const prevSource = history.state?.source;
    const prevHistoryId = history.state?.historyId;
    currentPageId = pageId;

    updateVerificationFlowUI();
    if (pageId === "settings") {
        populateSettingsPage();
    }

    // Push/replace browser history so the Back & Forward buttons step through pages normally
    if (!fromHistory && !isRestoringHistory) {
        const nextState = {
            page: pageId,
            source: pageId === "verification" ? verificationSource : null,
            historyId: pageId === "verification" ? activeHistoryId : null,
            modal: null
        };
        const targetHash = `#${pageId}`;
        const sameEntry =
            prevPage === pageId &&
            window.location.hash === targetHash &&
            prevSource === nextState.source &&
            prevHistoryId === nextState.historyId &&
            !history.state?.modal;

        if (replace) {
            history.replaceState(nextState, "", targetHash);
        } else if (!sameEntry) {
            history.pushState(nextState, "", targetHash);
        }
    }
}

window.addEventListener("popstate", (event) => {
    // Keep logged-out users cleanly on #login
    if (!isDemoMode && authScreen.style.display !== "none") {
        if (window.location.hash !== "#login") {
            history.replaceState({ page: "login" }, "", "#login");
        }
        return;
    }

    const state = event.state;

    // Close open modal first before navigating away
    const expiryModalEl = document.getElementById("expiry-modal");
    const previewModalEl = document.getElementById("preview-modal");
    const anyModalOpen =
        (expiryModalEl && expiryModalEl.style.display !== "none") ||
        (previewModalEl && previewModalEl.style.display !== "none");

    if (anyModalOpen && !state?.modal) {
        closeAllModals(true);
        return;
    }

    isRestoringHistory = true;
    try {
        const targetPage = state?.page && VALID_PAGES.has(state.page)
            ? state.page
            : getPageFromHash();

        if (targetPage === "verification" && state?.historyId) {
            const match = verificationHistory.find(h => h.id === state.historyId);
            if (match) {
                activeHistoryId = match.id;
                verificationReport = match.report;
                displayVerificationReport(match.report);
                renderHistorySwitcher();
            }
        }

        showPage(targetPage, {
            source: state?.source || undefined,
            fromHistory: true
        });
    } finally {
        isRestoringHistory = false;
    }
});

document.querySelectorAll(".nav-btn").forEach(button => {
    button.addEventListener("click", () => showPage(button.dataset.page));
});


// ---------- HELPER FUNCTIONS ----------

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[ch]);
}

function showToast(message, type = "info") {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.remove();
    }, 3800);
}

function showSystemBanner(htmlMessage, variant = "error") {
    const banner = document.getElementById("system-banner");
    if (!banner) return;
    if (!htmlMessage) {
        banner.style.display = "none";
        banner.className = "system-banner";
        banner.innerHTML = "";
        return;
    }
    banner.className = variant === "ok" ? "system-banner ok" : "system-banner";
    banner.innerHTML = htmlMessage;
    banner.style.display = "block";
}

function setUserAvatar(nameOrEmail, email = "") {
    const avatar = document.getElementById("user-avatar");
    const popCircle = document.getElementById("popover-avatar-circle");
    const popName = document.getElementById("popover-user-name");
    const popEmail = document.getElementById("popover-user-email");

    const label = String(nameOrEmail || "A").trim();
    const initial = (label[0] || "A").toUpperCase();

    if (avatar) {
        avatar.textContent = initial;
        avatar.title = `${label} — Click to switch family profile`;
    }
    if (popCircle) popCircle.textContent = initial;
    if (popName) popName.textContent = label;
    if (popEmail) popEmail.textContent = email || (isDemoMode ? "Demo local session" : label);
}

// Parse YYYY-MM-DD strictly in local time (prevents UTC off-by-one bugs)
function parseLocalDate(isoDate) {
    if (!isoDate || typeof isoDate !== "string") return null;
    const match = isoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
        return null;
    }
    return date;
}

function formatLocalISO(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

function addDaysFromToday(offsetDays) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    today.setDate(today.getDate() + offsetDays);
    return formatLocalISO(today);
}

function formatDisplayDate(isoDate) {
    const date = parseLocalDate(isoDate);
    if (!date) return "Not set";
    return date.toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric"
    });
}

function getExpiryDetails(doc) {
    const reminderDays = Number(doc.reminder_days) || 30;
    const parsed = parseLocalDate(doc.expiry_date);

    if (!parsed) {
        if (doc.expiry_source === "uncertain") {
            return {
                bucket: "Needs Review",
                label: "Needs Review",
                badgeClass: "warning",
                daysRemaining: null,
                isUrgent: true,
                detailText: doc.expiry_note || "OCR could not read the date clearly. Please confirm manually."
            };
        }
        return {
            bucket: "No Expiry",
            label: "No Expiry",
            badgeClass: "neutral",
            daysRemaining: null,
            isUrgent: false,
            detailText: doc.expiry_note || "No expiry date tracked"
        };
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffMs = parsed.getTime() - today.getTime();
    const days = Math.round(diffMs / (1000 * 60 * 60 * 24));

    if (days < 0) {
        const ago = Math.abs(days);
        return {
            bucket: "Expired",
            label: ago === 1 ? "Expired yesterday" : `Expired ${ago}d ago`,
            badgeClass: "danger",
            daysRemaining: days,
            isUrgent: true,
            detailText: `Expired on ${formatDisplayDate(doc.expiry_date)}`
        };
    }

    if (days === 0) {
        return {
            bucket: "Expiring Soon",
            label: "Expires today!",
            badgeClass: "danger",
            daysRemaining: 0,
            isUrgent: true,
            detailText: `Due today (${formatDisplayDate(doc.expiry_date)})`
        };
    }

    if (days <= reminderDays) {
        return {
            bucket: "Expiring Soon",
            label: `Expires in ${days}d`,
            badgeClass: days <= 15 ? "danger" : "warning",
            daysRemaining: days,
            isUrgent: true,
            detailText: `Due on ${formatDisplayDate(doc.expiry_date)} (alert window: ${reminderDays}d)`
        };
    }

    if (days <= 90) {
        return {
            bucket: "Upcoming",
            label: `Due in ${days}d`,
            badgeClass: "info",
            daysRemaining: days,
            isUrgent: false,
            detailText: `Valid until ${formatDisplayDate(doc.expiry_date)} (alert at ${reminderDays}d)`
        };
    }

    return {
        bucket: "Valid",
        label: `Valid till ${formatDisplayDate(doc.expiry_date)}`,
        badgeClass: "success",
        daysRemaining: days,
        isUrgent: false,
        detailText: `${days} days remaining`
    };
}

function getConsistencyBadgeClass(status) {
    if (status === "Consistent") return "success";
    if (status === "Issue Found") return "danger";
    return "warning";
}

function getSourceTagHTML(source) {
    if (source === "ai_detected") return `<span class="source-tag ai">AI Detected</span>`;
    if (source === "manual") return `<span class="source-tag manual">Manual</span>`;
    if (source === "uncertain") return `<span class="source-tag uncertain">Uncertain OCR</span>`;
    return `<span class="source-tag">No Date</span>`;
}

function isMissingExpiryColumnError(error) {
    const msg = String(error?.message || error?.details || "").toLowerCase();
    return (
        error?.code === "PGRST204" ||
        error?.code === "42703" ||
        msg.includes("expiry_date") ||
        msg.includes("expiry_source") ||
        msg.includes("reminder_days")
    );
}


// ---------- DEMO MODE (ANSH'S STUDENT EXCHANGE VISA SAMPLE) ----------

function buildDemoData() {
    const passportExp = addDaysFromToday(-5);
    const insuranceExp = addDaysFromToday(22);
    const licenseExp = addDaysFromToday(54);
    const visaChecklistExp = addDaysFromToday(81);
    const degreeExp = addDaysFromToday(420);

    const demoDocs = [
        {
            id: "demo-passport",
            file_name: "Passport_Ansh.pdf",
            display_name: "Passport_Self_Exp2026.pdf",
            category: "Passport",
            owner_profile: "Self",
            folder_name: "Visa Application",
            physical_location: "Blue folder, study desk drawer",
            status: "Consistent",
            file_path: "demo/Passport_Ansh.pdf",
            expiry_date: passportExp,
            expiry_source: "ai_detected",
            expiry_note: "Detected from Date of Expiry field on biodata page.",
            reminder_days: 90,
            created_at: new Date(Date.now() - 86400000 * 2).toISOString()
        },
        {
            id: "demo-bonafide",
            file_name: "College_Bonafide_Certificate.pdf",
            display_name: "College_Bonafide_Self.pdf",
            category: "College Bonafide",
            owner_profile: "Self",
            folder_name: "Visa Application",
            physical_location: "College bag clear sleeve",
            status: "Issue Found",
            file_path: "demo/College_Bonafide_Certificate.pdf",
            expiry_date: null,
            expiry_source: "uncertain",
            expiry_note: "Validity stamp on scanned photo is blurry. Click Confirm Date to enter it manually.",
            reminder_days: 30,
            created_at: new Date(Date.now() - 86400000 * 1).toISOString()
        },
        {
            id: "demo-insurance",
            file_name: "Vehicle_Insurance_Policy.pdf",
            display_name: "Vehicle_Insurance_Dad_Exp2027.pdf",
            category: "Vehicle Insurance",
            owner_profile: "Dad",
            folder_name: "Tax & Business",
            physical_location: "Car glovebox + home file rack",
            status: "Consistent",
            file_path: "demo/Vehicle_Insurance_Policy.pdf",
            expiry_date: insuranceExp,
            expiry_source: "ai_detected",
            expiry_note: "Policy Period To date detected.",
            reminder_days: 30,
            created_at: new Date(Date.now() - 86400000 * 5).toISOString()
        },
        {
            id: "demo-license",
            file_name: "Driving_Licence.jpg",
            display_name: "Driving_Licence_Dad_Exp2027.jpg",
            category: "Driving Licence",
            owner_profile: "Dad",
            folder_name: "Health & Family",
            physical_location: "Dad's wallet (original card)",
            status: "Consistent",
            file_path: "demo/Driving_Licence.jpg",
            expiry_date: licenseExp,
            expiry_source: "ai_detected",
            expiry_note: "Valid Till (NT) date detected.",
            reminder_days: 60,
            created_at: new Date(Date.now() - 86400000 * 9).toISOString()
        },
        {
            id: "demo-clearance",
            file_name: "Exchange_Offer_Letter.pdf",
            display_name: "Exchange_Offer_Self.pdf",
            category: "Visa",
            owner_profile: "Self",
            folder_name: "Visa Application",
            physical_location: "Printed in Visa Application folder",
            status: "Consistent",
            file_path: "demo/Exchange_Offer_Letter.pdf",
            expiry_date: visaChecklistExp,
            expiry_source: "manual",
            expiry_note: "Visa submission window closes on this date.",
            reminder_days: 30,
            created_at: new Date(Date.now() - 86400000 * 4).toISOString()
        },
        {
            id: "demo-aadhaar",
            file_name: "Aadhaar_Card.pdf",
            display_name: "Aadhaar_Card_Mom.pdf",
            category: "Aadhaar Card",
            owner_profile: "Mom",
            folder_name: "Health & Family",
            physical_location: "Almirah top shelf locker",
            status: "Consistent",
            file_path: "demo/Aadhaar_Card.pdf",
            expiry_date: null,
            expiry_source: "none",
            expiry_note: "Aadhaar cards do not have an expiry date.",
            reminder_days: 30,
            created_at: new Date(Date.now() - 86400000 * 14).toISOString()
        },
        {
            id: "demo-health",
            file_name: "Student_Travel_Health_Plan.pdf",
            display_name: "Health_Insurance_Self.pdf",
            category: "Health Insurance",
            owner_profile: "Self",
            folder_name: "Visa Application",
            physical_location: "Digital copy only",
            status: "Consistent",
            file_path: "demo/Student_Travel_Health_Plan.pdf",
            expiry_date: degreeExp,
            expiry_source: "ai_detected",
            expiry_note: "Annual coverage valid for 1+ year.",
            reminder_days: 30,
            created_at: new Date(Date.now() - 86400000 * 18).toISOString()
        }
    ];

    const demoReport = {
        overall_status: "Mismatch",
        summary:
            "Date of Birth differs on College_Bonafide_Certificate.pdf compared to primary IDs. Additionally, Passport_Ansh.pdf expired 5 days ago and the bonafide validity stamp was blurry and needs manual confirmation.",
        matched_information: [
            {
                field: "Full Name",
                values: [
                    { filename: "Passport_Ansh.pdf", value: "Ansh Verma" },
                    { filename: "Aadhaar_Card.pdf", value: "Ansh Verma" },
                    { filename: "College_Bonafide_Certificate.pdf", value: "Ansh Verma" }
                ]
            },
            {
                field: "Permanent Address",
                values: [
                    { filename: "Passport_Ansh.pdf", value: "Salt Lake Sector V, Kolkata" },
                    { filename: "Aadhaar_Card.pdf", value: "Salt Lake Sector V, Kolkata" }
                ]
            }
        ],
        unmatched_information: [
            {
                field: "Date of Birth",
                values: [
                    { filename: "Passport_Ansh.pdf", value: "14 May 2005" },
                    { filename: "Aadhaar_Card.pdf", value: "14 May 2005" },
                    { filename: "College_Bonafide_Certificate.pdf", value: "14 May 2006 (Check printed record)" }
                ]
            }
        ],
        missing_information: [
            {
                field: "Document Number",
                filenames: ["College_Bonafide_Certificate.pdf"]
            }
        ],
        uncertain_information: [
            {
                field: "Bonafide Certificate Validity Date",
                reason: "Stamp on uploaded scan appears blurry. Please re-scan or confirm the date manually."
            }
        ],
        document_expiry_dates: [
            {
                filename: "Passport_Ansh.pdf",
                document_type: "Passport",
                expiry_date: passportExp,
                confidence: "high",
                note: "Detected from Date of Expiry field. Urgent renewal required before visa submission."
            },
            {
                filename: "College_Bonafide_Certificate.pdf",
                document_type: "College Bonafide Certificate",
                expiry_date: null,
                confidence: "uncertain",
                note: "Validity stamp on scanned photo is blurry. Please verify manually."
            },
            {
                filename: "Aadhaar_Card.pdf",
                document_type: "Aadhaar Card",
                expiry_date: null,
                confidence: "high",
                note: "No expiry date on Aadhaar cards."
            }
        ]
    };

    return { demoDocs, demoReport };
}

function enterDemoMode() {
    isDemoMode = true;
    hasExpiryColumns = true;
    const { demoDocs, demoReport } = buildDemoData();
    documents = demoDocs;
    verificationReport = demoReport;
    verificationHistory = [];
    verificationSource = "documents";

    authScreen.style.display = "none";
    document.getElementById("demo-badge-btn").style.display = "inline-flex";
    document.getElementById("logout-btn").style.display = "none";
    setUserAvatar("Ansh (Demo)");
    showSystemBanner("");

    saveReportToHistory(verificationReport, "Sample: Exchange Visa");
    displayVerificationReport(verificationReport);
    renderAll();
    showPage("dashboard", { replace: true });
    showToast("Demo Mode active — loaded Ansh's Exchange Visa sample!", "success");

    checkBackendStatus().then(ready => {
        if (ready && isDemoMode) {
            showSystemBanner(
                "<strong>🟢 VaultIQ Engine Online:</strong> Uploading real files runs <strong>live VaultIQ mismatch & expiry checks</strong> (kept in browser memory only — nothing is uploaded to cloud storage).",
                "ok"
            );
            showToast("VaultIQ Engine connected for live document checks!", "success");
        }
    });
}

function exitDemoMode() {
    isDemoMode = false;
    documents = [];
    verificationReport = null;
    verificationHistory = [];
    document.getElementById("demo-badge-btn").style.display = "none";
    showSystemBanner("");
    renderAll();
    showLoginScreen();
}

document.getElementById("demo-login-btn").addEventListener("click", enterDemoMode);
document.getElementById("demo-badge-btn").addEventListener("click", exitDemoMode);


// ---------- RENDERING: DASHBOARD, DOCUMENTS & REMINDERS ----------

function renderAll() {
    renderDocuments();
    renderExpiryReminders();
    updateDashboardStatsAndBanner();
}

function updateDashboardStatsAndBanner() {
    const totalEl = document.getElementById("total-count");
    const verifiedEl = document.getElementById("verified-count");
    const issuesEl = document.getElementById("issues-count");
    const expiringEl = document.getElementById("expiring-count");
    const expiringSub = document.getElementById("expiring-subtext");
    const navBadge = document.getElementById("nav-alert-badge");
    const banner = document.getElementById("dashboard-expiry-banner");
    const expiryCard = document.querySelector(".stat-card-expiry");

    let expiredCount = 0;
    let soonCount = 0;
    let reviewCount = 0;
    const alertDocs = [];

    documents.forEach(doc => {
        const exp = getExpiryDetails(doc);
        if (exp.bucket === "Expired") {
            expiredCount++;
            alertDocs.push({ doc, exp });
        } else if (exp.bucket === "Expiring Soon") {
            soonCount++;
            alertDocs.push({ doc, exp });
        } else if (exp.bucket === "Needs Review") {
            reviewCount++;
            alertDocs.push({ doc, exp });
        }
    });

    const urgentTotal = expiredCount + soonCount + reviewCount;

    if (totalEl) totalEl.textContent = documents.length;
    if (verifiedEl) verifiedEl.textContent = documents.filter(d => d.status === "Consistent").length;
    if (issuesEl) issuesEl.textContent = documents.filter(d => d.status === "Issue Found").length;
    if (expiringEl) expiringEl.textContent = expiredCount + soonCount;

    if (expiringSub) {
        if (expiredCount > 0) {
            expiringSub.textContent = `${expiredCount} expired · ${soonCount} due soon`;
        } else if (soonCount > 0) {
            expiringSub.textContent = `${soonCount} expiring within alert window`;
        } else if (reviewCount > 0) {
            expiringSub.textContent = `${reviewCount} need manual date review`;
        } else {
            expiringSub.textContent = "All tracked docs valid";
        }
    }

    if (expiryCard) {
        expiryCard.classList.toggle("has-urgent", expiredCount + soonCount > 0);
    }

    if (navBadge) {
        if (urgentTotal > 0) {
            navBadge.textContent = urgentTotal;
            navBadge.style.display = "inline-grid";
        } else {
            navBadge.style.display = "none";
        }
    }

    if (banner) {
        if (documents.length === 0) {
            banner.className = "alert-card";
            banner.innerHTML = `
                <strong>📌 Expiry & Renewal Updates</strong>
                <p>Upload documents (like a passport, driving licence, or insurance policy) to start tracking expiry alerts automatically.</p>
            `;
        } else if (alertDocs.length > 0) {
            alertDocs.sort((a, b) => {
                const aVal = a.exp.daysRemaining ?? 99999;
                const bVal = b.exp.daysRemaining ?? 99999;
                return aVal - bVal;
            });

            const listItems = alertDocs.slice(0, 4).map(({ doc, exp }) => `
                <li>
                    <strong>${escapeHTML(doc.file_name)}</strong> — ${escapeHTML(exp.label)}
                    (${escapeHTML(exp.detailText)})
                </li>
            `).join("");

            const hasDanger = expiredCount > 0;
            banner.className = `alert-card ${hasDanger ? "alert-danger" : ""}`;
            banner.innerHTML = `
                <div class="alert-card-head">
                    <strong>
                        ${hasDanger ? "🚨 Action Needed: Expired / Urgent Documents" : "⏰ Upcoming Renewal Alerts"}
                    </strong>
                    <button class="link-btn" onclick="showPage('reminders')">Review all (${alertDocs.length}) →</button>
                </div>
                <ul class="alert-items">${listItems}</ul>
            `;
        } else {
            banner.className = "alert-card alert-ok";
            banner.innerHTML = `
                <div class="alert-card-head">
                    <strong>✅ All Tracked Documents Are Up to Date</strong>
                    <button class="link-btn" onclick="showPage('reminders')">Open Reminders →</button>
                </div>
                <p>No documents are expired, expiring within your alert window, or waiting for manual date confirmation.</p>
            `;
        }
    }
}

// Complete Indian Household Document Directory (7 categories, single source of truth)
const DOC_TYPE_GROUPS = [
    {
        label: "Identity & Civil Records",
        items: [
            "Aadhaar Card", "PAN Card", "Passport", "Visa", "Voter ID (EPIC)", "Ration Card",
            "Birth Certificate", "Marriage Certificate", "Death Certificate",
            "Domicile / Residence Certificate", "Caste Certificate", "Income Certificate",
            "Disability Certificate (UDID)", "Senior Citizen Card", "OCI / PIO Card",
            "Arms Licence", "Police Clearance Certificate"
        ]
    },
    {
        label: "Transport & Vehicle",
        items: [
            "Driving Licence", "Vehicle RC", "PUC Certificate", "Vehicle Insurance",
            "FASTag Details", "Road Tax Receipt", "Fitness Certificate",
            "Vehicle Service Record", "International Driving Permit"
        ]
    },
    {
        label: "Education & Career",
        items: [
            "School Report Card", "Class 10 Marksheet / Board Cert", "Class 12 Marksheet / Board Cert",
            "Semester Marksheet", "Degree / Diploma Certificate", "College Bonafide",
            "Transfer / Migration Certificate", "Character Certificate", "Student ID Card",
            "Admit Card / Hall Ticket", "Offer / Appointment Letter",
            "Experience / Relieving Letter", "Salary Slip / Form 16",
            "Internship Certificate", "Professional Licence / Registration", "Fee Receipt"
        ]
    },
    {
        label: "Banking, Tax & Business",
        items: [
            "Bank Passbook / Cancelled Cheque", "Bank Statement", "ITR Acknowledgement",
            "Form 16 / 26AS", "FD / RD Receipt", "LIC / Life Insurance Policy",
            "Mutual Fund / Demat Statement", "PPF / EPF / UAN Record", "Loan Agreement / NOC",
            "EMI / Repayment Receipt", "Credit Card Statement",
            "GST Registration / Return", "Trade / Business Licence", "Udyam / MSME Certificate"
        ]
    },
    {
        label: "Property, Home & Utilities",
        items: [
            "Property Deed / Sale Deed", "Mutation / Porcha / Khata", "Property Tax Receipt",
            "Rent / Lease Agreement", "Electricity Bill", "Water Bill",
            "Gas Connection / LPG Booklet", "Broadband / Postpaid Bill",
            "Society Maintenance Receipt", "Home Insurance Policy",
            "Home Loan Document", "Building Plan / NOC"
        ]
    },
    {
        label: "Health & Medical",
        items: [
            "Health Insurance Policy", "Ayushman Bharat / ABHA Card", "Vaccination Certificate",
            "Medical Prescription", "Lab / Diagnostic Report", "Hospital Discharge Summary",
            "Medical Bill / Claim Receipt", "Eye / Dental Record", "Blood Group / Fitness Card"
        ]
    },
    {
        label: "Daily Life, Purchases & Legal",
        items: [
            "Warranty Card", "Purchase Invoice / Bill", "Mobile / Laptop IMEI Bill",
            "Gold / Jewellery Invoice", "Travel Ticket / Boarding Pass", "Hotel / Tour Booking",
            "Affidavit / Notary Document", "Will / Power of Attorney",
            "Pet Vaccination Record", "Subscription / Membership Card", "Other"
        ]
    }
];

function populateDocumentTypeSelects() {
    const uploadSel = document.getElementById("doc-category");
    const filterSel = document.getElementById("filter-category");

    const buildOptgroups = () => DOC_TYPE_GROUPS.map(group => `
        <optgroup label="${escapeHTML(group.label)}">
            ${group.items.map(item => `<option value="${escapeHTML(item)}">${escapeHTML(item)}</option>`).join("")}
        </optgroup>
    `).join("");

    const groupHTML = buildOptgroups();

    if (uploadSel) {
        uploadSel.innerHTML = `<option value="Auto-Detect" selected>Auto-Detect by VaultIQ</option>` + groupHTML;
    }
    if (filterSel) {
        filterSel.innerHTML = `<option value="all">All Document Types</option>` + groupHTML;
    }
}

populateDocumentTypeSelects();

// Official Government Renewal / Update Portal Directory
const RENEWAL_PORTALS = {
    "passport": { url: "https://www.passportindia.gov.in/", note: "Re-issue on Passport Seva well before expiry." },
    "police clearance": { url: "https://www.passportindia.gov.in/", note: "Apply / verify PCC on Passport Seva." },
    "driving licence": { url: "https://parivahan.gov.in/", note: "Renew online on Parivahan Sewa." },
    "driving license": { url: "https://parivahan.gov.in/", note: "Renew online on Parivahan Sewa." },
    "international driving": { url: "https://parivahan.gov.in/", note: "Apply / renew IDP via Parivahan." },
    "vehicle rc": { url: "https://parivahan.gov.in/", note: "Manage registration & RC validity on Parivahan." },
    "puc": { url: "https://parivahan.gov.in/", note: "Check pollution certificate status on Parivahan / mParivahan." },
    "road tax": { url: "https://parivahan.gov.in/", note: "Pay or download road tax receipts on Parivahan." },
    "fitness certificate": { url: "https://parivahan.gov.in/", note: "Renew vehicle fitness certificate on Parivahan." },
    "vehicle insurance": { url: "https://parivahan.gov.in/", note: "Check insurance validity status via mParivahan / Parivahan." },
    "health insurance": { url: "https://irdai.gov.in/", note: "Check policy terms & renewal rules via your insurer or IRDAI." },
    "home insurance": { url: "https://irdai.gov.in/", note: "Renew home policy before end date via your insurer / IRDAI." },
    "lic": { url: "https://licindia.in/", note: "Manage premiums & policy status on LIC portal." },
    "life insurance": { url: "https://irdai.gov.in/", note: "Track renewal premiums before grace period ends." },
    "insurance": { url: "https://irdai.gov.in/", note: "Renew before policy end date to avoid coverage gaps." },
    "aadhaar": { url: "https://myaadhaar.uidai.gov.in/", note: "Does not normally expire; update details on myAadhaar." },
    "pan": { url: "https://www.protean-tinpan.com/", note: "Does not expire; correction or reprint on Protean." },
    "voter": { url: "https://voters.eci.gov.in/", note: "Update or download e-EPIC on Voters' Service Portal." },
    "ration": { url: "https://nfsa.gov.in/", note: "Rules differ by state; check NFSA portal." },
    "itr": { url: "https://www.incometax.gov.in/", note: "Download / verify returns on Income Tax e-Filing portal." },
    "form 16": { url: "https://www.incometax.gov.in/", note: "Keep for tax filing & verification on Income Tax portal." },
    "gst": { url: "https://www.gst.gov.in/", note: "Manage GST registration & returns on GST portal." },
    "udyam": { url: "https://udyamregistration.gov.in/", note: "Manage MSME / Udyam registration on official portal." },
    "msme": { url: "https://udyamregistration.gov.in/", note: "Manage MSME / Udyam registration on official portal." },
    "epf": { url: "https://www.epfindia.gov.in/", note: "Access PF passbook & UAN services on EPFO portal." },
    "ppf": { url: "https://www.epfindia.gov.in/", note: "Track long-term savings & maturity dates." },
    "abha": { url: "https://abha.abdm.gov.in/", note: "Manage digital health records via ABHA / ABDM portal." },
    "ayushman": { url: "https://beneficiary.nha.gov.in/", note: "Check Ayushman Bharat card & eligibility on NHA portal." },
    "vaccination": { url: "https://www.cowin.gov.in/", note: "Download verified vaccination certificates on CoWIN." },
    "udid": { url: "https://www.swavlambancard.gov.in/", note: "Manage Disability Card (UDID) on Swavlamban portal." },
    "marksheet": { url: "https://www.digilocker.gov.in/", note: "Access verified digital copies on DigiLocker." },
    "degree": { url: "https://www.digilocker.gov.in/", note: "Store permanently; verified copies on DigiLocker / NAD." },
    "report card": { url: "https://www.digilocker.gov.in/", note: "Permanent academic record; store safely." },
    "birth certificate": { url: "https://www.digilocker.gov.in/", note: "Does not expire; verified copies available on DigiLocker." },
    "marriage certificate": { url: "https://www.digilocker.gov.in/", note: "Permanent civil record; keep digital & original copies." },
    "domicile": { url: "https://www.umang.gov.in/", note: "Check state e-District / UMANG portal for renewal rules." },
    "caste certificate": { url: "https://www.umang.gov.in/", note: "Check state e-District / UMANG portal for updates." },
    "income certificate": { url: "https://www.umang.gov.in/", note: "Typically valid 6–12 months; renew via state e-District." }
};

function getRenewalInfo(doc) {
    // Replace underscores/hyphens with spaces so filenames like Driving_Licence.jpg match cleanly
    const raw = `${getDocDisplayType(doc)} ${doc?.category || ""} ${doc?.file_name || ""}`;
    const label = raw.replace(/[_-]+/g, " ").toLowerCase();
    for (const [key, info] of Object.entries(RENEWAL_PORTALS)) {
        if (label.includes(key)) return info;
    }
    return null;
}

function getDocDisplayType(doc) {
    if (doc?.document_type && doc.document_type !== "Auto-Detect" && doc.document_type !== "Document") {
        return doc.document_type;
    }
    if (doc?.category && doc.category !== "Auto-Detect") {
        return doc.category;
    }
    return "Document";
}

function renderFolderSummaryStrip() {
    const strip = document.getElementById("folder-summary-strip");
    if (!strip) return;
    const activeFolder = document.getElementById("filter-folder")?.value || "all";

    const counts = new Map();
    documents.forEach(doc => {
        const f = doc.folder_name || "";
        if (!f) return;
        const curr = counts.get(f) || { total: 0, urgent: 0 };
        curr.total++;
        const exp = getExpiryDetails(doc);
        if (exp.isUrgent || doc.status === "Issue Found") curr.urgent++;
        counts.set(f, curr);
    });

    if (counts.size === 0) {
        strip.style.display = "none";
        strip.innerHTML = "";
        return;
    }

    strip.style.display = "flex";
    const allBtn = `<button type="button" class="folder-card-chip ${activeFolder === "all" ? "active" : ""}" data-folder-filter="all">📁 All <small>${documents.length}</small></button>`;
    const chips = Array.from(counts.entries()).map(([name, info]) => {
        const alertText = info.urgent > 0 ? ` · ${info.urgent} action` : " · Ready";
        return `<button type="button" class="folder-card-chip ${activeFolder === name ? "active" : ""}" data-folder-filter="${escapeHTML(name)}">📂 ${escapeHTML(name)} <small>${info.total}${alertText}</small></button>`;
    }).join("");
    strip.innerHTML = allBtn + chips;
}

document.getElementById("folder-summary-strip")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-folder-filter]");
    if (!chip) return;
    const sel = document.getElementById("filter-folder");
    if (sel) sel.value = chip.dataset.folderFilter;
    renderDocuments();
});

function getFilteredDocuments() {
    const search = (document.getElementById("doc-search")?.value || "").trim().toLowerCase();
    const category = document.getElementById("filter-category")?.value || "all";
    const expiryFilter = document.getElementById("filter-expiry")?.value || "all";
    const ownerFilter = document.getElementById("filter-owner")?.value || "all";
    const folderFilter = document.getElementById("filter-folder")?.value || "all";

    return documents.filter(doc => {
        const displayType = getDocDisplayType(doc);
        if (search) {
            const hay = `${doc.file_name || ""} ${doc.display_name || ""} ${displayType} ${doc.owner_profile || ""} ${doc.folder_name || ""} ${doc.physical_location || ""}`.toLowerCase();
            if (!hay.includes(search)) return false;
        }
        if (ownerFilter !== "all" && (doc.owner_profile || "Self") !== ownerFilter) {
            return false;
        }
        if (folderFilter !== "all") {
            if (folderFilter === "__unfiled__" && doc.folder_name) return false;
            if (folderFilter !== "__unfiled__" && doc.folder_name !== folderFilter) return false;
        }
        if (category !== "all" && doc.category !== category && displayType !== category) {
            return false;
        }
        if (expiryFilter !== "all") {
            const exp = getExpiryDetails(doc);
            if (exp.bucket !== expiryFilter) return false;
        }
        return true;
    });
}

function renderDocuments() {
    const documentList = document.getElementById("document-list");
    const recentDocuments = document.getElementById("recent-documents");
    if (!documentList || !recentDocuments) return;

    renderFolderSummaryStrip();
    const filtered = getFilteredDocuments();

    if (documents.length === 0) {
        documentList.innerHTML = `<p class="muted-empty">No documents uploaded yet.</p>`;
        recentDocuments.innerHTML = `<p class="muted-empty">No recent documents.</p>`;
        return;
    }

    if (filtered.length === 0) {
        documentList.innerHTML = `<p class="muted-empty">No documents match your search or filters.</p>`;
    } else {
        documentList.innerHTML = filtered.map(doc => {
            const consistencyClass = getConsistencyBadgeClass(doc.status);
            const exp = getExpiryDetails(doc);
            const dateMeta = doc.expiry_date
                ? ` · Exp: ${formatDisplayDate(doc.expiry_date)}`
                : "";

            const displayType = getDocDisplayType(doc);
            const renewal = getRenewalInfo(doc);
            const titleText = doc.display_name || doc.file_name;
            const showOrig = doc.display_name && doc.display_name !== doc.file_name;
            const ownerTag = doc.owner_profile || "Self";

            return `
                <div class="document-row">
                    <div class="document-info">
                        <div class="document-icon">📄</div>
                        <div>
                            <div class="doc-title-row">
                                <span class="report-doc-type-label">${escapeHTML(displayType)}</span>
                                <strong>${escapeHTML(titleText)}</strong>
                            </div>
                            ${showOrig ? `<div class="meta-original-file">Original: ${escapeHTML(doc.file_name)}</div>` : ""}
                            <div class="doc-meta-tags">
                                <span class="meta-pill owner">👤 ${escapeHTML(ownerTag)}</span>
                                ${doc.folder_name ? `<span class="meta-pill folder">📂 ${escapeHTML(doc.folder_name)}</span>` : ""}
                                ${doc.physical_location ? `<span class="meta-pill location">📍 ${escapeHTML(doc.physical_location)}</span>` : ""}
                            </div>
                            <p>${escapeHTML(dateMeta ? dateMeta.replace(/^ · /, "") : (doc.category !== displayType && doc.category !== "Auto-Detect" ? doc.category : ""))}</p>
                            ${renewal ? `<div class="renewal-note-text">${escapeHTML(renewal.note)}</div>` : ""}
                        </div>
                    </div>

                    <div class="doc-badges">
                        <span class="status ${consistencyClass}">
                            ${escapeHTML(doc.status)}
                        </span>
                        <span class="status ${exp.badgeClass}" title="${escapeHTML(exp.detailText)}">
                            ${escapeHTML(exp.label)}
                        </span>
                    </div>

                    <div class="document-actions">
                        ${doc.expiry_date ? `
                            <button class="calendar-btn"
                                data-action="export-ics"
                                data-id="${escapeHTML(doc.id)}"
                                title="Download calendar reminder (.ics)">
                                📅 .ics
                            </button>
                        ` : ""}
                        ${renewal ? `
                            <a class="renewal-link-btn"
                                href="${escapeHTML(renewal.url)}"
                                target="_blank"
                                rel="noopener noreferrer">
                                Renew / Info ↗
                            </a>
                        ` : ""}
                        ${findHistoryForFile(doc.file_name) ? `
                            <button class="doc-action-btn"
                                data-action="view-report"
                                data-filename="${escapeHTML(doc.file_name)}">
                                Report
                            </button>
                        ` : ""}
                        <button class="doc-action-btn edit-expiry-btn"
                            data-action="edit-expiry"
                            data-id="${escapeHTML(doc.id)}">
                            Edit Expiry
                        </button>
                        <button class="doc-action-btn"
                            data-action="preview"
                            data-id="${escapeHTML(doc.id)}"
                            data-path="${escapeHTML(doc.file_path)}">
                            Preview
                        </button>
                        <button class="doc-action-btn"
                            data-action="download"
                            data-id="${escapeHTML(doc.id)}"
                            data-path="${escapeHTML(doc.file_path)}">
                            Download
                        </button>
                        <button class="doc-action-btn delete-btn"
                            data-action="delete"
                            data-path="${escapeHTML(doc.file_path)}"
                            data-id="${escapeHTML(doc.id)}">
                            Delete
                        </button>
                    </div>
                </div>
            `;
        }).join("");
    }

    // Recent Documents on Dashboard (fixed status badge color bug!)
    recentDocuments.innerHTML = documents.slice(0, 4).map(doc => {
        const consistencyClass = getConsistencyBadgeClass(doc.status);
        const exp = getExpiryDetails(doc);
        const displayType = getDocDisplayType(doc);

        return `
            <div class="document-row">
                <div class="document-info">
                    <div class="document-icon">📄</div>
                    <div>
                        <div class="doc-title-row">
                            <span class="report-doc-type-label">${escapeHTML(displayType)}</span>
                            <strong>${escapeHTML(doc.file_name)}</strong>
                        </div>
                        <p>${escapeHTML(doc.category !== "Auto-Detect" ? doc.category : displayType)}</p>
                    </div>
                </div>
                <div class="doc-badges">
                    <span class="status ${consistencyClass}">
                        ${escapeHTML(doc.status)}
                    </span>
                    <span class="status ${exp.badgeClass}">
                        ${escapeHTML(exp.label)}
                    </span>
                </div>
            </div>
        `;
    }).join("");
}

function renderExpiryReminders() {
    const container = document.getElementById("reminders-container");
    if (!container) return;

    const buckets = {
        expired: [],
        d30: [],
        d60: [],
        d90: [],
        review: [],
        valid: [],
        none: []
    };

    documents.forEach(doc => {
        const exp = getExpiryDetails(doc);
        if (exp.bucket === "Expired") {
            buckets.expired.push({ doc, exp });
        } else if (exp.bucket === "Needs Review") {
            buckets.review.push({ doc, exp });
        } else if (exp.daysRemaining !== null) {
            if (exp.daysRemaining <= 30) buckets.d30.push({ doc, exp });
            else if (exp.daysRemaining <= 60) buckets.d60.push({ doc, exp });
            else if (exp.daysRemaining <= 90) buckets.d90.push({ doc, exp });
            else buckets.valid.push({ doc, exp });
        } else {
            buckets.none.push({ doc, exp });
        }
    });

    const sortByDays = (a, b) => (a.exp.daysRemaining ?? 99999) - (b.exp.daysRemaining ?? 99999);
    buckets.expired.sort(sortByDays);
    buckets.d30.sort(sortByDays);
    buckets.d60.sort(sortByDays);
    buckets.d90.sort(sortByDays);
    buckets.valid.sort(sortByDays);

    document.getElementById("count-expired").textContent = buckets.expired.length;
    document.getElementById("count-30").textContent = buckets.d30.length;
    document.getElementById("count-60").textContent = buckets.d60.length;
    document.getElementById("count-90").textContent = buckets.d90.length;
    document.getElementById("count-review").textContent = buckets.review.length;
    document.getElementById("count-valid").textContent = buckets.valid.length;

    if (documents.length === 0) {
        container.innerHTML = `
            <div class="content-card">
                <p class="muted-empty">No documents to track yet. Upload a document to extract expiry dates automatically.</p>
            </div>
        `;
        return;
    }

    const groups = [
        { key: "expired", title: "🚨 Expired — Renew Immediately", items: buckets.expired },
        { key: "d30", title: "⏰ Due Within 30 Days", items: buckets.d30 },
        { key: "review", title: "❓ Needs Manual Confirmation (Blurry / Uncertain OCR)", items: buckets.review },
        { key: "d60", title: "📅 Due in 31–60 Days", items: buckets.d60 },
        { key: "d90", title: "🗓️ Due in 61–90 Days", items: buckets.d90 },
        { key: "valid", title: "✅ Valid (More Than 90 Days Remaining)", items: buckets.valid },
        { key: "none", title: "📄 No Expiry Date Tracked", items: buckets.none }
    ].filter(g => g.items.length > 0);

    container.innerHTML = groups.map(group => `
        <div class="content-card">
            <div class="reminder-group-title">
                <h3>${escapeHTML(group.title)}</h3>
                <span class="status neutral">${group.items.length}</span>
            </div>

            ${group.items.map(({ doc, exp }) => {
                const remDays = Number(doc.reminder_days) || 30;
                const showNote =
                    doc.expiry_note &&
                    doc.expiry_source === "manual" &&
                    doc.expiry_note !== exp.detailText;
                const displayType = getDocDisplayType(doc);
                const renewal = getRenewalInfo(doc);
                const titleText = doc.display_name || doc.file_name;
                return `
                    <div class="reminder-item">
                        <div class="reminder-main">
                            <div class="doc-title-row">
                                <span class="report-doc-type-label">${escapeHTML(displayType)}</span>
                                <h4>${escapeHTML(titleText)}</h4>
                            </div>
                            <div class="doc-meta-tags">
                                <span class="meta-pill owner">👤 ${escapeHTML(doc.owner_profile || "Self")}</span>
                                ${doc.folder_name ? `<span class="meta-pill folder">📂 ${escapeHTML(doc.folder_name)}</span>` : ""}
                                ${doc.physical_location ? `<span class="meta-pill location">📍 ${escapeHTML(doc.physical_location)}</span>` : ""}
                            </div>
                            <p class="reminder-meta">
                                ${escapeHTML(exp.detailText)}
                            </p>
                            ${renewal ? `<div class="renewal-note-text">${escapeHTML(renewal.note)}</div>` : ""}
                            ${showNote ? `<span class="reminder-note">Note: ${escapeHTML(doc.expiry_note)}</span>` : ""}
                        </div>

                        <div class="reminder-controls">
                            ${doc.expiry_date ? `
                                <button class="calendar-btn"
                                    data-action="export-ics"
                                    data-id="${escapeHTML(doc.id)}"
                                    title="Add reminder to Google / Phone Calendar">
                                    📅 .ics
                                </button>
                            ` : ""}
                            ${renewal ? `
                                <a class="renewal-link-btn"
                                    href="${escapeHTML(renewal.url)}"
                                    target="_blank"
                                    rel="noopener noreferrer">
                                    Learn more / Renew ↗
                                </a>
                            ` : ""}
                            ${getSourceTagHTML(doc.expiry_source)}
                            <span class="status ${exp.badgeClass}">${escapeHTML(exp.label)}</span>
                            ${doc.expiry_date ? `
                                <select class="reminder-select" data-action="change-reminder" data-id="${escapeHTML(doc.id)}" aria-label="Reminder window">
                                    <option value="30" ${remDays === 30 ? "selected" : ""}>Alert: 30d</option>
                                    <option value="60" ${remDays === 60 ? "selected" : ""}>Alert: 60d</option>
                                    <option value="90" ${remDays === 90 ? "selected" : ""}>Alert: 90d</option>
                                </select>
                            ` : ""}
                            <button class="doc-action-btn edit-expiry-btn" data-action="edit-expiry" data-id="${escapeHTML(doc.id)}">
                                ${doc.expiry_source === "uncertain" ? "Confirm Date" : "Edit Expiry"}
                            </button>
                        </div>
                    </div>
                `;
            }).join("")}
        </div>
    `).join("");
}

// Search & filter listeners
["doc-search", "filter-owner", "filter-folder", "filter-category", "filter-expiry"].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
        el.addEventListener(id === "doc-search" ? "input" : "change", renderDocuments);
    }
});


// ---------- LOAD DOCUMENTS ----------

async function loadDocuments() {
    if (isDemoMode) {
        renderAll();
        return;
    }

    if (!supabaseClient) return;

    const { data: { user }, error: authError } = await supabaseClient.auth.getUser();
    if (authError || !user) {
        documents = [];
        renderAll();
        return;
    }

    const displayName = user.user_metadata?.full_name || user.email || "User";
    setUserAvatar(displayName, user.email || "");

    const { data, error } = await supabaseClient
        .from("documents")
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });

    if (error) {
        console.error("Error loading documents:", error.message);
        showToast("Could not load documents: " + error.message, "error");
        return;
    }

    documents = (data || []).map(row => ({
        ...row,
        expiry_date: row.expiry_date ?? null,
        expiry_source: row.expiry_source ?? "none",
        expiry_note: row.expiry_note ?? null,
        reminder_days: row.reminder_days ?? 30,
        owner_profile: row.owner_profile ?? "Self",
        folder_name: row.folder_name ?? "",
        physical_location: row.physical_location ?? "",
        display_name: row.display_name ?? ""
    }));

    // Detect if the Supabase table hasn't been upgraded yet
    if (documents.length > 0 && !Object.prototype.hasOwnProperty.call(data[0], "expiry_date")) {
        hasExpiryColumns = false;
        hasPhase3Columns = false;
        showSystemBanner(
            "<strong>Database upgrade needed:</strong> Run the latest <code>database_setup.sql</code> inside your Supabase SQL Editor to enable Expiry Tracking, Family Profiles, Folders & Smart Naming."
        );
    } else if (documents.length > 0 && !Object.prototype.hasOwnProperty.call(data[0], "owner_profile")) {
        hasExpiryColumns = true;
        hasPhase3Columns = false;
        showSystemBanner(
            "<strong>Optional DB upgrade available:</strong> Re-run <code>database_setup.sql</code> in Supabase SQL Editor to save Family Member, Folder, Smart Name & Physical Location fields in the cloud."
        );
    } else {
        hasExpiryColumns = true;
        hasPhase3Columns = true;
        showSystemBanner("");
    }

    renderAll();
}


// ---------- SAVE EXPIRY UPDATE (SHARED BY MODAL & INLINE SELECT) ----------

async function updateDocumentExpiry(docId, updates) {
    const doc = documents.find(d => String(d.id) === String(docId));
    if (!doc) return false;

    if (isDemoMode) {
        Object.assign(doc, updates);
        renderAll();
        if (verificationReport) {
            // Keep verification report expiry status synced after manual recovery
            const match = (verificationReport.document_expiry_dates || [])
                .find(item => item.filename === doc.file_name);
            if (match && Object.prototype.hasOwnProperty.call(updates, "expiry_date")) {
                match.expiry_date = updates.expiry_date;
                match.confidence = updates.expiry_source === "manual" ? "high" : match.confidence;
                match.note = updates.expiry_note || (updates.expiry_date ? "Confirmed manually." : "Marked as no expiry.");
                displayVerificationReport(verificationReport);
            }
        }
        return true;
    }

    if (!supabaseClient) return false;

    const { error } = await supabaseClient
        .from("documents")
        .update(updates)
        .eq("id", docId);

    if (error) {
        if (isMissingExpiryColumnError(error)) {
            hasExpiryColumns = false;
            showSystemBanner(
                "<strong>Database upgrade needed:</strong> Your Supabase <code>documents</code> table is missing expiry columns. Run <code>database_setup.sql</code> in the Supabase SQL Editor and refresh."
            );
            showToast("Run database_setup.sql in Supabase first to save expiry dates.", "warning");
        } else {
            showToast("Failed to save expiry update: " + error.message, "error");
        }
        return false;
    }

    Object.assign(doc, updates);
    renderAll();
    return true;
}


// ---------- EDIT EXPIRY MODAL ----------

const expiryModal = document.getElementById("expiry-modal");
const expiryNoExpiryCheckbox = document.getElementById("expiry-modal-no-expiry");
const expiryDateGroup = document.getElementById("expiry-modal-date-group");

function syncModalNoExpiryUI() {
    expiryDateGroup.style.display = expiryNoExpiryCheckbox.checked ? "none" : "block";
}

function openExpiryModal(docId) {
    const doc = documents.find(d => String(d.id) === String(docId));
    if (!doc) return;

    document.getElementById("expiry-modal-doc-id").value = doc.id;
    document.getElementById("expiry-modal-doc-name").textContent = `${doc.file_name} (${doc.category})`;

    const hintEl = document.getElementById("expiry-modal-hint");
    if (doc.expiry_source === "uncertain") {
        hintEl.textContent = doc.expiry_note || "OCR could not read the date clearly. Please enter the printed expiry date manually or mark as No Expiry.";
        hintEl.style.display = "block";
    } else {
        hintEl.style.display = "none";
    }

    const noExp = !doc.expiry_date && doc.expiry_source !== "uncertain";
    expiryNoExpiryCheckbox.checked = noExp;
    document.getElementById("expiry-modal-date").value = doc.expiry_date || "";
    document.getElementById("expiry-modal-reminder").value = String(Number(doc.reminder_days) || 30);
    document.getElementById("expiry-modal-display-name").value = doc.display_name || "";
    document.getElementById("expiry-modal-owner").value = doc.owner_profile || "Self";
    document.getElementById("expiry-modal-folder").value = doc.folder_name || "";
    document.getElementById("expiry-modal-location").value = doc.physical_location || "";
    document.getElementById("expiry-modal-note").value =
        doc.expiry_source === "uncertain" ? "" : (doc.expiry_note || "");

    syncModalNoExpiryUI();
    expiryModal.style.display = "flex";
    if (!history.state?.modal) {
        history.pushState(
            {
                page: currentPageId,
                source: verificationSource,
                historyId: activeHistoryId,
                modal: "expiry"
            },
            "",
            `#${currentPageId}`
        );
    }
}

function closeExpiryModal() {
    closeAllModals(false);
}

expiryNoExpiryCheckbox.addEventListener("change", syncModalNoExpiryUI);
document.getElementById("expiry-modal-close").addEventListener("click", closeExpiryModal);
document.getElementById("expiry-modal-cancel").addEventListener("click", closeExpiryModal);
expiryModal.addEventListener("click", (e) => {
    if (e.target === expiryModal) closeExpiryModal();
});

document.getElementById("expiry-modal-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const docId = document.getElementById("expiry-modal-doc-id").value;
    const isNoExpiry = expiryNoExpiryCheckbox.checked;
    const dateValue = document.getElementById("expiry-modal-date").value.trim();
    const reminderDays = Number(document.getElementById("expiry-modal-reminder").value) || 30;
    const note = document.getElementById("expiry-modal-note").value.trim();

    if (!isNoExpiry && !dateValue) {
        showToast("Please choose an expiry date or tick 'does not expire'.", "warning");
        return;
    }

    const updates = {
        expiry_date: isNoExpiry ? null : dateValue,
        expiry_source: "manual",
        expiry_note: note || (isNoExpiry ? "Marked as no expiry date." : "Confirmed manually."),
        reminder_days: reminderDays
    };

    if (isDemoMode || hasPhase3Columns) {
        updates.display_name = document.getElementById("expiry-modal-display-name").value.trim() || null;
        updates.owner_profile = document.getElementById("expiry-modal-owner").value || "Self";
        updates.folder_name = document.getElementById("expiry-modal-folder").value || null;
        updates.physical_location = document.getElementById("expiry-modal-location").value.trim() || null;
    }

    const ok = await updateDocumentExpiry(docId, updates);
    if (ok) {
        closeExpiryModal();
        showToast("Expiry tracking updated!", "success");
    }
});


// ---------- DELEGATED DOCUMENT ACTIONS ----------

async function handleDocumentActionClick(event) {
    const button = event.target.closest("[data-action]");
    if (!button) return;

    const action = button.dataset.action;
    const docId = button.dataset.id;
    const filePath = button.dataset.path;

    if (action === "view-report") {
        const entry = findHistoryForFile(button.dataset.filename);
        if (entry) {
            activeHistoryId = entry.id;
            verificationReport = entry.report;
            displayVerificationReport(entry.report);
            renderHistorySwitcher();
            showPage("verification", { source: "documents" });
        } else {
            showToast("No saved verification report found for this file yet.", "info");
        }
        return;
    }

    if (action === "export-ics") {
        const doc = documents.find(d => String(d.id) === String(docId));
        if (doc) downloadExpiryICS(doc);
        return;
    }

    if (action === "edit-expiry") {
        openExpiryModal(docId);
        return;
    }

    if (action === "delete") {
        if (!confirm("Are you sure you want to delete this document?")) return;

        if (isDemoMode) {
            documents = documents.filter(d => String(d.id) !== String(docId));
            renderAll();
            showToast("Document removed from demo vault.", "success");
            return;
        }

        try {
            const { error: storageError } = await supabaseClient.storage
                .from(BUCKET_NAME)
                .remove([filePath]);
            if (storageError) throw storageError;

            const { error: dbError } = await supabaseClient
                .from("documents")
                .delete()
                .eq("id", docId);
            if (dbError) throw dbError;

            showToast("Document deleted successfully!", "success");
            await loadDocuments();
        } catch (error) {
            showToast("Delete failed: " + error.message, "error");
        }
        return;
    }

    if (action === "preview" || action === "download") {
        const doc = documents.find(d => String(d.id) === String(docId));
        if (isDemoMode) {
            if (doc && localFilePreviews.has(doc.file_name)) {
                if (action === "preview") {
                    openLocalPreviewModal(doc.file_name, doc.document_type || doc.category);
                } else {
                    const prev = localFilePreviews.get(doc.file_name);
                    const a = document.createElement("a");
                    a.href = prev.url;
                    a.download = doc.file_name;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                }
                return;
            }
            showToast("Sample file preview/download is simulated in Demo Mode.", "info");
            return;
        }

        let previewTab = null;
        if (action === "preview") {
            previewTab = window.open("about:blank", "_blank");
        }

        try {
            const { data, error } = await supabaseClient.storage
                .from(BUCKET_NAME)
                .createSignedUrl(
                    filePath,
                    60,
                    action === "download" ? { download: true } : {}
                );
            if (error) throw error;

            // Transparently check if the file was client-side encrypted (DSV1 header)
            const fileRes = await fetch(data.signedUrl);
            if (!fileRes.ok) throw new Error("Failed to fetch stored file.");
            const rawBuffer = await fileRes.arrayBuffer();
            const isEnc = isEncryptedBuffer(rawBuffer);

            if (isEnc) {
                const pass = getEncryptionPassphrase();
                if (!pass) {
                    if (previewTab) previewTab.close();
                    showToast("This file is AES-256 encrypted. Enter your Encryption Passphrase in Settings first.", "warning");
                    showPage("settings");
                    return;
                }
                const doc = documents.find(d => String(d.id) === String(docId));
                const plainBytes = await decryptBytesAES256(rawBuffer, pass);
                const ext = (doc?.file_name || "").split(".").pop().toLowerCase();
                const mime = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : "image/jpeg";
                const blobUrl = URL.createObjectURL(new Blob([plainBytes], { type: mime }));

                if (action === "preview") {
                    if (previewTab) previewTab.location.href = blobUrl;
                    else {
                        const modal = document.getElementById("preview-modal");
                        const titleEl = document.getElementById("preview-modal-title");
                        const subEl = document.getElementById("preview-modal-subtitle");
                        const bodyEl = document.getElementById("preview-modal-body");
                        const rotateBtn = document.getElementById("preview-rotate-btn");
                        if (modal && bodyEl) {
                            titleEl.textContent = getDocDisplayType(doc);
                            subEl.textContent = `${doc?.display_name || doc?.file_name || "Document"} (Decrypted)`;
                            previewRotationDeg = 0;
                            if (rotateBtn) rotateBtn.style.display = mime.startsWith("image/") ? "inline-block" : "none";
                            bodyEl.innerHTML = mime.startsWith("image/")
                                ? `<img id="preview-modal-img" src="${escapeHTML(blobUrl)}" alt="Preview">`
                                : `<iframe src="${escapeHTML(blobUrl)}" title="Preview"></iframe>`;
                            modal.style.display = "flex";
                        }
                    }
                } else {
                    const a = document.createElement("a");
                    a.href = blobUrl;
                    a.download = doc?.file_name || "document";
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                }
                setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
                return;
            }

            if (action === "preview") {
                if (previewTab) previewTab.location.href = data.signedUrl;
                else showToast("Please allow pop-ups to preview documents.", "warning");
            } else {
                window.location.href = data.signedUrl;
            }
        } catch (error) {
            if (previewTab) previewTab.close();
            showToast("Could not open document: " + error.message, "error");
        }
    }
}

document.getElementById("document-list")?.addEventListener("click", handleDocumentActionClick);
document.getElementById("reminders-container")?.addEventListener("click", handleDocumentActionClick);

document.getElementById("reminders-container")?.addEventListener("change", async (event) => {
    const select = event.target.closest("[data-action='change-reminder']");
    if (!select) return;
    const docId = select.dataset.id;
    const reminderDays = Number(select.value) || 30;
    const ok = await updateDocumentExpiry(docId, { reminder_days: reminderDays });
    if (ok) {
        showToast(`Reminder window updated to ${reminderDays} days before expiry.`, "success");
    }
});

document.getElementById("verification-list")?.addEventListener("click", (event) => {
    const previewBtn = event.target.closest("[data-action='preview-local']");
    if (previewBtn) {
        openLocalPreviewModal(previewBtn.dataset.filename, previewBtn.dataset.doctype);
        return;
    }
    const btn = event.target.closest("[data-action='edit-expiry-by-name']");
    if (!btn) return;
    const name = btn.dataset.filename;
    const doc = documents.find(d => d.file_name === name);
    if (doc) openExpiryModal(doc.id);
    else showToast("Document not found in vault list.", "warning");
});


// ---------- UPLOAD MODE & FILE SELECTION ----------

const fileInput = document.getElementById("file-input");
const fileNameDisplay = document.getElementById("file-name");
const progressDisplay = document.getElementById("verification-progress");
const uploadButton = document.getElementById("upload-btn");
const chooseFilesLabel = document.getElementById("choose-files-label");
const uploadCard = document.querySelector(".upload-card");

function renderSelectedFiles() {
    if (!fileNameDisplay) return;

    if (chooseFilesLabel) {
        chooseFilesLabel.textContent =
            selectedUploadFiles.length > 0
                ? "+ Add More Documents"
                : "Choose Documents";
    }

    if (selectedUploadFiles.length === 0) {
        fileNameDisplay.textContent = "No files selected";
        return;
    }

    const chipsHTML = selectedUploadFiles
        .map((file, idx) => `
            <span class="file-chip">
                <span>📄 ${escapeHTML(file.name)}</span>
                <button
                    type="button"
                    class="file-chip-remove"
                    data-remove-index="${idx}"
                    aria-label="Remove ${escapeHTML(file.name)}"
                    title="Remove file"
                >×</button>
            </span>
        `)
        .join("");

    const clearHTML =
        selectedUploadFiles.length > 1
            ? `<button type="button" class="file-clear-btn" id="clear-selected-files">Clear all (${selectedUploadFiles.length})</button>`
            : "";

    fileNameDisplay.innerHTML = chipsHTML + clearHTML;
}

function addFilesToQueue(newFiles) {
    let addedCount = 0;
    let duplicateCount = 0;

    Array.from(newFiles || []).forEach(file => {
        const exists = selectedUploadFiles.some(
            f => f.name.toLowerCase() === file.name.toLowerCase()
        );
        if (exists) {
            duplicateCount++;
            return;
        }
        selectedUploadFiles.push(file);
        addedCount++;
    });

    renderSelectedFiles();

    if (duplicateCount > 0 && addedCount === 0) {
        showToast("That file is already added to the list.", "info");
    } else if (duplicateCount > 0) {
        showToast(`Added ${addedCount} file(s); skipped ${duplicateCount} duplicate.`, "info");
    }
}

document.querySelectorAll(".mode-btn").forEach(btn => {
    btn.addEventListener("click", () => {
        uploadMode = btn.dataset.mode;
        document.querySelectorAll(".mode-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");

        const title = document.getElementById("upload-mode-title");
        const desc = document.getElementById("upload-mode-desc");

        if (uploadMode === "verify") {
            title.textContent = "Select Documents to Compare";
            desc.textContent = "Choose 2 or more PDFs or images for consistency checking and expiry detection.";
            uploadButton.textContent = "Upload, Verify & Track Expiry";
        } else {
            title.textContent = "Select Document(s) for Expiry Scan";
            desc.textContent = "Upload 1 or more documents (Passport, Driving Licence, Insurance) to extract expiry dates and set renewal reminders.";
            uploadButton.textContent = "Upload & Scan Expiry Date";
        }
    });
});

if (fileInput) {
    fileInput.addEventListener("change", () => {
        addFilesToQueue(fileInput.files);
        // Reset native input so selecting from another folder or re-picking works cleanly
        fileInput.value = "";
    });
}

if (fileNameDisplay) {
    fileNameDisplay.addEventListener("click", (event) => {
        const removeBtn = event.target.closest("[data-remove-index]");
        if (removeBtn) {
            const idx = Number(removeBtn.dataset.removeIndex);
            if (!Number.isNaN(idx)) {
                selectedUploadFiles.splice(idx, 1);
                renderSelectedFiles();
            }
            return;
        }
        if (event.target.closest("#clear-selected-files")) {
            selectedUploadFiles = [];
            renderSelectedFiles();
        }
    });
}

if (uploadCard) {
    ["dragenter", "dragover"].forEach(evtName => {
        uploadCard.addEventListener(evtName, (e) => {
            e.preventDefault();
            uploadCard.classList.add("drag-over");
        });
    });
    ["dragleave", "drop"].forEach(evtName => {
        uploadCard.addEventListener(evtName, (e) => {
            e.preventDefault();
            uploadCard.classList.remove("drag-over");
        });
    });
    uploadCard.addEventListener("drop", (e) => {
        const droppedFiles = e.dataTransfer?.files;
        if (droppedFiles && droppedFiles.length > 0) {
            addFilesToQueue(droppedFiles);
        }
    });
}


// ---------- DISPLAY VERIFICATION & EXPIRY REPORT ----------

function displayVerificationReport(result) {
    const verificationList = document.getElementById("verification-list");
    const exportBtn = document.getElementById("export-report-btn");
    if (!verificationList) return;

    verificationReport = result;
    if (exportBtn) exportBtn.style.display = "inline-block";

    const isExpiryOnly = Boolean(result.expiry_only);
    const status = result.overall_status || (isExpiryOnly ? "Expiry Scan" : "Inconclusive");
    const summary = normalizeDisplayDates(result.summary || "Analysis completed.");
    const matched = Array.isArray(result.matched_information) ? result.matched_information : [];
    const unmatched = Array.isArray(result.unmatched_information) ? result.unmatched_information : [];
    const missing = Array.isArray(result.missing_information) ? result.missing_information : [];
    const uncertain = Array.isArray(result.uncertain_information) ? result.uncertain_information : [];
    const expiryEntries = Array.isArray(result.document_expiry_dates) ? result.document_expiry_dates : [];

    const statusClass = status.toLowerCase() === "match" ? "match"
        : status.toLowerCase() === "mismatch" ? "mismatch"
        : "inconclusive";

    const docTypeMap = new Map();
    expiryEntries.forEach(entry => {
        if (entry?.filename && entry?.document_type) {
            docTypeMap.set(entry.filename, entry.document_type);
        }
    });

    const getDocLabel = (filename) => {
        if (docTypeMap.has(filename)) return docTypeMap.get(filename);
        const match = documents.find(d => d.file_name === filename);
        if (match?.document_type) return match.document_type;
        if (match?.category) return match.category;
        return "Document";
    };

    const renderThumbHTML = (filename, docType) => {
        const preview = localFilePreviews.get(filename);
        if (preview?.isImage) {
            return `
                <button type="button" class="report-thumb-btn"
                    data-action="preview-local"
                    data-filename="${escapeHTML(filename)}"
                    data-doctype="${escapeHTML(docType)}"
                    title="Click to preview ${escapeHTML(docType)}">
                    <img src="${escapeHTML(preview.url)}" alt="${escapeHTML(docType)}">
                </button>`;
        }
        if (preview?.isPdf) {
            return `
                <button type="button" class="report-thumb-btn"
                    data-action="preview-local"
                    data-filename="${escapeHTML(filename)}"
                    data-doctype="${escapeHTML(docType)}"
                    title="Click to preview PDF">
                    <span class="report-thumb-pdf">PDF</span>
                </button>`;
        }
        const isPdfName = /\.pdf$/i.test(filename || "");
        return `<div class="report-thumb-btn" aria-hidden="true">${isPdfName ? `<span class="report-thumb-pdf">PDF</span>` : `<span class="report-thumb-fallback">📄</span>`}</div>`;
    };

    const renderValueRow = (filename, value) => {
        const docType = getDocLabel(filename);
        return `
            <li>
                <span class="report-value-main">${escapeHTML(value)}</span>
                <div class="report-doc-source">
                    <div class="report-doc-labels">
                        <span class="report-doc-type-label">${escapeHTML(docType)}</span>
                        <span class="report-file-sub">${escapeHTML(filename)}</span>
                    </div>
                    ${renderThumbHTML(filename, docType)}
                </div>
            </li>
        `;
    };

    const showValues = (values, fieldName = "") => {
        if (values === null || values === undefined) {
            return `<p class="report-empty">No details provided.</p>`;
        }

        // Convert plain key/value object ({ "doc1.jpg": "Susanta Ghoroi" }) into list entries
        let entries = [];
        if (Array.isArray(values)) {
            entries = values;
        } else if (typeof values === "object") {
            entries = Object.entries(values).map(([filename, value]) => ({
                filename,
                value
            }));
        } else {
            return `<p class="report-plain-value">${escapeHTML(formatReportValue(fieldName, values))}</p>`;
        }

        if (!entries.length) return `<p class="report-empty">No details provided.</p>`;

        return `<ul class="report-value-list">${entries.map(entry => {
            if (typeof entry === "string") return `<li><span class="report-value-main">${escapeHTML(formatReportValue(fieldName, entry))}</span></li>`;
            if (entry && typeof entry === "object") {
                if ("filename" in entry || "file_name" in entry) {
                    const filename = entry.filename || entry.file_name || "Document";
                    const rawVal = entry.value ?? entry.extracted_value ?? "Not available";
                    return renderValueRow(filename, formatReportValue(fieldName, rawVal));
                }
                return Object.entries(entry).map(([k, v]) => {
                    return renderValueRow(k, formatReportValue(fieldName, v ?? "Not available"));
                }).join("");
            }
            return `<li><span class="report-value-main">${escapeHTML(formatReportValue(fieldName, entry))}</span></li>`;
        }).join("")}</ul>`;
    };

    const expiryHTML = expiryEntries.length
        ? expiryEntries.map(entry => {
            const tempDoc = {
                expiry_date: entry.expiry_date || null,
                expiry_source: entry.confidence === "uncertain" ? "uncertain" : (entry.expiry_date ? "ai_detected" : "none"),
                expiry_note: entry.note || "",
                reminder_days: 30
            };
            const exp = getExpiryDetails(tempDoc);
            const docType = entry.document_type || getDocLabel(entry.filename);
            return `
                <article class="report-detail-card">
                    <div class="report-expiry-row">
                        <div class="report-expiry-left">
                            ${renderThumbHTML(entry.filename, docType)}
                            <div class="report-expiry-meta">
                                <strong><span class="report-doc-type-label">${escapeHTML(docType)}</span> ${escapeHTML(entry.filename)}</strong>
                                <small>${escapeHTML(normalizeDisplayDates(entry.note || exp.detailText))}</small>
                            </div>
                        </div>
                        <div class="reminder-controls">
                            <span class="status ${exp.badgeClass}">${escapeHTML(exp.label)}</span>
                            <button class="doc-action-btn edit-expiry-btn"
                                data-action="edit-expiry-by-name"
                                data-filename="${escapeHTML(entry.filename)}">
                                ${entry.confidence === "uncertain" ? "Confirm Date" : "Edit"}
                            </button>
                        </div>
                    </div>
                </article>
            `;
        }).join("")
        : `<p class="report-empty">No expiry information returned for this upload.</p>`;

    const matchedHTML = matched.length ? matched.map(item => {
        if (typeof item === "string") return `<article class="report-detail-card"><h5>Matched detail</h5><p>${escapeHTML(normalizeDisplayDates(item))}</p></article>`;
        const fName = item.field || "Matching information";
        return `<article class="report-detail-card"><h5>${escapeHTML(fName)}</h5>${showValues(item.values ?? item.document_values ?? item.value, fName)}</article>`;
    }).join("") : `<p class="report-empty">No matching fields were identified.</p>`;

    const unmatchedHTML = unmatched.length ? unmatched.map(item => {
        if (typeof item === "string") return `<article class="report-detail-card"><h5>Mismatch</h5><p>${escapeHTML(normalizeDisplayDates(item))}</p></article>`;
        const fName = item.field || "Mismatched information";
        return `<article class="report-detail-card"><h5>${escapeHTML(fName)}</h5><p class="report-explain">The following documents contain different values:</p>${showValues(item.values ?? item.document_values ?? item.value, fName)}</article>`;
    }).join("") : `<p class="report-empty">No mismatched fields were identified.</p>`;

    const missingHTML = missing.length ? missing.map(item => {
        if (typeof item === "string") return `<li>${escapeHTML(item)}</li>`;
        const field = item.field || "Information";
        const files = item.filenames || item.documents || [];
        const formattedFiles = Array.isArray(files)
            ? files.map(f => `${getDocLabel(f)} (${f})`).join(", ")
            : String(files);
        return `<li><strong>${escapeHTML(field)}</strong><span>Not found in: ${escapeHTML(formattedFiles)}</span></li>`;
    }).join("") : `<li class="report-empty">No missing information was reported.</li>`;

    const uncertainHTML = uncertain.length ? uncertain.map(item => {
        if (typeof item === "string") return `<li>${escapeHTML(item)}</li>`;
        return `<li><strong>${escapeHTML(item.field || "Uncertain information")}</strong><span>${escapeHTML(item.reason || item.details || JSON.stringify(item))}</span></li>`;
    }).join("") : "";

    verificationList.innerHTML = `
        <div class="verification-report">
            <div class="report-overview ${statusClass}">
                <div><span class="report-eyebrow">${isExpiryOnly ? "EXPIRY SCAN RESULT" : "OVERALL RESULT"}</span><h3>${escapeHTML(status)}</h3></div>
                <p>${escapeHTML(summary)}</p>
            </div>

            <section class="report-section-card expiry-section">
                <div class="report-section-heading">
                    <span class="report-icon">⏰</span>
                    <div>
                        <h4>Expiry Date Check</h4>
                        <p>Detected validity dates are saved to your Expiry Reminders tab. Blurry or uncertain dates must be confirmed manually.</p>
                    </div>
                    <b>${expiryEntries.length}</b>
                </div>
                <div class="report-details">${expiryHTML}</div>
            </section>

            ${!isExpiryOnly ? `
                <div class="report-legend">
                    <span><i class="legend-dot good"></i> Same information</span>
                    <span><i class="legend-dot bad"></i> Different information</span>
                    <span><i class="legend-dot missing"></i> Not present</span>
                </div>
                <section class="report-section-card matched-section">
                    <div class="report-section-heading"><span class="report-icon">✓</span><div><h4>What matched</h4><p>These details have the same value across the documents checked.</p></div><b>${matched.length}</b></div>
                    <div class="report-details">${matchedHTML}</div>
                </section>
                <section class="report-section-card unmatched-section">
                    <div class="report-section-heading"><span class="report-icon">!</span><div><h4>What did not match</h4><p>These details have different values. Review the documents listed below.</p></div><b>${unmatched.length}</b></div>
                    <div class="report-details">${unmatchedHTML}</div>
                </section>
                <section class="report-section-card missing-section">
                    <div class="report-section-heading"><span class="report-icon">−</span><div><h4>Information missing from some documents</h4><p>A missing field is not automatically a mismatch.</p></div><b>${missing.length}</b></div>
                    <ul class="report-missing-list">${missingHTML}</ul>
                </section>
                ${uncertain.length ? `<section class="report-section-card uncertain-section"><div class="report-section-heading"><span class="report-icon">?</span><div><h4>Needs manual review</h4><p>AI could not confidently read or compare these details.</p></div><b>${uncertain.length}</b></div><ul class="report-missing-list">${uncertainHTML}</ul></section>` : ""}
            ` : ""}

            <p class="report-disclaimer">AI-assisted comparison and expiry extraction only. This is not official document authentication. Always confirm critical dates on the original document.</p>
        </div>
    `;
}


// ---------- DEMO UPLOAD SIMULATION ----------

function simulateDemoUpload(selectedFiles, category, manualExpiry, reminderDays) {
    const expiryEntries = [];
    const newRecords = selectedFiles.map((file, idx) => {
        const lower = file.name.toLowerCase();
        let expiryDate = null;
        let source = "none";
        let note = "No expiry date detected on this document type.";
        let docType = category;

        if (selectedFiles.length === 1 && manualExpiry) {
            expiryDate = manualExpiry;
            source = "manual";
            note = "Entered manually during upload.";
        } else if (lower.includes("blur") || lower.includes("unclear")) {
            expiryDate = null;
            source = "uncertain";
            note = "Image appears blurry — could not confidently read expiry date. Click Confirm Date to enter manually.";
        } else if (lower.includes("passport")) {
            expiryDate = addDaysFromToday(18);
            source = "ai_detected";
            docType = "Passport";
            note = "Detected from Date of Expiry field (simulated in Demo Mode).";
        } else if (lower.includes("licen") || lower.includes("dl")) {
            expiryDate = addDaysFromToday(48);
            source = "ai_detected";
            docType = "Driving Licence";
            note = "Detected from Valid Till field (simulated in Demo Mode).";
        } else if (lower.includes("insur")) {
            expiryDate = addDaysFromToday(-3);
            source = "ai_detected";
            docType = "Insurance Policy";
            note = "Policy end date already passed (simulated in Demo Mode).";
        } else if (lower.includes("aadhaar") || lower.includes("pan") || lower.includes("marksheet")) {
            expiryDate = null;
            source = "none";
            docType = "Identity / Academic";
            note = "This document type does not expire.";
        } else {
            expiryDate = addDaysFromToday(75 + idx * 10);
            source = "ai_detected";
            note = "Simulated expiry date detected in Demo Mode.";
        }

        expiryEntries.push({
            filename: file.name,
            document_type: docType,
            expiry_date: expiryDate,
            confidence: source === "uncertain" ? "uncertain" : (expiryDate ? "high" : "none"),
            note
        });

        return {
            id: `demo-${Date.now()}-${idx}`,
            file_name: file.name,
            category,
            status: uploadMode === "verify" ? "Consistent" : "Pending Review",
            file_path: `demo/${file.name}`,
            expiry_date: expiryDate,
            expiry_source: source,
            expiry_note: note,
            reminder_days: reminderDays,
            created_at: new Date().toISOString()
        };
    });

    registerLocalPreviews(selectedFiles);
    documents.unshift(...newRecords);

    const simulatedReport = {
        expiry_only: uploadMode === "expiry",
        overall_status: uploadMode === "expiry" ? "Expiry Scan" : "Match",
        summary: uploadMode === "expiry"
            ? "Demo expiry scan finished. Review detected or uncertain dates below."
            : "Demo comparison completed. Tip: name a file with 'blur' to test uncertain OCR recovery, or 'insurance' to test an expired alert.",
        matched_information: uploadMode === "verify" ? [{
            field: "Full Name",
            values: selectedFiles.map(f => ({ filename: f.name, value: "Ansh Verma (Demo)" }))
        }] : [],
        unmatched_information: [],
        missing_information: [],
        uncertain_information: expiryEntries
            .filter(e => e.confidence === "uncertain")
            .map(e => ({ field: `Expiry Date (${e.filename})`, reason: e.note })),
        document_expiry_dates: expiryEntries
    };

    saveReportToHistory(simulatedReport, uploadMode === "expiry" ? "Recent Upload Scan" : "Recent Upload Check");
    displayVerificationReport(simulatedReport);
    renderAll();
    selectedUploadFiles = [];
    fileInput.value = "";
    document.getElementById("manual-expiry-date").value = "";
    renderSelectedFiles();
    progressDisplay.textContent = "Demo scan completed!";
    showToast("Demo upload & expiry tracking complete!", "success");
    showPage(uploadMode === "expiry" ? "reminders" : "verification", { source: "upload" });
}


// ---------- UPLOAD AND VERIFY / SCAN EXPIRY ----------

if (uploadButton && fileInput) {
    uploadButton.addEventListener("click", async () => {
        const selectedFiles = [...selectedUploadFiles];
        const category = document.getElementById("doc-category")?.value || "Other";
        const manualExpiry = (document.getElementById("manual-expiry-date")?.value || "").trim();
        const reminderDays = Number(document.getElementById("manual-reminder-days")?.value) || 30;
        const ownerProfile = document.getElementById("upload-owner-profile")?.value || "Self";
        const folderName = document.getElementById("upload-folder-name")?.value || "";
        const physicalLocation = (document.getElementById("upload-physical-location")?.value || "").trim();
        const quickCheckOnly = Boolean(document.getElementById("quick-check-only")?.checked);
        const minFiles = uploadMode === "verify" ? 2 : 1;

        if (selectedFiles.length < minFiles) {
            showToast(
                uploadMode === "verify"
                    ? "Please select at least 2 documents to compare."
                    : "Please select at least 1 document to scan.",
                "warning"
            );
            return;
        }

        const allowedTypes = ["application/pdf", "image/png", "image/jpeg"];
        for (const file of selectedFiles) {
            if (!allowedTypes.includes(file.type)) {
                showToast("Unsupported file format: " + file.name, "error");
                return;
            }
            if (file.size > 50 * 1024 * 1024) {
                showToast(file.name + " exceeds the 50 MB limit.", "error");
                return;
            }
        }

        if (manualExpiry && selectedFiles.length > 1) {
            showToast("Manual expiry date is only applied when uploading 1 document. AI will scan each file separately.", "info");
        }

        if (isDemoMode || quickCheckOnly) {
            const liveReady = await checkBackendStatus();
            if (!liveReady) {
                simulateDemoUpload(selectedFiles, category, manualExpiry, reminderDays);
                return;
            }

            // Live VaultIQ Check in local memory only (no cloud storage save!)
            uploadButton.disabled = true;
            uploadButton.textContent = "Analyzing with VaultIQ...";
            progressDisplay.textContent =
                uploadMode === "verify"
                    ? "Running VaultIQ consistency & expiry check..."
                    : "Scanning expiry date with VaultIQ...";

            try {
                const endpoint = uploadMode === "verify" ? "/verify" : "/extract-expiry";
                const formData = new FormData();
                selectedFiles.forEach(file => {
                    formData.append("documents", file, file.name);
                });

                const response = await fetch(`${API_URL}${endpoint}`, {
                    method: "POST",
                    body: formData
                });
                const result = await response.json();
                if (!response.ok) {
                    throw new Error(result.error || "AI processing failed.");
                }

                const expiryMap = new Map();
                (result.document_expiry_dates || []).forEach(entry => {
                    if (entry?.filename) expiryMap.set(entry.filename, entry);
                });

                let docStatus = "Pending Review";
                if (uploadMode === "verify") {
                    if (result.overall_status === "Match") docStatus = "Consistent";
                    else if (result.overall_status === "Mismatch") docStatus = "Issue Found";
                }

                const manualApplied = selectedFiles.length === 1 && manualExpiry;

                const newRecords = selectedFiles.map((file, idx) => {
                    const aiExpiry = expiryMap.get(file.name);
                    let expiryDate = null;
                    let source = "none";
                    let note = "No expiry date found.";

                    if (manualApplied) {
                        expiryDate = manualExpiry;
                        source = "manual";
                        note = "Entered manually during upload.";
                    } else if (aiExpiry) {
                        expiryDate = aiExpiry.expiry_date || null;
                        if (aiExpiry.expiry_date) {
                            source = aiExpiry.confidence === "uncertain" ? "uncertain" : "ai_detected";
                        } else if (aiExpiry.confidence === "uncertain") {
                            source = "uncertain";
                        } else {
                            source = "none";
                        }
                        note = aiExpiry.note || note;
                    }

                    const detectedType = aiExpiry?.document_type && aiExpiry.document_type !== "Document"
                        ? aiExpiry.document_type
                        : (category === "Auto-Detect" ? "Document" : category);

                    return {
                        id: `live-local-${Date.now()}-${idx}`,
                        file_name: file.name,
                        display_name: buildSmartDocumentName(detectedType, ownerProfile, expiryDate, file.name),
                        document_type: detectedType,
                        category: category === "Auto-Detect" ? detectedType : category,
                        owner_profile: ownerProfile,
                        folder_name: folderName,
                        physical_location: physicalLocation,
                        status: docStatus,
                        file_path: `local/${file.name}`,
                        expiry_date: expiryDate,
                        expiry_source: source,
                        expiry_note: note,
                        reminder_days: reminderDays,
                        created_at: new Date().toISOString()
                    };
                });

                registerLocalPreviews(selectedFiles);
                documents.unshift(...newRecords);
                renderAll();

            if (uploadMode === "expiry") {
                result.expiry_only = true;
                result.overall_status = "Expiry Scan";
                result.summary = "VaultIQ expiry scan completed (stored locally in this browser session only).";
            }

                saveReportToHistory(result, uploadMode === "expiry" ? "Recent Upload Scan" : "Recent Upload Check");
                displayVerificationReport(result);
                renderAll();
                progressDisplay.textContent = "VaultIQ analysis completed!";
                showToast("VaultIQ check completed! (Not saved to cloud)", "success");

                selectedUploadFiles = [];
                fileInput.value = "";
                document.getElementById("manual-expiry-date").value = "";
                renderSelectedFiles();
                showPage("verification", { source: "upload" });
            } catch (error) {
                console.error("Live AI check error:", error);
                progressDisplay.textContent = "AI error: " + error.message;
                showToast("AI error: " + error.message, "error");
            } finally {
                uploadButton.disabled = false;
                uploadButton.textContent =
                    uploadMode === "verify"
                        ? "Upload, Verify & Track Expiry"
                        : "Upload & Scan Expiry Date";
            }
            return;
        }

        uploadButton.disabled = true;
        uploadButton.textContent = "Uploading documents...";
        progressDisplay.textContent = "Preparing your documents...";

        const uploadedRecords = [];

        try {
            const { data: { user }, error: authError } = await supabaseClient.auth.getUser();
            if (authError || !user) {
                throw new Error("Please sign in before uploading.");
            }

            // STEP 1: Upload files to Supabase Storage & insert DB rows
            registerLocalPreviews(selectedFiles);
            for (const file of selectedFiles) {
                progressDisplay.textContent = `Uploading ${file.name}...`;
                const safeFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
                const filePath = `${user.id}/${crypto.randomUUID()}-${safeFileName}`;

                let uploadBody = file;
                let uploadMime = file.type;
                const e2eeEnabled = localStorage.getItem(E2EE_ENABLED_KEY) === "1";
                const e2eePass = getEncryptionPassphrase();
                if (e2eeEnabled) {
                    if (!e2eePass) {
                        throw new Error("Encryption is ON — please save your Encryption Passphrase in Settings first.");
                    }
                    progressDisplay.textContent = `Encrypting ${file.name} (AES-256)...`;
                    const plainBuf = await file.arrayBuffer();
                    const encBytes = await encryptBytesAES256(plainBuf, e2eePass);
                    uploadBody = new Blob([encBytes], { type: "application/octet-stream" });
                    uploadMime = "application/octet-stream";
                }

                const { error: storageError } = await supabaseClient.storage
                    .from(BUCKET_NAME)
                    .upload(filePath, uploadBody, {
                        contentType: uploadMime,
                        upsert: false
                    });
                if (storageError) throw storageError;

                const insertPayload = {
                    user_id: user.id,
                    file_name: file.name,
                    category,
                    status: "Pending Review",
                    file_path: filePath
                };

                if (hasExpiryColumns) {
                    insertPayload.reminder_days = reminderDays;
                    if (selectedFiles.length === 1 && manualExpiry) {
                        insertPayload.expiry_date = manualExpiry;
                        insertPayload.expiry_source = "manual";
                        insertPayload.expiry_note = "Entered manually during upload.";
                    }
                }

                if (hasPhase3Columns) {
                    insertPayload.owner_profile = ownerProfile;
                    insertPayload.folder_name = folderName || null;
                    insertPayload.physical_location = physicalLocation || null;
                }

                let { data: insertedDoc, error: dbError } = await supabaseClient
                    .from("documents")
                    .insert(insertPayload)
                    .select()
                    .single();

                // Graceful fallback if table hasn't been migrated yet
                if (dbError && isMissingExpiryColumnError(dbError)) {
                    hasExpiryColumns = false;
                    const fallback = await supabaseClient
                        .from("documents")
                        .insert({
                            user_id: user.id,
                            file_name: file.name,
                            category,
                            status: "Pending Review",
                            file_path: filePath
                        })
                        .select()
                        .single();
                    insertedDoc = fallback.data;
                    dbError = fallback.error;
                }

                if (dbError) {
                    await supabaseClient.storage.from(BUCKET_NAME).remove([filePath]);
                    throw dbError;
                }

                uploadedRecords.push(insertedDoc);
            }

            await loadDocuments();

            // STEP 2: Send documents to VaultIQ backend
            const endpoint = uploadMode === "verify" ? "/verify" : "/extract-expiry";
            progressDisplay.textContent =
                uploadMode === "verify"
                    ? "Documents uploaded. Running VaultIQ consistency & expiry scan..."
                    : "Document uploaded. Scanning expiry date with VaultIQ...";

            const formData = new FormData();
            selectedFiles.forEach(file => {
                formData.append("documents", file, file.name);
            });

            const response = await fetch(`${API_URL}${endpoint}`, {
                method: "POST",
                body: formData
            });

            const result = await response.json();
            if (!response.ok) {
                throw new Error(result.error || "AI processing failed.");
            }

            // STEP 3: Save consistency status & AI-extracted expiry dates back to Supabase
            const expiryMap = new Map();
            (result.document_expiry_dates || []).forEach(entry => {
                if (entry?.filename) expiryMap.set(entry.filename, entry);
            });

            let newStatus = "Pending Review";
            if (uploadMode === "verify") {
                if (result.overall_status === "Match") newStatus = "Consistent";
                else if (result.overall_status === "Mismatch") newStatus = "Issue Found";
            }

            for (const record of uploadedRecords) {
                const updatePayload = {};
                if (uploadMode === "verify") {
                    updatePayload.status = newStatus;
                }

                const manualApplied = selectedFiles.length === 1 && manualExpiry;
                const aiExpiry = expiryMap.get(record.file_name);

                if (hasExpiryColumns && !manualApplied && aiExpiry) {
                    if (aiExpiry.expiry_date) {
                        updatePayload.expiry_date = aiExpiry.expiry_date;
                        updatePayload.expiry_source = aiExpiry.confidence === "uncertain" ? "uncertain" : "ai_detected";
                        updatePayload.expiry_note = aiExpiry.note || "Detected automatically by AI.";
                    } else if (aiExpiry.confidence === "uncertain") {
                        updatePayload.expiry_date = null;
                        updatePayload.expiry_source = "uncertain";
                        updatePayload.expiry_note = aiExpiry.note || "Date was blurry or ambiguous. Please confirm manually.";
                    } else {
                        updatePayload.expiry_date = null;
                        updatePayload.expiry_source = "none";
                        updatePayload.expiry_note = aiExpiry.note || "No expiry date found.";
                    }
                    updatePayload.reminder_days = reminderDays;
                }

                if (hasPhase3Columns && aiExpiry) {
                    const detectedType = aiExpiry.document_type && aiExpiry.document_type !== "Document"
                        ? aiExpiry.document_type
                        : (category === "Auto-Detect" ? "Document" : category);
                    if (category === "Auto-Detect" && detectedType !== "Document") {
                        updatePayload.category = detectedType;
                    }
                    const finalExpiry = manualApplied ? manualExpiry : (aiExpiry.expiry_date || null);
                    updatePayload.display_name = buildSmartDocumentName(detectedType, ownerProfile, finalExpiry, record.file_name);
                }

                if (Object.keys(updatePayload).length > 0) {
                    const { error: updateErr } = await supabaseClient
                        .from("documents")
                        .update(updatePayload)
                        .eq("id", record.id);

                    if (updateErr) {
                        console.error("Update error:", updateErr.message);
                    }
                }
            }

            // STEP 4: Display report & refresh vault
            if (uploadMode === "expiry") {
                result.expiry_only = true;
                result.overall_status = "Expiry Scan";
                result.summary = "AI expiry scan complete. Review detected dates below or manage alerts in Expiry Reminders.";
            }

            saveReportToHistory(result, uploadMode === "expiry" ? "Recent Upload Scan" : "Recent Upload Check");
            displayVerificationReport(result);
            await loadDocuments();

            progressDisplay.textContent = "Completed successfully!";
            showToast(
                uploadMode === "verify"
                    ? "Verification & expiry scan completed!"
                    : "Expiry scan completed and saved!",
                "success"
            );

            selectedUploadFiles = [];
            fileInput.value = "";
            document.getElementById("manual-expiry-date").value = "";
            renderSelectedFiles();
            showPage("verification", { source: "upload" });
        } catch (error) {
            console.error("Upload or verification error:", error);
            progressDisplay.textContent = "Something went wrong: " + error.message;
            showToast("Process error: " + error.message, "error");
            await loadDocuments();
        } finally {
            uploadButton.disabled = false;
            uploadButton.textContent =
                uploadMode === "verify"
                    ? "Upload, Verify & Track Expiry"
                    : "Upload & Scan Expiry Date";
        }
    });
}


// ---------- EXPORT CHECKLIST HELPERS ----------

function downloadTextFile(filename, content) {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

document.getElementById("export-expiry-btn")?.addEventListener("click", () => {
    if (documents.length === 0) {
        showToast("No documents to export yet.", "warning");
        return;
    }

    const lines = [
        "DocSafe Vault — Expiry & Renewal Summary",
        `Generated: ${formatDisplayDate(formatLocalISO(new Date()))}`,
        "=========================================",
        ""
    ];

    documents.forEach((doc, idx) => {
        const exp = getExpiryDetails(doc);
        lines.push(`${idx + 1}. ${doc.file_name} (${doc.category})`);
        lines.push(`   Status: ${doc.status}`);
        lines.push(`   Expiry: ${exp.label} | ${exp.detailText}`);
        if (doc.expiry_note) lines.push(`   Note: ${doc.expiry_note}`);
        lines.push("");
    });

    downloadTextFile("DocSafe_Expiry_Summary.txt", lines.join("\n"));
    showToast("Exported DocSafe_Expiry_Summary.txt", "success");
});

document.getElementById("export-report-btn")?.addEventListener("click", () => {
    if (!verificationReport) {
        showToast("Run a verification check first.", "warning");
        return;
    }

    const lines = [
        "DocSafe Vault — Verification & Action Checklist",
        `Generated: ${formatDisplayDate(formatLocalISO(new Date()))}`,
        `Overall Result: ${verificationReport.overall_status || "Inconclusive"}`,
        `Summary: ${verificationReport.summary || ""}`,
        "================================================",
        "",
        "MISMATCHES TO FIX:"
    ];

    const unmatched = verificationReport.unmatched_information || [];
    if (unmatched.length === 0) {
        lines.push("  - None found.");
    } else {
        unmatched.forEach(item => {
            lines.push(`  [ ] ${item.field || "Field mismatch"}`);
            const rawVals = item.values;
            if (Array.isArray(rawVals)) {
                rawVals.forEach(v => {
                    if (typeof v === "string") lines.push(`      - ${v}`);
                    else lines.push(`      - ${v.filename || "Document"}: ${v.value ?? ""}`);
                });
            } else if (rawVals && typeof rawVals === "object") {
                Object.entries(rawVals).forEach(([fname, val]) => {
                    lines.push(`      - ${fname}: ${val ?? ""}`);
                });
            }
        });
    }

    lines.push("", "EXPIRY & RENEWAL ITEMS:");
    const exps = verificationReport.document_expiry_dates || [];
    if (exps.length === 0) {
        lines.push("  - None returned.");
    } else {
        exps.forEach(entry => {
            const det = getExpiryDetails({
                expiry_date: entry.expiry_date,
                expiry_source: entry.confidence === "uncertain" ? "uncertain" : "ai_detected",
                reminder_days: 30
            });
            lines.push(`  [ ] ${entry.filename} (${entry.document_type || "Document"}) -> ${det.label} | ${entry.note || ""}`);
        });
    }

    downloadTextFile("DocSafe_Action_Checklist.txt", lines.join("\n"));
    showToast("Exported DocSafe_Action_Checklist.txt", "success");
});


// ---------- SETTINGS PAGE (PROFILE, PASSWORD, STORAGE & PREFERENCES) ----------

const DEFAULT_REMINDER_KEY = "docsafe_default_reminder_days";

function applySavedDefaultReminder() {
    const saved = localStorage.getItem(DEFAULT_REMINDER_KEY) || "30";
    const uploadSelect = document.getElementById("manual-reminder-days");
    const settingsSelect = document.getElementById("settings-default-reminder");
    if (uploadSelect) uploadSelect.value = saved;
    if (settingsSelect) settingsSelect.value = saved;
}

async function populateSettingsPage() {
    const badge = document.getElementById("settings-account-mode");
    const nameInput = document.getElementById("settings-full-name");
    const emailInput = document.getElementById("settings-email");
    const saveProfileBtn = document.getElementById("settings-save-profile-btn");
    const updatePwBtn = document.getElementById("settings-update-pw-btn");
    const logoutAllBtn = document.getElementById("settings-logout-all-btn");
    const storageText = document.getElementById("storage-usage-text");
    const storageBar = document.getElementById("storage-usage-bar");

    applySavedDefaultReminder();
    syncPinSettingsUI();
    syncE2EESettingsUI();

    const docCount = documents.length;
    const estPct = Math.min(100, Math.max(docCount > 0 ? 2 : 0, Math.round((docCount / 400) * 100)));
    if (storageText) storageText.textContent = `${docCount} document${docCount === 1 ? "" : "s"} stored`;
    if (storageBar) storageBar.style.width = `${estPct}%`;

    if (isDemoMode) {
        if (badge) {
            badge.textContent = "Demo Mode (Local Session Only)";
            badge.className = "settings-account-badge demo";
        }
        if (nameInput) {
            nameInput.value = "Ansh Verma (Demo)";
            nameInput.disabled = true;
        }
        if (emailInput) emailInput.value = "demo@docsafe-vault.local";
        if (saveProfileBtn) saveProfileBtn.disabled = true;
        if (updatePwBtn) updatePwBtn.disabled = true;
        if (logoutAllBtn) logoutAllBtn.disabled = true;
        return;
    }

    if (badge) {
        badge.textContent = "☁️ Cloud Vault Active (Supabase)";
        badge.className = "settings-account-badge";
    }
    if (nameInput) nameInput.disabled = false;
    if (saveProfileBtn) saveProfileBtn.disabled = false;
    if (updatePwBtn) updatePwBtn.disabled = false;
    if (logoutAllBtn) logoutAllBtn.disabled = false;

    if (!supabaseClient) return;
    const { data: { user } } = await supabaseClient.auth.getUser();
    if (user) {
        if (nameInput) nameInput.value = user.user_metadata?.full_name || "";
        if (emailInput) emailInput.value = user.email || "";
    }
}

function evaluatePasswordStrength(pw) {
    let score = 0;
    if (pw.length >= 6) score += 1;
    if (pw.length >= 10) score += 1;
    if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score += 1;
    if (/\d/.test(pw)) score += 1;
    if (/[^A-Za-z0-9]/.test(pw)) score += 1;

    if (!pw) return { pct: 0, label: "Enter a password to check strength", color: "#cbd5e1" };
    if (score <= 2) return { pct: 33, label: "Weak — add uppercase, numbers & symbols", color: "#dc2626" };
    if (score <= 3) return { pct: 66, label: "Medium — consider making it longer (10+ chars)", color: "#d97706" };
    return { pct: 100, label: "Strong password ✓", color: "#16a34a" };
}

document.getElementById("settings-new-password")?.addEventListener("input", (e) => {
    const res = evaluatePasswordStrength(e.target.value);
    const bar = document.getElementById("pw-strength-bar");
    const lbl = document.getElementById("pw-strength-label");
    if (bar) {
        bar.style.width = `${res.pct}%`;
        bar.style.background = res.color;
    }
    if (lbl) {
        lbl.textContent = res.label;
        lbl.style.color = res.color;
    }
});

document.getElementById("settings-profile-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isDemoMode || !supabaseClient) return;
    const fullName = document.getElementById("settings-full-name").value.trim();
    if (!fullName) {
        showToast("Please enter your full name.", "warning");
        return;
    }
    try {
        const { error } = await supabaseClient.auth.updateUser({ data: { full_name: fullName } });
        if (error) throw error;
        setUserAvatar(fullName);
        showToast("Profile updated in cloud!", "success");
    } catch (err) {
        showToast("Could not update profile: " + err.message, "error");
    }
});

document.getElementById("settings-password-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isDemoMode || !supabaseClient) return;
    const newPw = document.getElementById("settings-new-password").value;
    const confirmPw = document.getElementById("settings-confirm-password").value;

    if (newPw.length < 6) {
        showToast("Password must be at least 6 characters.", "warning");
        return;
    }
    if (newPw !== confirmPw) {
        showToast("Passwords do not match.", "error");
        return;
    }
    try {
        const { error } = await supabaseClient.auth.updateUser({ password: newPw });
        if (error) throw error;
        document.getElementById("settings-new-password").value = "";
        document.getElementById("settings-confirm-password").value = "";
        const res = evaluatePasswordStrength("");
        document.getElementById("pw-strength-bar").style.width = "0%";
        document.getElementById("pw-strength-label").textContent = res.label;
        document.getElementById("pw-strength-label").style.color = "#64748b";
        showToast("Password changed successfully!", "success");
    } catch (err) {
        showToast("Password update failed: " + err.message, "error");
    }
});

document.getElementById("settings-default-reminder")?.addEventListener("change", (e) => {
    const val = e.target.value;
    localStorage.setItem(DEFAULT_REMINDER_KEY, val);
    applySavedDefaultReminder();
    syncPinSettingsUI();
    syncE2EESettingsUI();
    showToast(`Default alert window set to ${val} days before expiry.`, "success");
});

document.getElementById("settings-logout-all-btn")?.addEventListener("click", async () => {
    if (isDemoMode || !supabaseClient) return;
    if (!confirm("Log out of DocSafe Vault on all devices?")) return;
    const { error } = await supabaseClient.auth.signOut({ scope: "global" });
    if (error) showToast("Sign out failed: " + error.message, "error");
    else showToast("Signed out from all devices.", "success");
});

document.getElementById("settings-export-btn")?.addEventListener("click", () => {
    document.getElementById("export-expiry-btn")?.click();
});

document.getElementById("settings-delete-notice-btn")?.addEventListener("click", () => {
    showToast("Delete all files in My Documents first, then contact admin to remove your auth record.", "info");
});

applySavedDefaultReminder();

// ---------- PHASE 2: ASK VAULTIQ HELP CHATBOT ----------

let vaultiqHistory = [];
const vaultiqFab = document.getElementById("vaultiq-fab");
const vaultiqPanel = document.getElementById("vaultiq-panel");
const vaultiqMessages = document.getElementById("vaultiq-messages");
const vaultiqForm = document.getElementById("vaultiq-form");
const vaultiqInput = document.getElementById("vaultiq-input");
const vaultiqSendBtn = document.getElementById("vaultiq-send-btn");

function formatVaultIQText(raw) {
    // Safe HTML-escaped mini-markdown: **bold**, URLs, and newlines
    let safe = escapeHTML(raw || "");
    safe = safe.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(
        /(https?:\/\/[^\s<)]+)/g,
        '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    safe = safe.replace(/\n/g, "<br>");
    return safe;
}

function appendVaultIQMessage(role, text, extraClass = "") {
    if (!vaultiqMessages) return null;
    const bubble = document.createElement("div");
    bubble.className = `viq-msg ${role} ${extraClass}`.trim();
    bubble.innerHTML = role === "bot" ? formatVaultIQText(text) : escapeHTML(text);
    vaultiqMessages.appendChild(bubble);
    vaultiqMessages.scrollTop = vaultiqMessages.scrollHeight;
    return bubble;
}

function resetVaultIQChat() {
    vaultiqHistory = [];
    if (vaultiqMessages) {
        vaultiqMessages.innerHTML = "";
        appendVaultIQMessage(
            "bot",
            "Hi! I'm **VaultIQ**, your DocSafe Vault assistant. Ask me about fixing document mismatches, renewing passports/licences, or checking which saved documents expire soon."
        );
    }
}

function buildSafeVaultContext() {
    if (!documents.length) return "";
    return documents.slice(0, 20).map((doc, idx) => {
        const exp = getExpiryDetails(doc);
        return `${idx + 1}. ${getDocDisplayType(doc)} (${doc.file_name}) | Status: ${doc.status} | Expiry: ${exp.label}`;
    }).join("\n");
}

function toggleVaultIQPanel(forceOpen) {
    if (!vaultiqPanel) return;
    const shouldOpen = typeof forceOpen === "boolean"
        ? forceOpen
        : vaultiqPanel.style.display === "none";
    vaultiqPanel.style.display = shouldOpen ? "flex" : "none";
    if (shouldOpen && vaultiqMessages && !vaultiqMessages.children.length) {
        resetVaultIQChat();
    }
    if (shouldOpen) {
        setTimeout(() => vaultiqInput?.focus(), 60);
    }
}

vaultiqFab?.addEventListener("click", () => toggleVaultIQPanel());
document.getElementById("vaultiq-close-btn")?.addEventListener("click", () => toggleVaultIQPanel(false));
document.getElementById("vaultiq-clear-btn")?.addEventListener("click", resetVaultIQChat);

async function sendVaultIQMessage(questionText) {
    const message = String(questionText || "").trim();
    if (!message || !vaultiqSendBtn) return;

    appendVaultIQMessage("user", message);
    vaultiqHistory.push({ role: "user", text: message });
    if (vaultiqInput) vaultiqInput.value = "";

    vaultiqSendBtn.disabled = true;
    const thinkingEl = appendVaultIQMessage("bot", "Thinking...");

    try {
        const response = await fetch(`${API_URL}/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message,
                history: vaultiqHistory.slice(-8),
                context: buildSafeVaultContext()
            })
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || "Could not get a reply from VaultIQ.");
        }

        const replyText = data.reply || "Sorry, I couldn't generate a reply right now.";
        if (thinkingEl) thinkingEl.innerHTML = formatVaultIQText(replyText);
        vaultiqHistory.push({ role: "bot", text: replyText });
    } catch (err) {
        if (thinkingEl) {
            thinkingEl.className = "viq-msg error";
            thinkingEl.textContent = err.message || "VaultIQ is temporarily unavailable.";
        }
    } finally {
        vaultiqSendBtn.disabled = false;
        if (vaultiqMessages) vaultiqMessages.scrollTop = vaultiqMessages.scrollHeight;
    }
}

vaultiqForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    sendVaultIQMessage(vaultiqInput?.value);
});

document.getElementById("vaultiq-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-prompt]");
    if (!chip) return;
    sendVaultIQMessage(chip.dataset.prompt);
});

// ---------- PHASE 4: AVATAR POPOVER, VAULT PIN, PRIVACY BLUR, AES-256 & PWA ----------

const PIN_HASH_KEY = "docsafe_vault_pin_hash";
const AUTOLOCK_KEY = "docsafe_autolock_minutes";
const BLUR_KEY = "docsafe_privacy_blur";
const E2EE_ENABLED_KEY = "docsafe_e2ee_enabled";
const E2EE_PASS_KEY = "docsafe_e2ee_pass_session";

// ---- Avatar Popover & Quick Family Profile Switcher ----
const avatarBtn = document.getElementById("user-avatar");
const avatarPopover = document.getElementById("avatar-popover");

function closeAvatarPopover() {
    if (avatarPopover) avatarPopover.style.display = "none";
    if (avatarBtn) avatarBtn.setAttribute("aria-expanded", "false");
}

function syncQuickOwnerUI(selectedOwner) {
    const val = selectedOwner || "all";
    document.querySelectorAll(".popover-profile-btn").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.quickOwner === val);
    });
    if (avatarBtn) {
        avatarBtn.classList.toggle("has-family-filter", val !== "all");
    }
    const lockBtn = document.getElementById("popover-lock-btn");
    if (lockBtn) {
        lockBtn.style.display = localStorage.getItem(PIN_HASH_KEY) ? "block" : "none";
    }
    const signoutBtn = document.getElementById("popover-signout-btn");
    if (signoutBtn) {
        signoutBtn.textContent = isDemoMode ? "🚪 Exit Demo Mode" : "🚪 Sign Out";
    }
}

avatarBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!avatarPopover) return;
    const isOpen = avatarPopover.style.display !== "none";
    if (isOpen) {
        closeAvatarPopover();
    } else {
        syncQuickOwnerUI(document.getElementById("filter-owner")?.value || "all");
        avatarPopover.style.display = "block";
        avatarBtn.setAttribute("aria-expanded", "true");
    }
});

document.addEventListener("click", (e) => {
    if (!e.target.closest(".avatar-menu-wrap")) {
        closeAvatarPopover();
    }
});

document.getElementById("popover-profile-list")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-quick-owner]");
    if (!btn) return;
    const owner = btn.dataset.quickOwner;
    const filterSel = document.getElementById("filter-owner");
    if (filterSel) filterSel.value = owner;
    syncQuickOwnerUI(owner);
    closeAvatarPopover();
    renderDocuments();
    if (currentPageId !== "documents") {
        showPage("documents");
    }
    showToast(
        owner === "all"
            ? "Showing documents for all family members."
            : `Switched view to ${owner}'s documents.`,
        "success"
    );
});

document.getElementById("filter-owner")?.addEventListener("change", (e) => {
    syncQuickOwnerUI(e.target.value);
});

document.getElementById("popover-settings-btn")?.addEventListener("click", () => {
    closeAvatarPopover();
    showPage("settings");
});

document.getElementById("popover-lock-btn")?.addEventListener("click", () => {
    closeAvatarPopover();
    lockVaultNow();
});

document.getElementById("popover-signout-btn")?.addEventListener("click", async () => {
    closeAvatarPopover();
    if (isDemoMode) {
        exitDemoMode();
        return;
    }
    if (!supabaseClient) return;
    const { error } = await supabaseClient.auth.signOut();
    if (error) showToast("Logout failed: " + error.message, "error");
});

// ---- Privacy Blur Mode ----
function applyPrivacyBlur(enabled) {
    document.body.classList.toggle("privacy-blur-on", Boolean(enabled));
    const chk = document.getElementById("settings-blur-toggle");
    if (chk) chk.checked = Boolean(enabled);
    const lbl = document.getElementById("popover-blur-state");
    if (lbl) lbl.textContent = enabled ? "On" : "Off";
}

document.getElementById("settings-blur-toggle")?.addEventListener("change", (e) => {
    const on = Boolean(e.target.checked);
    localStorage.setItem(BLUR_KEY, on ? "1" : "0");
    applyPrivacyBlur(on);
    showToast(on ? "Privacy blur enabled on thumbnails." : "Privacy blur turned off.", "info");
});

document.getElementById("popover-blur-toggle")?.addEventListener("click", () => {
    const next = localStorage.getItem(BLUR_KEY) !== "1";
    localStorage.setItem(BLUR_KEY, next ? "1" : "0");
    applyPrivacyBlur(next);
    showToast(next ? "Sensitive previews blurred." : "Sensitive previews revealed.", "info");
});

applyPrivacyBlur(localStorage.getItem(BLUR_KEY) === "1");

// ---- Vault PIN Lock (SHA-256) & Inactivity Auto-Lock ----
let autoLockTimer = null;

async function hashPin(pin) {
    const bytes = new TextEncoder().encode(`docsafe-pin-v1:${pin}`);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function syncPinSettingsUI() {
    const hasPin = Boolean(localStorage.getItem(PIN_HASH_KEY));
    const badge = document.getElementById("pin-status-badge");
    const lockNowBtn = document.getElementById("settings-lock-now-btn");
    const removeBtn = document.getElementById("settings-remove-pin-btn");
    const autoSel = document.getElementById("settings-autolock-select");

    if (badge) {
        badge.textContent = hasPin ? "🔒 PIN Lock: Active" : "PIN Lock: Off";
        badge.className = hasPin ? "settings-account-badge" : "settings-account-badge demo";
    }
    if (lockNowBtn) lockNowBtn.style.display = hasPin ? "inline-block" : "none";
    if (removeBtn) removeBtn.style.display = hasPin ? "inline-block" : "none";
    if (autoSel) autoSel.value = localStorage.getItem(AUTOLOCK_KEY) || "10";
}

function lockVaultNow() {
    if (!localStorage.getItem(PIN_HASH_KEY)) return;
    if (authScreen.style.display !== "none") return;
    sessionStorage.removeItem("docsafe_pin_unlocked");
    const screen = document.getElementById("vault-lock-screen");
    const input = document.getElementById("vault-unlock-input");
    const err = document.getElementById("vault-unlock-error");
    if (err) err.textContent = "";
    if (input) input.value = "";
    if (screen) screen.style.display = "flex";
    setTimeout(() => input?.focus(), 60);
}

function resetAutoLockTimer() {
    if (autoLockTimer) clearTimeout(autoLockTimer);
    if (!localStorage.getItem(PIN_HASH_KEY)) return;
    const mins = Number(localStorage.getItem(AUTOLOCK_KEY) ?? 10);
    if (!mins || mins <= 0) return;
    autoLockTimer = setTimeout(lockVaultNow, mins * 60 * 1000);
}

["click", "keydown", "mousemove", "touchstart"].forEach(evt => {
    document.addEventListener(evt, resetAutoLockTimer, { passive: true });
});

document.getElementById("settings-pin-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pin = (document.getElementById("settings-pin-input")?.value || "").trim();
    const autoMins = document.getElementById("settings-autolock-select")?.value || "10";
    localStorage.setItem(AUTOLOCK_KEY, autoMins);

    if (pin) {
        if (!/^\d{4,6}$/.test(pin)) {
            showToast("PIN must be 4 to 6 digits.", "warning");
            return;
        }
        const hashed = await hashPin(pin);
        localStorage.setItem(PIN_HASH_KEY, hashed);
        document.getElementById("settings-pin-input").value = "";
        showToast("Vault PIN Lock enabled!", "success");
    } else {
        showToast("Auto-lock timer updated.", "success");
    }
    syncPinSettingsUI();
    resetAutoLockTimer();
});

document.getElementById("settings-lock-now-btn")?.addEventListener("click", lockVaultNow);

document.getElementById("settings-remove-pin-btn")?.addEventListener("click", () => {
    localStorage.removeItem(PIN_HASH_KEY);
    if (autoLockTimer) clearTimeout(autoLockTimer);
    syncPinSettingsUI();
    showToast("Vault PIN Lock removed.", "info");
});

document.getElementById("vault-unlock-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("vault-unlock-input");
    const err = document.getElementById("vault-unlock-error");
    const enteredHash = await hashPin((input?.value || "").trim());
    if (enteredHash === localStorage.getItem(PIN_HASH_KEY)) {
        sessionStorage.setItem("docsafe_pin_unlocked", "1");
        document.getElementById("vault-lock-screen").style.display = "none";
        resetAutoLockTimer();
        showToast("Vault unlocked!", "success");
    } else {
        if (err) err.textContent = "Incorrect PIN. Please try again.";
        if (input) input.value = "";
    }
});

document.getElementById("vault-forgot-pin-btn")?.addEventListener("click", async () => {
    localStorage.removeItem(PIN_HASH_KEY);
    document.getElementById("vault-lock-screen").style.display = "none";
    syncPinSettingsUI();
    if (isDemoMode) {
        exitDemoMode();
    } else if (supabaseClient) {
        await supabaseClient.auth.signOut();
    }
    showToast("PIN cleared. Please sign in again.", "info");
});

document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeAvatarPopover();
    toggleVaultIQPanel(false);
    closeAllModals(false);
});

syncPinSettingsUI();
resetAutoLockTimer();

// ---- Client-Side End-to-End Encryption (AES-256-GCM) ----
const ENC_MAGIC = new Uint8Array([68, 83, 86, 49]); // "DSV1"

function getEncryptionPassphrase() {
    return sessionStorage.getItem(E2EE_PASS_KEY) || "";
}

function isEncryptedBuffer(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 32) return false;
    const head = new Uint8Array(arrayBuffer, 0, 4);
    return head.every((v, i) => v === ENC_MAGIC[i]);
}

async function deriveAESKey(passphrase, saltBytes) {
    const baseKey = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(passphrase),
        "PBKDF2",
        false,
        ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
        { name: "PBKDF2", salt: saltBytes, iterations: 310000, hash: "SHA-256" },
        baseKey,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
    );
}

async function encryptBytesAES256(plainBuffer, passphrase) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAESKey(passphrase, salt);
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainBuffer);
    const cipher = new Uint8Array(cipherBuf);
    const out = new Uint8Array(4 + 16 + 12 + cipher.length);
    out.set(ENC_MAGIC, 0);
    out.set(salt, 4);
    out.set(iv, 20);
    out.set(cipher, 32);
    return out;
}

async function decryptBytesAES256(encBuffer, passphrase) {
    const bytes = new Uint8Array(encBuffer);
    const salt = bytes.slice(4, 20);
    const iv = bytes.slice(20, 32);
    const cipher = bytes.slice(32);
    const key = await deriveAESKey(passphrase, salt);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return new Uint8Array(plainBuf);
}

function syncE2EESettingsUI() {
    const chk = document.getElementById("settings-e2ee-toggle");
    const passInput = document.getElementById("settings-e2ee-pass");
    if (chk) chk.checked = localStorage.getItem(E2EE_ENABLED_KEY) === "1";
    if (passInput) passInput.value = getEncryptionPassphrase();
}

document.getElementById("settings-save-e2ee-btn")?.addEventListener("click", () => {
    const enabled = Boolean(document.getElementById("settings-e2ee-toggle")?.checked);
    const pass = (document.getElementById("settings-e2ee-pass")?.value || "").trim();
    if (enabled && pass.length < 6) {
        showToast("Please enter an Encryption Passphrase (min. 6 characters).", "warning");
        return;
    }
    localStorage.setItem(E2EE_ENABLED_KEY, enabled ? "1" : "0");
    if (pass) sessionStorage.setItem(E2EE_PASS_KEY, pass);
    else sessionStorage.removeItem(E2EE_PASS_KEY);
    showToast(
        enabled
            ? "AES-256-GCM encryption enabled for new cloud uploads!"
            : "Client-side encryption turned off for new uploads.",
        "success"
    );
});

syncE2EESettingsUI();

// ---- PWA Service Worker Registration & Install Button ----
let deferredInstallPrompt = null;
const pwaInstallBtn = document.getElementById("pwa-install-btn");
const pwaInstallHint = document.getElementById("pwa-install-hint");

window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (pwaInstallBtn) pwaInstallBtn.style.display = "block";
    if (pwaInstallHint) pwaInstallHint.textContent = "Ready to install! Click above to add DocSafe Vault to your home screen / desktop.";
});

pwaInstallBtn?.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if (choice.outcome === "accepted") {
        pwaInstallBtn.style.display = "none";
        showToast("DocSafe Vault installed as an app!", "success");
    }
});

if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
}

// ---------- LOGOUT ----------

const logoutButton = document.createElement("button");
logoutButton.id = "logout-btn";
logoutButton.textContent = "Logout";

const sidebar = document.querySelector(".sidebar");
if (sidebar) sidebar.appendChild(logoutButton);

logoutButton.addEventListener("click", async () => {
    if (!supabaseClient) return;
    const { error } = await supabaseClient.auth.signOut();
    if (error) showToast("Logout failed: " + error.message, "error");
});


// ---------- AUTH SESSION ----------

if (supabaseClient) {
    supabaseClient.auth.onAuthStateChange((event, session) => {
        if (isDemoMode) return;

        if (session) {
            authScreen.style.display = "none";
            logoutButton.style.display = "block";
            if (event === "SIGNED_IN") {
                const rawHash = (window.location.hash || "").replace(/^#/, "").trim().toLowerCase();
                const target = VALID_PAGES.has(rawHash) ? rawHash : "dashboard";
                showPage(target, { replace: true });
                setTimeout(() => loadDocuments(), 0);
            }
        } else {
            documents = [];
            renderAll();
            showLoginScreen();
        }
    });
}


// ---------- INITIAL SCREEN ----------

(async () => {
    if (!supabaseClient) {
        showLoginScreen();
        return;
    }

    const { data: { session }, error } = await supabaseClient.auth.getSession();
    if (error) console.error("Session error:", error.message);

    if (session && !isDemoMode) {
        authScreen.style.display = "none";
        logoutButton.style.display = "block";
        const initialPage = getPageFromHash();
        showPage(initialPage, { replace: true });
        if (localStorage.getItem(PIN_HASH_KEY) && sessionStorage.getItem("docsafe_pin_unlocked") !== "1") {
            lockVaultNow();
        }
        await loadDocuments();
    } else if (!isDemoMode) {
        showLoginScreen();
    }
})();
