// Gmail OTP reader — fetches Greenhouse security codes automatically.
'use strict';

const https = require('https');

const CLIENT_ID     = process.env.GMAIL_CLIENT_ID;
const CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN;
const OTP_INBOX     = process.env.GREENHOUSE_OTP_EMAIL || 'sagarmurali1204@gmail.com';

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
  let m = text.match(/(?:security code|verification code|your code)[^\w]*([A-Za-z0-9]{4,12})/i);
  if (m) return m[1];
  m = text.match(/^([A-Z0-9]{4,12})\s*$/m);
  if (m) return m[1];
  m = text.match(/code[:\s]+([A-Za-z0-9]{4,12})/i);
  if (m) return m[1];
  return null;
}

async function checkMessages(msgs, accessToken) {
  for (const msg of msgs) {
    try {
      const full = await gmailGet(`/gmail/v1/users/me/messages/${msg.id}?format=full`, accessToken);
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
      console.log(`[gmail-otp] No OTP in body (preview): ${text.slice(0, 150).replace(/\s+/g, ' ')}`);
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

  const afterSec = Math.floor(afterTimestamp / 1000);
  const deadline = Date.now() + timeoutMs;
  console.log(`[gmail-otp] Polling inbox for Greenhouse OTP (account: ${OTP_INBOX}, timeout: ${timeoutMs / 1000}s)`);
  console.log(`[gmail-otp] Searching for emails after ${new Date(afterTimestamp).toISOString()}`);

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

  // Multiple search queries — broad to narrow, to handle edge cases where
  // the email is marked read, comes from a subdomain, or has a different subject.
  const searchQueries = [
    `from:no-reply@greenhouse.io after:${afterSec}`,
    `from:greenhouse.io after:${afterSec}`,
    `subject:security code after:${afterSec}`,
    `subject:verify after:${afterSec} greenhouse`,
  ];

  while (Date.now() < deadline) {
    if (Date.now() - tokenRefreshedAt > 50 * 60 * 1000) {
      try { accessToken = await getAccessToken(); tokenRefreshedAt = Date.now(); } catch { /* use existing */ }
    }

    pollCount++;
    try {
      for (const q of searchQueries) {
        const list = await gmailGet(
          `/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=5`, accessToken
        );
        if (list.messages && list.messages.length > 0) {
          console.log(`[gmail-otp] Poll #${pollCount}: query "${q}" → ${list.messages.length} message(s)`);
          const code = await checkMessages(list.messages, accessToken);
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

module.exports = { pollForOtp, isConfigured };
