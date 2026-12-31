/**
 * Direct-from-browser Gmail read-only client (`gmail.readonly`).
 * Uses same-tab OAuth 2.0 redirect flow (no popups!) so it works reliably on
 * iPhone Safari, Chrome iOS, and Home Screen PWAs.
 */

const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const TOKEN_KEY = "pocket_insights_gmail_token";
const EXPIRY_KEY = "pocket_insights_gmail_token_exp";

export function getRedirectUri() {
  return `${window.location.origin}${window.location.pathname}`;
}

export function getCachedGmailToken() {
  const token = sessionStorage.getItem(TOKEN_KEY);
  const exp = Number(sessionStorage.getItem(EXPIRY_KEY) || "0");
  if (token && Date.now() < exp - 60_000) {
    return token;
  }
  return null;
}

/**
 * Checks if Google just redirected back with `#access_token=...` in the URL hash.
 * If found, stores it in sessionStorage, cleans the URL hash, and returns the token.
 */
export function consumeGmailRedirectHash() {
  const hash = window.location.hash;
  if (!hash || (!hash.includes("access_token=") && !hash.includes("error="))) {
    return { token: null, error: null };
  }

  const params = new URLSearchParams(hash.slice(1));
  const error = params.get("error");
  const token = params.get("access_token");
  const expiresIn = Number(params.get("expires_in") || "3600");

  // Always strip the sensitive token hash from the address bar immediately
  window.history.replaceState({}, document.title, getRedirectUri());

  if (error) {
    return { token: null, error: params.get("error_description") || error };
  }
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(EXPIRY_KEY, String(Date.now() + expiresIn * 1000));
    return { token, error: null };
  }
  return { token: null, error: null };
}

/**
 * Starts same-tab OAuth redirect to Google Sign-In.
 * Requires `https://kasahema.github.io/pocket-insights/` in Authorized redirect URIs.
 */
export function startGmailRedirectAuth(clientId) {
  if (!clientId) {
    throw new Error("Enter your Google OAuth Web Client ID in Settings first.");
  }

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", getRedirectUri());
  authUrl.searchParams.set("response_type", "token");
  authUrl.searchParams.set("scope", GMAIL_SCOPE);
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("prompt", "select_account");

  window.location.assign(authUrl.toString());
}

export async function fetchRecentGmailMessages(accessToken, maxResults = 25) {
  const listUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  listUrl.searchParams.set("q", "newer_than:7d -in:spam -in:trash");
  listUrl.searchParams.set("maxResults", String(maxResults));

  const listResp = await fetch(listUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (listResp.status === 401) {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(EXPIRY_KEY);
    throw new Error("Gmail session expired — tap Sync to sign in again.");
  }
  if (!listResp.ok) {
    throw new Error(`Gmail API error (${listResp.status})`);
  }
  const listData = await listResp.json();
  const refs = listData.messages || [];

  const emails = [];
  for (const ref of refs) {
    const detailResp = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${ref.id}?format=full`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!detailResp.ok) continue;
    const detail = await detailResp.json();
    emails.push(normalizeGmailMessage(detail));
  }
  return emails;
}

function normalizeGmailMessage(detail) {
  const headers = detail.payload?.headers || [];
  const getHeader = (name) =>
    headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";

  const body = extractPlainText(detail.payload) || detail.snippet || "";

  return {
    id: detail.id,
    sender: getHeader("From") || "Unknown",
    subject: getHeader("Subject") || "",
    snippet: detail.snippet || "",
    body,
    receivedAt: Number(detail.internalDate) || Date.now(),
    hasListUnsubscribe: Boolean(getHeader("List-Unsubscribe")),
  };
}

function extractPlainText(payload) {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  let htmlFallback = "";
  if (payload.mimeType === "text/html" && payload.body?.data) {
    htmlFallback = stripHtml(decodeBase64Url(payload.body.data));
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
      if (!htmlFallback && part.mimeType === "text/html" && part.body?.data) {
        htmlFallback = stripHtml(decodeBase64Url(part.body.data));
      }
      if (part.parts) {
        const nested = extractPlainText(part);
        if (nested) return nested;
      }
    }
  }
  if (!htmlFallback && payload.body?.data) {
    return stripHtml(decodeBase64Url(payload.body.data));
  }
  return htmlFallback;
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeBase64Url(data) {
  try {
    const b64 = data.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}
