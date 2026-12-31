/**
 * Direct-from-browser Gmail read-only client (`gmail.readonly`).
 * Uses Google Identity Services Token Client — no backend server or cloud DB required.
 */

const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

let cachedAccessToken = null;
let tokenExpiresAt = 0;

export function requestGmailToken(clientId) {
  return new Promise((resolve, reject) => {
    if (cachedAccessToken && Date.now() < tokenExpiresAt - 60_000) {
      resolve(cachedAccessToken);
      return;
    }
    if (!window.google?.accounts?.oauth2) {
      reject(new Error("Google Identity Services script has not loaded yet. Check your internet connection."));
      return;
    }
    if (!clientId) {
      reject(new Error("Enter your Google OAuth Web Client ID in Settings first."));
      return;
    }

    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: GMAIL_SCOPE,
      callback: (resp) => {
        if (resp.error) {
          reject(new Error(resp.error_description || resp.error));
          return;
        }
        cachedAccessToken = resp.access_token;
        tokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
        resolve(cachedAccessToken);
      },
    });

    tokenClient.requestAccessToken({ prompt: cachedAccessToken ? "" : "consent" });
  });
}

export async function fetchRecentGmailMessages(accessToken, maxResults = 25) {
  const listUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  listUrl.searchParams.set("q", "newer_than:7d -in:spam -in:trash");
  listUrl.searchParams.set("maxResults", String(maxResults));

  const listResp = await fetch(listUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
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
  if (payload.body?.data) return decodeBase64Url(payload.body.data);
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
      if (part.parts) {
        const nested = extractPlainText(part);
        if (nested) return nested;
      }
    }
  }
  return "";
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
