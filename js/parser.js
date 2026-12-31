import { formatDayKey, formatMonthKey } from "./db.js";

const DEBIT_KEYWORDS = ["debited", "spent", "paid", "sent", "withdrawn", "purchase", "deducted", "charged"];
const CREDIT_KEYWORDS = ["credited", "received", "refund", "deposited", "cashback", "reversed"];
const IGNORE_TX_KEYWORDS = ["otp", "one time password", "verification code", "statement generated", "minimum due"];
const BANKS = ["HDFC", "ICICI", "SBI", "AXIS", "KOTAK", "IDFC", "YES BANK", "AMEX", "INDUSIND", "FEDERAL", "PNB", "BOB"];

const HARD_IGNORE_EMAIL = [
  "unsubscribe",
  "flat ",
  "% off",
  "sale!",
  "mega sale",
  "coupon",
  "newsletter",
  "otp is",
  "one time password",
  "verification code",
  "your order has been delivered",
  "out for delivery",
  "thank you for shopping",
];

const STRONG_ACTION_EMAIL = [
  "due",
  "pay before",
  "pay by",
  "action required",
  "action needed",
  "deadline",
  "overdue",
  "please confirm",
  "please reply",
  "signature required",
  "expiring",
  "renewal",
  "interview",
  "appointment",
  "kyc",
  "verify your account",
];

/**
 * Deterministic Indian Bank / UPI SMS & Email Alert parser.
 * Extracts amount, direction, account, merchant, and date.
 */
