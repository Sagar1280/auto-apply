// Gmail OTP reader — fetches Greenhouse security codes automatically.
//
// Uses Gmail API (OAuth2, readonly scope) to watch a dedicated inbox for
// emails from no-reply@greenhouse.io and extract the one-time code.
//
// Required env vars (set as GitHub Secrets):
//   GMAIL_CLIENT_ID       — OAuth2 client ID from Google Cloud Console
//   GMAIL_CLIENT_SECRET   — OAuth2 client secret
//   GMAIL_REFRESH_TOKEN   — Offline refresh token for the job-only Gmail account
//
// The Gmail account should be sagarmurali1204@gmail.com (dedicated, job-only).
// The candidate's application email (profile.email) can remain sagarmurali2004@gmail.com —
// Greenhouse sends the OTP to whatever email is on the application, so the
// GREENHOUSE_OTP_EMAIL env var must match profile.email.

'use strict';

const https = require('https');

const CLIENT_ID     = process.env.GMAIL_CLIENT_ID;
const CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN;

// The email address Greenhouse sends the OTP to (same as profile.email on the application).
const OTP_INBOX = process.env.GREENHOUSE_OTP_EMAIL || process.env.GMAIL_OTP_INBOX || 'sagarmurali2004@gmail.com';

function isConfigured() {
  return !!(CLIENT_ID && CLIENT_SECRET && REFRESH_TOKEN);
}

// Exchange refresh token for a short-lived access token.
async function getAccessToken() {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      client_id:     CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
      grant_type:    'refresh_token',
    }).toString();

    const req = https.request({
      hostname: 'oauth2.googleapis.com',
      path:     '/token',
      method:   'POST',
      headers:  { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.access_token) resolve(j.access_token);
          else reject(new Error('No access_token in response: ' + data.slice(0, 200)));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Generic authenticated GET to Gmail API.
async function gmailGet(path, accessToken) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'gmail.googleapis.com',
      path,
      method:  'GET',
      headers: { Authorization: 'Bearer ' + accessToken },
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// Decode base64url-encoded Gmail message part.
function b64decode(str) {
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

// Extract plain text from a Gmail message payload (recursive for multipart).
function extractText(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return b64decode(payload.body.data);
  }
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return b64decode(payload.body.data).replace(/<[^>]+>/g, ' ');
  }
  if (payload.parts) {
    // Prefer text/plain; fallback to text/html
    const plain = payload.parts.find((p) => p.mimeType === 'text/plain');
    if (plain) return extractText(plain);
    for (const p of payload.parts) {
      const t = extractText(p);
      if (t) return t;
    }
  }
  return '';
}

// Extract an OTP code from email body text.
// Greenhouse codes are typically 6-8 alphanumeric chars in a prominent position.
function extractOtp(text) {
  if (!text) return null;

  // Pattern 1: "Your security code is: XXXXXXXX"
  let m = text.match(/(?:security code|verification code|your code)[^\w]*([A-Za-z0-9]{4,12})/i);
  if (m) return m[1];

  // Pattern 2: standalone code on its own line (all caps/digits, 4-12 chars)
  m = text.match(/^([A-Z0-9]{4,12})\s*$/m);
  if (m) return m[1];

  // Pattern 3: "code: XXXXXXXX" anywhere
  m = text.match(/code[:\s]+([A-Za-z0-9]{4,12})/i);
  if (m) return m[1];

  return null;
}

/**
 * Poll Gmail for a Greenhouse OTP code sent after `afterTimestamp` (ms since epoch).
 *
 * @param {number} afterTimestamp  - Only look at emails received after this time.
 * @param {number} timeoutMs       - How long to poll (default 360000 = 6 min).
 * @param {number} pollIntervalMs  - How often to check (default 5000 = 5s).
 * @returns {Promise<string|null>} - The OTP code, or null if timed out.
 */
async function pollForOtp(afterTimestamp, timeoutMs = 360000, pollIntervalMs = 5000) {
  if (!isConfigured()) {
    console.log('[gmail-otp] Not configured — GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN missing. Falling back to file polling.');
    return null;
  }

  const afterSec = Math.floor(afterTimestamp / 1000);
  const deadline = Date.now() + timeoutMs;

  console.log(`[gmail-otp] Polling ${OTP_INBOX} for Greenhouse OTP (timeout ${timeoutMs / 1000}s)…`);

  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (e) {
    console.log('[gmail-otp] Failed to get access token:', e.message);
    return null;
  }

  // Refresh token every 50 minutes (access tokens expire in 60 min).
  let tokenRefreshedAt = Date.now();

  while (Date.now() < deadline) {
    // Refresh access token if close to expiry.
    if (Date.now() - tokenRefreshedAt > 50 * 60 * 1000) {
      try { accessToken = await getAccessToken(); tokenRefreshedAt = Date.now(); } catch { /* use existing */ }
    }

    try {
      // Search for unread emails from Greenhouse after the submission timestamp.
      const query = encodeURIComponent(`from:no-reply@greenhouse.io after:${afterSec} is:unread`);
      const list = await gmailGet(`/gmail/v1/users/me/messages?q=${query}&maxResults=5`, accessToken);

      if (list.messages && list.messages.length > 0) {
        for (const msg of list.messages) {
          try {
            const full = await gmailGet(`/gmail/v1/users/me/messages/${msg.id}?format=full`, accessToken);
            const text = extractText(full.payload);
            const code = extractOtp(text);
            if (code) {
              console.log(`[gmail-otp] Found OTP code: ${code}`);
              // Mark as read so we don't pick it up again.
              await markRead(msg.id, accessToken).catch(() => {});
              return code;
            }
          } catch (e) {
            console.log('[gmail-otp] Error reading message:', e.message);
          }
        }
      }
    } catch (e) {
      console.log('[gmail-otp] Poll error:', e.message);
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  console.log('[gmail-otp] Timed out waiting for OTP.');
  return null;
}

// Mark a Gmail message as read (removes UNREAD label).
async function markRead(messageId, accessToken) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ removeLabelIds: ['UNREAD'] });
    const req = https.request({
      hostname: 'gmail.googleapis.com',
      path:     `/gmail/v1/users/me/messages/${messageId}/modify`,
      method:   'POST',
      headers:  {
        Authorization:  'Bearer ' + accessToken,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      res.on('data', () => {});
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

module.exports = { pollForOtp, isConfigured };
