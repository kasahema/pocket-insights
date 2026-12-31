import {
  clearAllData,
  computeAggregations,
  exportAllData,
  getAllActionItems,
  getAllTransactions,
  getSetting,
  importAllData,
  markActionDone,
  saveActionItem,
  saveTransaction,
  setSetting,
} from "./db.js";
import { parseActionItem, parseBankAlert } from "./parser.js";
import {
  embedText,
  getEmbeddingMode,
  loadMiniLM,
  predictCategoryWithEmbedding,
  semanticSearch,
} from "./embeddings.js";
import {
  consumeGmailRedirectHash,
  fetchRecentGmailMessages,
  getCachedGmailToken,
  startGmailRedirectAuth,
} from "./gmail.js";

const state = {
  transactions: [],
  actionItems: [],
  breakdown: "account",
  activeTab: "spending",
};

const TAB_TITLES = {
  spending: "Spending",
  actions: "Action Items",
  ingest: "Add & Sync",
  settings: "Settings",
};

// MARK: - Boot

async function init() {
  registerServiceWorker();
  wireNavigation();
  wireEvents();

  // Populate Apple Shortcuts URL preview
  const baseUrl = `${window.location.origin}${window.location.pathname}`;
  document.getElementById("shortcut-url-preview").textContent = `${baseUrl}?sms=`;

  // Load saved Gmail Client ID
  const savedClientId = await getSetting("gmail_client_id", "");
  document.getElementById("gmail-client-id").value = savedClientId;

  // Handle Apple Shortcuts URL ingest: ?sms=<encoded bank SMS>
  await handleShortcutQueryParam();

  // Handle Google OAuth same-tab redirect return (#access_token=...)
  const oauthResult = consumeGmailRedirectHash();
  await refreshUI();

  if (oauthResult.error) {
    showToast(`Gmail sign-in error: ${oauthResult.error}`);
  } else if (oauthResult.token) {
    await syncGmailWithToken(oauthResult.token);
  }

  // Auto-load MiniLM from local browser cache if previously enabled
  if (await getSetting("minilm_enabled", false)) {
    activateMiniLM(true);
  }
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

async function handleShortcutQueryParam() {
  const params = new URLSearchParams(window.location.search);
  const sms = params.get("sms");
  if (!sms) return;

  const logged = await ingestSMS(sms, "sms_shortcut");
  if (logged) {
    showToast(`Logged ₹${logged.amount.toFixed(2)} at ${logged.merchant}`);
  } else {
    showToast("Shortcut text received — no transaction found");
  }

  // Clean URL so refreshing doesn't re-ingest
  const cleanUrl = `${window.location.origin}${window.location.pathname}`;
  window.history.replaceState({}, document.title, cleanUrl);
}

// MARK: - Ingestion Pipelines

async function ingestSMS(rawText, source = "sms_manual", timestampMs = Date.now()) {
  const parsed = parseBankAlert(rawText, source, timestampMs);
  if (!parsed) return null;

  const embedSource = `${parsed.merchant} ${parsed.category} ${parsed.rawText}`;
  parsed.category = await predictCategoryWithEmbedding(embedSource, parsed.category);
  parsed.embedding = await embedText(`${parsed.merchant} ${parsed.category} ${parsed.account} ${parsed.rawText}`);

  await saveTransaction(parsed);
  return parsed;
}

async function ingestEmail(email) {
  let txAdded = false;
  let actionAdded = false;

  // 1. Bank/UPI alert email -> spending DB
  const tx = await ingestSMS(`${email.subject}\n${email.body}`, "gmail_alert", email.receivedAt || Date.now());
  if (tx) txAdded = true;

  // 2. Parser-only action item check -> only saved when clearly needed
  const item = parseActionItem(email);
  if (item) {
    actionAdded = await saveActionItem(item);
  }
  return { txAdded, actionAdded };
}

async function syncGmailNow() {
  const clientId = (await getSetting("gmail_client_id", "")).trim();
  if (!clientId) {
    showToast("Add your Google OAuth Client ID in Settings first");
    switchTab("settings");
    return;
  }

  const cached = getCachedGmailToken();
  if (cached) {
    await syncGmailWithToken(cached);
    return;
  }

  // Same-tab OAuth redirect (reliable on iPhone Safari, Chrome iOS, and Home Screen PWA)
  startGmailRedirectAuth(clientId);
}

async function syncGmailWithToken(token) {
  const syncBtn = document.getElementById("btn-quick-sync");
  syncBtn.classList.add("spinning");
  try {
    const emails = await fetchRecentGmailMessages(token, 25);

    let txCount = 0;
    let actCount = 0;
    for (const email of emails) {
      const res = await ingestEmail(email);
      if (res.txAdded) txCount++;
      if (res.actionAdded) actCount++;
    }
    await refreshUI();
    showToast(`Synced ${emails.length} emails: ${txCount} txns, ${actCount} actions`);
  } catch (err) {
    showToast(err.message || "Gmail sync failed");
  } finally {
    syncBtn.classList.remove("spinning");
  }
}

// MARK: - Rendering

async function refreshUI() {
  state.transactions = await getAllTransactions();
  state.actionItems = await getAllActionItems();

  const agg = computeAggregations(state.transactions);

  document.getElementById("kpi-today").textContent = formatINR(agg.todayTotal);
  document.getElementById("kpi-month").textContent = formatINR(agg.monthTotal);
  document.getElementById("tx-count").textContent = `${state.transactions.length} items`;

  renderBreakdown(agg);
  renderTransactions(state.transactions);
  renderActionItems(state.actionItems);
}

function renderBreakdown(agg) {
  const container = document.getElementById("breakdown-list");
  const rows = agg[state.breakdown] || [];

  if (!rows.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>No spending logged yet</strong>
        Go to the <b>Add</b> tab to paste a bank/UPI SMS or load sample data.
      </div>`;
    return;
  }

  const maxVal = Math.max(...rows.map((r) => r.total), 1);
  container.innerHTML = rows
    .map((r) => {
      const pct = Math.max(4, Math.round((r.total / maxVal) * 100));
      const sub = r.count ? `${r.count} transaction${r.count === 1 ? "" : "s"}` : "";
      return `
        <div class="row-item">
          <div class="row-main">
            <div class="row-title">${escapeHtml(r.label)}</div>
            ${sub ? `<div class="row-sub">${escapeHtml(sub)}</div>` : ""}
            <div class="bar-wrap"><div class="bar-fill" style="width:${pct}%"></div></div>
          </div>
          <div class="row-amount">${formatINR(r.total)}</div>
        </div>`;
    })
    .join("");
}

function renderTransactions(transactions, targetId = "transactions-list") {
  const container = document.getElementById(targetId);
  if (!transactions.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>No activity yet</strong>
        Transactions from SMS Shortcuts or Gmail bank alerts appear here.
      </div>`;
    return;
  }

  container.innerHTML = transactions
    .slice(0, 50)
    .map((tx) => {
      const isCredit = tx.direction === "credit";
      const sign = isCredit ? "+" : "-";
      return `
        <div class="row-item">
          <div class="row-main">
            <div class="row-title">${escapeHtml(tx.merchant)}</div>
            <div class="row-sub">${escapeHtml(tx.category)} · ${escapeHtml(tx.account)} · ${escapeHtml(tx.dayKey)}</div>
          </div>
          <div class="row-amount ${isCredit ? "credit" : ""}">${sign}${formatINR(tx.amount)}</div>
        </div>`;
    })
    .join("");
}

function renderActionItems(items) {
  const openItems = items.filter((i) => !i.isDone);
  const badge = document.getElementById("actions-badge");
  const countEl = document.getElementById("action-count");
  const container = document.getElementById("actions-list");

  countEl.textContent = `${openItems.length} open`;
  if (openItems.length > 0) {
    badge.textContent = String(openItems.length);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  if (!openItems.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>All clear</strong>
        Nothing needs your attention right now. Promos, newsletters, and OTPs are automatically hidden.
      </div>`;
    return;
  }

  container.innerHTML = openItems
    .map((item) => {
      const prioClass = `priority-${item.priority || "medium"}`;
      const dueHtml = item.dueDate ? ` · <span class="due-tag">Due ${escapeHtml(item.dueDate)}</span>` : "";
      const shortLine = item.whatToDo || item.summary || "";
      return `
        <div class="action-row" data-open-id="${escapeHtml(item.id)}">
          <button class="check-btn" data-done-id="${escapeHtml(item.id)}" aria-label="Mark done"></button>
          <div class="row-main">
            <div class="action-top">
              <div class="row-title">${escapeHtml(item.title)}</div>
              <span class="priority-pill ${prioClass}">${escapeHtml(item.priority || "medium")}</span>
            </div>
            <p class="action-summary">${escapeHtml(shortLine)}</p>
            <div class="action-meta">${escapeHtml(item.sender)}${dueHtml}</div>
          </div>
        </div>`;
    })
    .join("");

  container.querySelectorAll("[data-done-id]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await markActionDone(btn.dataset.doneId);
      showToast("Marked done");
      await refreshUI();
    });
  });

  container.querySelectorAll("[data-open-id]").forEach((row) => {
    row.addEventListener("click", () => {
      const found = openItems.find((x) => x.id === row.dataset.openId);
      if (found) openActionSheet(found);
    });
  });
}

let activeSheetItemId = null;

function openActionSheet(item) {
  activeSheetItemId = item.id;
  const backdrop = document.getElementById("action-sheet-backdrop");
  const prioEl = document.getElementById("sheet-priority");
  const dueEl = document.getElementById("sheet-due");

  const prio = item.priority || "medium";
  prioEl.textContent = prio.toUpperCase();
  prioEl.className = `priority-pill priority-${prio}`;

  if (item.dueDate) {
    dueEl.textContent = `Due ${item.dueDate}`;
    dueEl.classList.remove("hidden");
  } else {
    dueEl.classList.add("hidden");
  }

  document.getElementById("sheet-title").textContent = item.title || "Action Required";
  document.getElementById("sheet-what-to-do").textContent =
    item.whatToDo || (item.dueDate ? `Take action by ${item.dueDate}` : "Review and take action");
  document.getElementById("sheet-sender").textContent = item.sender || "Unknown";
  document.getElementById("sheet-date").textContent = item.createdAt
    ? new Date(item.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })
    : "Recent";
  document.getElementById("sheet-excerpt").textContent =
    item.excerpt || item.summary || "No additional details.";

  backdrop.classList.remove("hidden");
}

function closeActionSheet() {
  activeSheetItemId = null;
  document.getElementById("action-sheet-backdrop").classList.add("hidden");
}

// MARK: - Navigation & Events

function wireNavigation() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      state.breakdown = btn.dataset.breakdown;
      renderBreakdown(computeAggregations(state.transactions));
    });
  });
}

function switchTab(tab) {
  state.activeTab = tab;
  document.getElementById("page-title").textContent = TAB_TITLES[tab] || "PocketInsights";
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById(`view-${tab}`)?.classList.add("active");
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
}

function wireEvents() {
  // Quick Gmail sync icon
  document.getElementById("btn-quick-sync").addEventListener("click", syncGmailNow);

  // Semantic search
  const searchInput = document.getElementById("semantic-search");
  const searchBlock = document.getElementById("search-results-block");
  searchInput.addEventListener("input", async () => {
    const q = searchInput.value.trim();
    if (!q) {
      searchBlock.classList.add("hidden");
      return;
    }
    const matches = await semanticSearch(q, state.transactions, 6);
    document.getElementById("search-engine-tag").textContent =
      getEmbeddingMode() === "minilm" ? "MiniLM On-Device" : "Local Vectors";
    searchBlock.classList.remove("hidden");
    renderTransactions(matches, "search-results-list");
  });

  // Parse pasted SMS
  document.getElementById("btn-parse-sms").addEventListener("click", async () => {
    const input = document.getElementById("sms-input");
    const text = input.value.trim();
    if (!text) return;

    const tx = await ingestSMS(text, "sms_manual");
    if (tx) {
      input.value = "";
      await refreshUI();
      showToast(`Saved ₹${tx.amount.toFixed(2)} (${tx.category}) on ${tx.account}`);
      switchTab("spending");
    } else {
      showToast("No debit/credit transaction detected in that message");
    }
  });

  // Load sample Indian UPI/Bank data
  document.getElementById("btn-load-demo").addEventListener("click", async () => {
    const now = Date.now();
    const dayMs = 86_400_000;
    const samples = [
      [now, "Rs. 485.00 debited from HDFC Bank A/c XX4321 via UPI to SWIGGY INSTAMART. Ref 636123."],
      [now, "INR 240.00 spent on ICICI Credit Card ending 9876 at BLUE TOKAI COFFEE."],
      [now - dayMs, "Rs 310 debited from HDFC Bank A/c XX4321 via UPI to UBER INDIA. Ref 67890."],
      [now - 2 * dayMs, "Rs. 1,499.00 debited from SBI A/c XX1102 via UPI to AIRTEL BROADBAND."],
      [now - 3 * dayMs, "Your HDFC OTP is 492811 for Rs 1,200. Do not share."],
    ];
    let count = 0;
    for (const [ts, msg] of samples) {
      if (await ingestSMS(msg, "sms_manual", ts)) count++;
    }
    await refreshUI();
    showToast(`Loaded ${count} sample transactions (OTP ignored)`);
    switchTab("spending");
  });

  // Simulate actionable vs promo email
  document.getElementById("btn-sim-action-email").addEventListener("click", async () => {
    const res = await ingestEmail({
      id: `sim_bill_${Date.now()}`,
      sender: "billing@bescom.co.in",
      subject: "Electricity Bill Due: ₹1,840 by 03 Jan 2027",
      snippet: "Your monthly BESCOM electricity bill is due on 03 Jan 2027.",
      body: "Dear Customer, please pay before 03 Jan 2027 to avoid late fees.",
      receivedAt: Date.now(),
      hasListUnsubscribe: false,
    });
    await refreshUI();
    if (res.actionAdded) {
      showToast("Action item added — check Actions tab");
      switchTab("actions");
    }
  });

  document.getElementById("btn-sim-promo-email").addEventListener("click", async () => {
    await ingestEmail({
      id: `sim_promo_${Date.now()}`,
      sender: "deals@myntra.com",
      subject: "FLAT 60% OFF End of Reason Sale!",
      snippet: "Shop now before your wishlist sells out!",
      body: "Use code SAVE60. Click unsubscribe anytime.",
      receivedAt: Date.now(),
      hasListUnsubscribe: true,
    });
    await refreshUI();
    showToast("Promo email filtered out — nothing shown");
  });

  // Copy Shortcut URL
  document.getElementById("btn-copy-shortcut-url").addEventListener("click", async () => {
    const url = document.getElementById("shortcut-url-preview").textContent;
    await navigator.clipboard.writeText(url);
    showToast("Shortcut URL copied");
  });

  // Load on-device MiniLM (~23 MB)
  document.getElementById("btn-load-minilm").addEventListener("click", () => activateMiniLM(false));

  // Save Gmail Client ID & Sync
  document.getElementById("btn-save-client-id").addEventListener("click", async () => {
    const val = document.getElementById("gmail-client-id").value.trim();
    await setSetting("gmail_client_id", val);
    showToast("Google OAuth Client ID saved locally");
  });

  document.getElementById("btn-connect-gmail").addEventListener("click", async () => {
    const val = document.getElementById("gmail-client-id").value.trim();
    if (val) await setSetting("gmail_client_id", val);
    await syncGmailNow();
  });

  // Export / Import / Clear phone IndexedDB
  document.getElementById("btn-export-json").addEventListener("click", async () => {
    const data = await exportAllData();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pocket-insights-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Backup exported");
  });

  document.getElementById("import-json-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      await importAllData(parsed);
      await refreshUI();
      showToast("Backup imported into phone storage");
    } catch {
      showToast("Invalid JSON backup file");
    }
    e.target.value = "";
  });

  document.getElementById("btn-clear-db").addEventListener("click", async () => {
    if (!confirm("Delete all local transactions and action items from this phone?")) return;
    await clearAllData();
    await refreshUI();
    showToast("Local phone database cleared");
  });

  // Action detail bottom sheet controls
  document.getElementById("sheet-btn-close").addEventListener("click", closeActionSheet);
  document.getElementById("action-sheet-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "action-sheet-backdrop") closeActionSheet();
  });
  document.getElementById("sheet-btn-done").addEventListener("click", async () => {
    if (!activeSheetItemId) return;
    await markActionDone(activeSheetItemId);
    closeActionSheet();
    showToast("Marked done");
    await refreshUI();
  });
}

async function activateMiniLM(isAuto = false) {
  const btn = document.getElementById("btn-load-minilm");
  const status = document.getElementById("model-status");
  btn.disabled = true;
  status.textContent = isAuto
    ? "Restoring all-MiniLM-L6-v2 from phone cache..."
    : "Downloading all-MiniLM-L6-v2 (~23 MB) into phone cache...";
  try {
    await loadMiniLM((pct) => {
      status.textContent = isAuto
        ? `Restoring MiniLM from cache... ${pct}%`
        : `Loading MiniLM on-device... ${pct}%`;
    });
    await setSetting("minilm_enabled", true);
    status.textContent = "all-MiniLM-L6-v2 active on-device (auto-loads from phone cache).";
    btn.textContent = "MiniLM Active On-Device";
    if (!isAuto) showToast("MiniLM ready — will auto-load on start");
  } catch (err) {
    btn.disabled = false;
    status.textContent = `Could not load MiniLM (${err.message}). Local vectorizer still active.`;
  }
}

// MARK: - Helpers

function formatINR(num) {
  return `₹${Number(num || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let toastTimer = null;
function showToast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2800);
}

init();