export function parseBankAlert(rawText, source = "sms_manual", timestampMs = Date.now()) {
  if (!rawText || typeof rawText !== "string") return null;
  const text = rawText.trim();
  const lower = text.toLowerCase();

  // Ignore OTPs and bill-due notices (those go to parseActionItem instead)
  const hasIgnore = IGNORE_TX_KEYWORDS.some((k) => lower.includes(k));
  if (hasIgnore && !lower.includes("debited") && !lower.includes("spent")) {
    return null;
  }

  const isDebit = DEBIT_KEYWORDS.some((k) => lower.includes(k));
  const isCredit = CREDIT_KEYWORDS.some((k) => lower.includes(k));
  if (!isDebit && !isCredit) return null;

  const amtMatch = text.match(/(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
  if (!amtMatch) return null;
  const amount = parseFloat(amtMatch[1].replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const upper = text.toUpperCase();
  const bank = BANKS.find((b) => upper.includes(b)) || null;
  const accMatch = text.match(/(?:a\/c|acct|account|card)[^0-9]{0,14}(?:xx|\*+)?([0-9]{4})/i);
  const last4 = accMatch ? accMatch[1] : null;

  let account = "Primary Account";
  if (bank && last4) account = `${bank} ••${last4}`;
  else if (bank) account = upper.includes("UPI") ? `${bank} UPI` : bank;
  else if (last4) account = `Account ••${last4}`;
  else if (upper.includes("UPI")) account = "UPI";

  const merMatch = text.match(
    /(?:to|at|towards|vpa|info:\s*upi\/[a-z0-9]+\/)\s*([A-Za-z0-9@._&\-\s]{2,38}?)(?:\.|,|;| on | ref| utr| avbl| bal|$)/i
  );
  const merchant = merMatch ? merMatch[1].trim() : "Unknown Merchant";

  const date = new Date(timestampMs);
  const stableHash = simpleHash(`${amount}|${account}|${merchant}|${formatDayKey(date)}|${text.slice(0, 48)}`);

  return {
    id: `tx_${stableHash}`,
    amount,
    currency: "INR",
    direction: isDebit ? "debit" : "credit",
    account,
    merchant,
    category: quickMerchantCategory(merchant),
    timestamp: timestampMs,
    dayKey: formatDayKey(date),
    monthKey: formatMonthKey(date),
    source,
    rawText: text,
  };
}

/**
 * Parser-only Gmail Action Item filter.
 * Returns an ActionItem ONLY when the email clearly needs attention; otherwise returns null.
 */
export function parseActionItem(email) {
  const subject = (email.subject || "").trim();
  const snippet = (email.snippet || "").trim();
  const body = (email.body || "").trim();
  const combined = `${subject} ${snippet} ${body}`.toLowerCase();

  const matchedAction = STRONG_ACTION_EMAIL.find((k) => combined.includes(k));

  // Drop newsletters / promos / OTPs unless there is an explicit action signal
  if (email.hasListUnsubscribe && !matchedAction) return null;
  if (HARD_IGNORE_EMAIL.some((k) => combined.includes(k)) && !matchedAction) return null;
  if (!matchedAction) return null;

  // Extract optional due date (e.g. "by 03 Jan 2027", "before 15 Jan", "due on 05/01/2027")
  const dueMatch = combined.match(
    /(?:by|before|due(?:\s+on)?)\s+([0-9]{1,2}\s+[a-z]{3,9}(?:\s+[0-9]{2,4})?|[0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4})/i
  );
  const dueDate = dueMatch
    ? dueMatch[1].replace(/\b\w/g, (c) => c.toUpperCase())
    : null;

  const isHigh =
    combined.includes("overdue") ||
    combined.includes("due") ||
    combined.includes("pay before") ||
    combined.includes("action required") ||
    combined.includes("deadline");

  const whatToDo = buildShortActionLine(matchedAction, dueDate, combined);
  const cleanExcerpt = cleanEmailText(body || snippet).slice(0, 420);

  return {
    id: `act_${simpleHash(email.id || subject)}`,
    emailId: email.id || `sim_${Date.now()}`,
    title: subject || "Action Required",
    summary: cleanEmailText(snippet || body).slice(0, 160),
    whatToDo,
    excerpt: cleanExcerpt,
    dueDate,
    priority: isHigh ? "high" : "medium",
    sender: email.sender || "Unknown Sender",
    isDone: false,
    createdAt: email.receivedAt || Date.now(),
  };
}

function buildShortActionLine(trigger, dueDate, lowerText) {
  const dueSuffix = dueDate ? ` by ${dueDate}` : "";
  if (["due", "pay before", "pay by", "overdue"].includes(trigger) || lowerText.includes("bill") || lowerText.includes("payment")) {
    return `Complete payment${dueSuffix}`;
  }
  if (trigger === "renewal" || trigger === "expiring") {
    return `Review and renew${dueSuffix}`;
  }
  if (trigger === "please confirm" || trigger === "please reply") {
    return `Reply or confirm${dueSuffix}`;
  }
  if (trigger === "interview" || trigger === "appointment") {
    return `Check schedule and attend${dueSuffix}`;
  }
  if (trigger === "kyc" || trigger === "verify your account" || trigger === "signature required") {
    return `Complete verification / sign${dueSuffix}`;
  }
  return `Review and take action${dueSuffix}`;
}

function cleanEmailText(str) {
  return String(str || "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function quickMerchantCategory(merchant) {
  const m = (merchant || "").toLowerCase();
  if (/instamart|blinkit|zepto|bigbasket|dmart|supermarket|grocery/.test(m)) return "Groceries";
  if (/swiggy|zomato|starbucks|blue tokai|cafe|coffee|restaurant|pizza|burger|bakery/.test(m)) return "Food & Dining";
  if (/uber|ola|rapido|metro|irctc|indigo|air india|petrol|fuel|hpcl|iocl|fastag/.test(m)) return "Transport";
  if (/bescom|electricity|airtel|jio|vi |broadband|act fibernet|gas|water|rent|billdesk/.test(m)) return "Bills & Utilities";
  if (/amazon|flipkart|myntra|nykaa|ajio|croma|apple store/.test(m)) return "Shopping";
  if (/apollo|1mg|pharmeasy|hospital|clinic|pharmacy|cult\.fit|gym/.test(m)) return "Health";
  if (/netflix|spotify|youtube|icloud|prime|hotstar/.test(m)) return "Subscriptions";
  return "Other";
}

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
