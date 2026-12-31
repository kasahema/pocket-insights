/**
 * 100% phone-local IndexedDB storage for PocketInsights.
 * No cloud database — all transactions, embeddings, and action items stay on the device.
 */

const DB_NAME = "pocket_insights_local_v1";
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("transactions")) {
        const txStore = db.createObjectStore("transactions", { keyPath: "id" });
        txStore.createIndex("dayKey", "dayKey", { unique: false });
        txStore.createIndex("monthKey", "monthKey", { unique: false });
        txStore.createIndex("account", "account", { unique: false });
        txStore.createIndex("timestamp", "timestamp", { unique: false });
      }
      if (!db.objectStoreNames.contains("action_items")) {
        const actStore = db.createObjectStore("action_items", { keyPath: "id" });
        actStore.createIndex("emailId", "emailId", { unique: true });
      }
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function runTx(storeName, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const result = fn(store);
    tx.oncomplete = () => resolve(result?.result ?? result);
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveTransaction(record) {
  return runTx("transactions", "readwrite", (store) => store.put(record));
}

export async function getAllTransactions() {
  const items = await runTx("transactions", "readonly", (store) => store.getAll());
  return (items || []).sort((a, b) => b.timestamp - a.timestamp);
}

export async function saveActionItem(item) {
  const existing = await getAllActionItems();
  if (existing.some((x) => x.emailId === item.emailId)) {
    return false;
  }
  await runTx("action_items", "readwrite", (store) => store.put(item));
  return true;
}

export async function getAllActionItems() {
  const items = await runTx("action_items", "readonly", (store) => store.getAll());
  return (items || []).sort((a, b) => b.createdAt - a.createdAt);
}

export async function markActionDone(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("action_items", "readwrite");
    const store = tx.objectStore("action_items");
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      if (getReq.result) {
        getReq.result.isDone = true;
        store.put(getReq.result);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getSetting(key, fallback = null) {
  const row = await runTx("settings", "readonly", (store) => store.get(key));
  return row ? row.value : fallback;
}

export async function setSetting(key, value) {
  return runTx("settings", "readwrite", (store) => store.put({ key, value }));
}

export async function exportAllData() {
  const [transactions, actionItems] = await Promise.all([
    getAllTransactions(),
    getAllActionItems(),
  ]);
  return {
    exportedAt: new Date().toISOString(),
    version: 1,
    transactions,
    actionItems,
  };
}

export async function importAllData(payload) {
  if (Array.isArray(payload.transactions)) {
    for (const tx of payload.transactions) {
      await saveTransaction(tx);
    }
  }
  if (Array.isArray(payload.actionItems)) {
    for (const item of payload.actionItems) {
      await runTx("action_items", "readwrite", (store) => store.put(item));
    }
  }
}

export async function clearAllData() {
  await runTx("transactions", "readwrite", (store) => store.clear());
  await runTx("action_items", "readwrite", (store) => store.clear());
}

/** Exact numeric aggregations (never delegated to AI). */
export function computeAggregations(transactions) {
  const now = new Date();
  const todayKey = formatDayKey(now);
  const monthKey = formatMonthKey(now);

  const byDay = new Map();
  const byMonth = new Map();
  const byAccount = new Map();
  const byCategory = new Map();

  let todayTotal = 0;
  let monthTotal = 0;

  for (const tx of transactions) {
    if (tx.direction !== "debit") continue;
    const amt = Number(tx.amount) || 0;

    if (tx.dayKey === todayKey) todayTotal += amt;
    if (tx.monthKey === monthKey) monthTotal += amt;

    byDay.set(tx.dayKey, (byDay.get(tx.dayKey) || 0) + amt);
    byMonth.set(tx.monthKey, (byMonth.get(tx.monthKey) || 0) + amt);

    const acc = byAccount.get(tx.account) || { label: tx.account, total: 0, count: 0 };
    acc.total += amt;
    acc.count += 1;
    byAccount.set(tx.account, acc);

    byCategory.set(tx.category, (byCategory.get(tx.category) || 0) + amt);
  }

  return {
    todayTotal,
    monthTotal,
    daily: [...byDay.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([label, total]) => ({ label, total })),
    monthly: [...byMonth.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([label, total]) => ({ label, total })),
    account: [...byAccount.values()].sort((a, b) => b.total - a.total),
    category: [...byCategory.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label, total]) => ({ label, total })),
  };
}

export function formatDayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatMonthKey(date) {
  return formatDayKey(date).slice(0, 7);
}
