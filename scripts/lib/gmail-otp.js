// Gmail OTP reader — fetches Greenhouse security codes automatically.
// Configure GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN (and
// optionally GREENHOUSE_OTP_EMAIL, used only for log output).
'use strict';

const https = require('https');

const CLIENT_ID     = process.env.GMAIL_CLIENT_ID;
const CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN;
// Sender domains Greenhouse uses for security-code emails.
const OTP_SENDERS = ['greenhouse.io', 'greenhouse-mail.io'];
const OTP_INBOX_LABEL = process.env.GREENHOUSE_OTP_EMAIL || 'the configured Gmail account';

function isConfigured() {
  return !!(CLIENT_ID && CLIENT_SECRET && REFRESH_TOKEN);
}

async function getAccessToken() {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN, grant_type: 'refresh_token',
    }).toString();
    const req = https.request({
      hostname: 'oauth2.googleapis.com', path: '/token', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.access_token) resolve(j.access_token);
          else reject(new Error('No access_token: ' + data.slice(0, 200)));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function gmailGet(path, accessToken) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'gmail.googleapis.com', path, method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken },
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
}

function b64decode(str) {
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function extractText(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) return b64decode(payload.body.data);
  if (payload.mimeType === 'text/html' && payload.body?.data) return b64decode(payload.body.data).replace(/<[^>]+>/g, ' ');
  if (payload.parts) {
    const plain = payload.parts.find((p) => p.mimeType === 'text/plain');
    if (plain) return extractText(plain);
    for (const p of payload.parts) { const t = extractText(p); if (t) return t; }
  }
  return '';
}

function extractOtp(text) {
  if (!text) return null;
  const clean = String(text).replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
  // Must contain at least one digit so English words ("verification code
  // information") are never mistaken for a code.
  const codeLike = (s) => !!s && /[0-9]/.test(s) && s.length >= 4 && s.length <= 12;
  // "Your security code is: 123456" / "verification code: AB12CD" / "your code - 1234"
  let m = clean.match(/(?:security code|verification code|confirmation code|your code)\s*(?::|is|-|–)?\s*:?\s*([A-Za-z0-9]{4,12})\b/i);
  if (m && codeLike(m[1])) return m[1];
  // Standalone code on its own line (HTML-stripped plain text).
  m = String(text).match(/^\s*([A-Z0-9]{4,8})\s*$/m);
  if (m && codeLike(m[1])) return m[1];
  // Generic "code: 123456" / "code is 123456".
  m = clean.match(/\bcode\s*(?::|is)?\s*:?\s*([A-Za-z0-9]{4,12})\b/i);
  if (m && codeLike(m[1])) return m[1];
  return null;
}

async function checkMessages(msgs, accessToken, afterTimestamp) {
  for (const msg of msgs) {
    try {
      const full = await gmailGet(`/gmail/v1/users/me/messages/${msg.id}?format=full`, accessToken);
      // Skip stale emails from earlier applications/OTPs: Gmail's internalDate
      // is when Google received the message (epoch ms).
      const internal = Number(full.internalDate || 0);
      if (afterTimestamp && internal && internal < afterTimestamp) {
        console.log(`[gmail-otp] Skipping older message (${new Date(internal).toISOString()} < ${new Date(afterTimestamp).toISOString()})`);
        continue;
      }
      const subject = full.payload?.headers?.find((h) => h.name === 'Subject')?.value || '(no subject)';
      const from    = full.payload?.headers?.find((h) => h.name === 'From')?.value    || '(unknown)';
      console.log(`[gmail-otp] Checking: from="${from}" subject="${subject}"`);
      const text = extractText(full.payload);
      const code = extractOtp(text);
      if (code) {
        console.log(`[gmail-otp] OTP found: ${code}`);
        await markRead(msg.id, accessToken).catch(() => {});
        return code;
      }
      console.log(`[gmail-otp] No OTP in body (${text.length} chars)`);
    } catch (e) {
      console.log('[gmail-otp] Error reading message:', e.message);
    }
  }
  return null;
}

async function pollForOtp(afterTimestamp, timeoutMs = 360000, pollIntervalMs = 5000) {
  if (!isConfigured()) {
    console.log('[gmail-otp] Not configured — missing GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN. Falling back to file polling.');
    return null;
  }

  const deadline = Date.now() + timeoutMs;
  console.log(`[gmail-otp] Polling inbox for Greenhouse OTP (account: ${OTP_INBOX_LABEL}, timeout: ${timeoutMs / 1000}s)`);
  console.log(`[gmail-otp] Accepting emails received after ${new Date(afterTimestamp).toISOString()}`);

  let accessToken;
  try {
    accessToken = await getAccessToken();
    console.log('[gmail-otp] Access token obtained');
  } catch (e) {
    console.log('[gmail-otp] Failed to get access token:', e.message);
    return null;
  }

  let tokenRefreshedAt = Date.now();
  let pollCount = 0;

  // Sender-restricted queries. Do NOT use Gmail's `after:<epoch>` operator —
  // it expects a date (YYYY/MM/DD), not epoch seconds; freshness is enforced
  // client-side with message.internalDate in checkMessages().
  const searchQueries = [
    ...OTP_SENDERS.map((d) => `from:${d} subject:security code`),
    ...OTP_SENDERS.map((d) => `from:${d} subject:verify`),
    ...OTP_SENDERS.map((d) => `from:${d}`),
  ];

  while (Date.now() < deadline) {
    if (Date.now() - tokenRefreshedAt > 50 * 60 * 1000) {
      try { accessToken = await getAccessToken(); tokenRefreshedAt = Date.now(); } catch { /* use existing */ }
    }

    pollCount++;
    try {
      for (const q of searchQueries) {
        const list = await gmailGet(
          `/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=10`, accessToken
        );
        if (list.error) {
          console.log(`[gmail-otp] Gmail query error for "${q}": ${list.error.message || JSON.stringify(list.error).slice(0, 200)}`);
          continue;
        }
        if (list.messages && list.messages.length > 0) {
          console.log(`[gmail-otp] Poll #${pollCount}: query "${q}" → ${list.messages.length} message(s)`);
          const code = await checkMessages(list.messages, accessToken, afterTimestamp);
          if (code) return code;
        }
      }
      if (pollCount === 1 || pollCount % 6 === 0) {
        console.log(`[gmail-otp] Poll #${pollCount}: no OTP yet (${Math.round((deadline - Date.now()) / 1000)}s remaining)…`);
      }
    } catch (e) {
      console.log('[gmail-otp] Poll error:', e.message);
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  console.log('[gmail-otp] Timed out waiting for OTP.');
  return null;
}

async function markRead(messageId, accessToken) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ removeLabelIds: ['UNREAD'] });
    const req = https.request({
      hostname: 'gmail.googleapis.com',
      path: `/gmail/v1/users/me/messages/${messageId}/modify`,
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

module.exports = { pollForOtp, isConfigured, extractOtp, extractText };
