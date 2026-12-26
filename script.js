// ==========================================
// DOCSAFE VAULT - MAIN JAVASCRIPT
// Includes: Supabase Vault, AI Verification,
//           Expiry Date Tracking & Reminders,
//           Manual OCR Confirmation & Demo Mode
// ==========================================

// ---------- SUPABASE & API CONFIGURATION ----------

const SUPABASE_URL = "https://ysmotghhvpeindweeknp.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_8NLdMXV2BdO3Hp_TA_dFYw_qbRc065n";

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
let selectedUploadFiles = [];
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

    if (!verificationReport) return;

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
        align-items: center;
        justify-content: center;
        padding: 20px;
        font-family: 'Inter', Arial, sans-serif;
    }

    .auth-card {
        background: white;
        padding: 34px;
        border-radius: 16px;
        width: 100%;
        max-width: 430px;
        box-shadow: 0 18px 45px rgba(0,0,0,.22);
    }

    .auth-card h1 {
        margin: 0 0 8px;
        color: #10213d;
        font-size: 24px;
    }

    .auth-card p {
        color: #64748b;
        margin-bottom: 20px;
        font-size: 13px;
        line-height: 1.5;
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
        padding: 12px;
        margin: 6px 0 14px;
        border: 1px solid #d5dfec;
        border-radius: 8px;
        font-size: 14px;
    }

    .auth-card button {
        width: 100%;
        padding: 12px;
        border: 0;
        border-radius: 8px;
        background: #16a58b;
        color: white;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        margin-top: 6px;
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
            Sign in to organize, verify, and track expiry dates across your documents.
        </p>

        <form id="auth-form">
            <div id="name-field" style="display:none">
                <label for="auth-name">Full Name</label>
                <input id="auth-name" type="text" placeholder="Enter your name">
            </div>

            <label for="auth-email">Email Address</label>
            <input id="auth-email" type="email" placeholder="Enter your email" required>

            <label for="auth-password">Password</label>
            <input
                id="auth-password"
                type="password"
                placeholder="Enter password (min. 6 characters)"
                minlength="6"
                required
            >

            <button id="auth-submit" type="submit">Login</button>
        </form>

        <button id="auth-toggle" type="button">
            Don't have an account? Sign up
        </button>

        <div class="auth-divider">or preview instantly</div>

        <button id="demo-login-btn" type="button">
            🚀 Try Demo Mode (Sample Data)
        </button>
        <p class="auth-demo-note">
            Loads Ansh's Student Exchange Visa sample offline — no API keys required.
        </p>

        <div id="auth-message"></div>
    </div>
`;

document.body.appendChild(authScreen);

let isSignup = false;

document.getElementById("auth-toggle").addEventListener("click", () => {
    isSignup = !isSignup;
    document.getElementById("name-field").style.display = isSignup ? "block" : "none";
    document.getElementById("auth-subtitle").textContent = isSignup
        ? "Create your secure DocSafe Vault account."
        : "Sign in to organize, verify, and track expiry dates across your documents.";
    document.getElementById("auth-submit").textContent = isSignup ? "Create Account" : "Login";
    document.getElementById("auth-toggle").textContent = isSignup
        ? "Already have an account? Login"
        : "Don't have an account? Sign up";
    document.getElementById("auth-message").textContent = "";
});

document.getElementById("auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();

    if (!supabaseClient) {
        document.getElementById("auth-message").textContent =
            "Supabase is not configured. Use Demo Mode or check script.js.";
        return;
    }

    const email = document.getElementById("auth-email").value.trim();
    const password = document.getElementById("auth-password").value;
    const fullName = document.getElementById("auth-name").value.trim();
    const submitButton = document.getElementById("auth-submit");
    const message = document.getElementById("auth-message");

    if (isSignup && !fullName) {
        message.textContent = "Please enter your full name.";
        return;
    }

    submitButton.disabled = true;
    message.style.color = "#475569";
    message.textContent = "Please wait...";

    try {
        if (isSignup) {
            const { data, error } = await supabaseClient.auth.signUp({
                email,
                password,
                options: { data: { full_name: fullName } }
            });
            if (error) throw error;
            message.style.color = "#15803d";
            message.textContent = data.session
                ? "Account created successfully!"
                : "Account created. Check your email for confirmation if required.";
        } else {
            const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
            if (error) throw error;
            message.style.color = "#15803d";
            message.textContent = "Login successful!";
        }
    } catch (error) {
        message.style.color = "#b91c1c";
        message.textContent = error.message;
    } finally {
        submitButton.disabled = false;
    }
});


// ---------- NAVIGATION ----------

const VALID_PAGES = new Set(["dashboard", "documents", "verification", "upload", "reminders"]);
let currentPageId = "dashboard";
let isRestoringHistory = false;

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
        reminders: ["Expiry Reminders", "Proactive 30 / 60 / 90 day renewal tracking & manual review"]
    };

    const pageTitle = document.getElementById("page-title");
    const pageSubtitle = document.getElementById("page-subtitle");
    const meta = titles[pageId] || ["DocSafe Vault", "Secure Document Management"];

    if (pageTitle) pageTitle.textContent = meta[0];
    if (pageSubtitle) pageSubtitle.textContent = meta[1];

    updateVerificationFlowUI();

    const prevPage = currentPageId;
    const prevSource = history.state?.source;
    const prevHistoryId = history.state?.historyId;
    currentPageId = pageId;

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

function setUserAvatar(nameOrEmail) {
    const avatar = document.getElementById("user-avatar");
    if (!avatar) return;
    const label = String(nameOrEmail || "A").trim();
    avatar.textContent = (label[0] || "A").toUpperCase();
    avatar.title = label;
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
            category: "Travel / Visa",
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
            category: "Educational",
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
            category: "Insurance",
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
            category: "Transport / Licence",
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
            category: "Travel / Visa",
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
            category: "Identity Proof",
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
            category: "Insurance",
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
                "<strong>🟢 DV AI Engine Online:</strong> Uploading real files runs <strong>live DV AI mismatch & expiry checks</strong> (kept in browser memory only — nothing is uploaded to cloud storage).",
                "ok"
            );
            showToast("DV AI Engine connected for live document checks!", "success");
        }
    });
}

function exitDemoMode() {
    isDemoMode = false;
    documents = [];
    verificationReport = null;
    document.getElementById("demo-badge-btn").style.display = "none";
    authScreen.style.display = "flex";
    renderAll();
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

function getDocDisplayType(doc) {
    if (doc?.document_type && doc.document_type !== "Auto-Detect" && doc.document_type !== "Document") {
        return doc.document_type;
    }
    if (doc?.category && doc.category !== "Auto-Detect") {
        return doc.category;
    }
    return "Document";
}

function getFilteredDocuments() {
    const search = (document.getElementById("doc-search")?.value || "").trim().toLowerCase();
    const category = document.getElementById("filter-category")?.value || "all";
    const expiryFilter = document.getElementById("filter-expiry")?.value || "all";

    return documents.filter(doc => {
        const displayType = getDocDisplayType(doc);
        if (search) {
            const hay = `${doc.file_name || ""} ${displayType}`.toLowerCase();
            if (!hay.includes(search)) return false;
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

            return `
                <div class="document-row">
                    <div class="document-info">
                        <div class="document-icon">📄</div>
                        <div>
                            <div class="doc-title-row">
                                <span class="report-doc-type-label">${escapeHTML(displayType)}</span>
                                <strong>${escapeHTML(doc.file_name)}</strong>
                            </div>
                            <p>${escapeHTML(doc.category !== displayType && doc.category !== "Auto-Detect" ? doc.category : "")}${dateMeta ? (doc.category !== displayType && doc.category !== "Auto-Detect" ? escapeHTML(dateMeta) : escapeHTML(dateMeta.replace(/^ · /, ""))) : ""}</p>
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
                return `
                    <div class="reminder-item">
                        <div class="reminder-main">
                            <div class="doc-title-row">
                                <span class="report-doc-type-label">${escapeHTML(displayType)}</span>
                                <h4>${escapeHTML(doc.file_name)}</h4>
                            </div>
                            <p class="reminder-meta">
                                ${escapeHTML(exp.detailText)}
                            </p>
                            ${showNote ? `<span class="reminder-note">Note: ${escapeHTML(doc.expiry_note)}</span>` : ""}
                        </div>

                        <div class="reminder-controls">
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
["doc-search", "filter-category", "filter-expiry"].forEach(id => {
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
    setUserAvatar(displayName);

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
        reminder_days: row.reminder_days ?? 30
    }));

    // Detect if the Supabase table hasn't been upgraded with expiry columns yet
    if (documents.length > 0 && !Object.prototype.hasOwnProperty.call(data[0], "expiry_date")) {
        hasExpiryColumns = false;
        showSystemBanner(
            "<strong>Database upgrade needed for cloud Expiry Tracking:</strong> Run <code>database_setup.sql</code> inside your Supabase SQL Editor to add the <code>expiry_date</code>, <code>expiry_source</code>, <code>expiry_note</code>, and <code>reminder_days</code> columns."
        );
    } else {
        hasExpiryColumns = true;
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
            desc.textContent = "Choose 2 or more PDFs or images (max 5 MB each) for consistency checking and expiry detection.";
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
            if (file.size > 5 * 1024 * 1024) {
                showToast(file.name + " exceeds the 5 MB limit.", "error");
                return;
            }
        }

        if (manualExpiry && selectedFiles.length > 1) {
            showToast("Manual expiry date is only applied when uploading 1 document. AI will scan each file separately.", "info");
        }

        if (isDemoMode) {
            const liveReady = await checkBackendStatus();
            if (!liveReady) {
                simulateDemoUpload(selectedFiles, category, manualExpiry, reminderDays);
                return;
            }

            // Live DV AI Check in Demo Mode (local memory only — no cloud upload!)
            uploadButton.disabled = true;
            uploadButton.textContent = "Analyzing with DV AI...";
            progressDisplay.textContent =
                uploadMode === "verify"
                    ? "Running DV AI consistency & expiry check..."
                    : "Scanning expiry date with DV AI...";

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
                        document_type: detectedType,
                        category: category === "Auto-Detect" ? detectedType : category,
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
                result.summary = "DV AI expiry scan completed (stored locally in this browser session only).";
            }

                saveReportToHistory(result, uploadMode === "expiry" ? "Recent Upload Scan" : "Recent Upload Check");
                displayVerificationReport(result);
                renderAll();
                progressDisplay.textContent = "DV AI analysis completed!";
                showToast("DV AI check completed! (Not saved to cloud)", "success");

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

                const { error: storageError } = await supabaseClient.storage
                    .from(BUCKET_NAME)
                    .upload(filePath, file, {
                        contentType: file.type,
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

            // STEP 2: Send documents to DV AI backend
            const endpoint = uploadMode === "verify" ? "/verify" : "/extract-expiry";
            progressDisplay.textContent =
                uploadMode === "verify"
                    ? "Documents uploaded. Running DV AI consistency & expiry scan..."
                    : "Document uploaded. Scanning expiry date with DV AI...";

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
                setTimeout(() => loadDocuments(), 0);
            }
        } else {
            authScreen.style.display = "flex";
            logoutButton.style.display = "none";
            documents = [];
            renderAll();
        }
    });
}


// ---------- INITIAL SCREEN ----------

const initialPage = getPageFromHash();
showPage(initialPage, { replace: true });

(async () => {
    if (!supabaseClient) {
        authScreen.style.display = "flex";
        logoutButton.style.display = "none";
        return;
    }

    const { data: { session }, error } = await supabaseClient.auth.getSession();
    if (error) console.error("Session error:", error.message);

    if (session && !isDemoMode) {
        authScreen.style.display = "none";
        logoutButton.style.display = "block";
        await loadDocuments();
    } else if (!isDemoMode) {
        authScreen.style.display = "flex";
        logoutButton.style.display = "none";
    }
})();
