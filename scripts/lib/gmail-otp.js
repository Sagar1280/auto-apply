// Gmail OTP reader — fetches the LATEST fresh Greenhouse security code.
//
// Time-based, fail-closed logic:
//   - Candidate messages are queried with Gmail's date-based `after:` operator
//     (never an epoch timestamp) and sent by Greenhouse-related domains.
//   - Every candidate is checked against Gmail's `internalDate` (server
//     receive time, epoch milliseconds). Messages older than the submit cutoff
//     are ignored even if Gmail returns them first.
//   - Candidates are explicitly sorted newest-first, so the latest fresh email
//     containing an OTP wins. The mailbox's list order is never trusted.
//   - Missing `internalDate` is treated as stale (never accepted).
//
// Configure GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN (and
// optionally GREENHOUSE_OTP_EMAIL, used only for log output).
'use strict';

const https = require('https');

// Sender domains accepted from the From header (subdomains allowed).
const OTP_SENDER_DOMAINS = ['greenhouse.io', 'greenhouse-mail.io'];
// Queries explicitly cover known Greenhouse sending domains/subdomains plus a
// broad "from:greenhouse" fallback; the From header is validated separately.
const OTP_QUERY_DOMAINS = ['greenhouse.io', 'greenhouse-mail.io', 'us.greenhouse-mail.io', 'eu.greenhouse-mail.io'];
const LIST_LIMIT = 25;
const TOKEN_REFRESH_MS = 50 * 60 * 1000;

function gmailConfig() {
  return {
    clientId: process.env.GMAIL_CLIENT_ID || '',
    clientSecret: process.env.GMAIL_CLIENT_SECRET || '',
    refreshToken: process.env.GMAIL_REFRESH_TOKEN || '',
  };
}

function isConfigured() {
  const c = gmailConfig();
  return !!(c.clientId && c.clientSecret && c.refreshToken);
}

function getAccessToken() {
  const { clientId, clientSecret, refreshToken } = gmailConfig();
  return new Promise((resolve, reject) => {
    if (!clientId || !clientSecret || !refreshToken) {
      reject(new Error('Gmail OAuth not configured'));
      return;
    }
    const body = new URLSearchParams({
      client_id: clientId, client_secret: clientSecret,
      refresh_token: refreshToken, grant_type: 'refresh_token',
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
          if (res.statusCode >= 200 && res.statusCode < 300 && j.access_token) resolve(j.access_token);
          else reject(new Error(`Gmail OAuth failed (${res.statusCode}): ${String(j.error_description || j.error || data).slice(0, 200)}`));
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
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`Gmail API returned non-JSON (HTTP ${res.statusCode})`)); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function b64decode(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&rsquo;/gi, "'")
    .replace(/&#(?:x([\da-f]+)|(\d+));/gi, (_, hex, dec) => {
      const n = parseInt(hex || dec, hex ? 16 : 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    });
}

function htmlToText(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' '));
}

function collectTextParts(part, out) {
  if (!part) return;
  const mime = String(part.mimeType || '').toLowerCase();
  const data = part.body?.data;
  if (data) {
    if (mime === 'text/plain') out.plain.push(decodeHtmlEntities(b64decode(data)));
    else if (mime === 'text/html') out.html.push(htmlToText(b64decode(data)));
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) collectTextParts(child, out);
  }
}

function extractText(payload) {
  const out = { plain: [], html: [] };
  collectTextParts(payload, out);
  const plain = out.plain.map((s) => s.trim()).filter(Boolean);
  const html = out.html.map((s) => s.trim()).filter(Boolean);
  // Prefer plain text, but include HTML too so an HTML-only code is never
  // missed when the plain part is boilerplate without the code.
  return [...plain, ...html].join('\n');
}

function isCodeCandidate(s) {
  return typeof s === 'string' && /^[A-Za-z0-9]{4,12}$/.test(s) && /\d/.test(s);
}

function extractOtp(text) {
  if (!text) return null;
  const raw = String(text);
  const clean = decodeHtmlEntities(raw.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

  // Strong labeled forms: "Your security code is: 123456",
  // "verification code: AB12CD", "Your code - 1234", "OTP: 778899".
  const labelRe = /\b(?:security\s+code|verification\s+code|confirmation\s+code|one[-\s]?time\s+(?:password|code)|otp|passcode|your\s+code|greenhouse\s+code)\b\s*(?:(?:is|was)\b)?\s*[:\-–—=]?\s*([A-Za-z0-9]{4,12})\b/gi;
  for (const m of clean.matchAll(labelRe)) {
    if (isCodeCandidate(m[1])) return m[1];
  }

  // Generic "code 778899" / "code: 123456" / "enter this code 778899".
  const genericRe = /\bcode\b(?:\s+(?:is|was))?\s*[:\-–—=]?\s*([A-Za-z0-9]{4,12})\b/gi;
  for (const m of clean.matchAll(genericRe)) {
    if (isCodeCandidate(m[1])) return m[1];
  }

  // Keyword-window fallback for HTML emails where wording separates the label
  // from the code, e.g. "Please use the following security code to verify
  // your email address: 123456" (possibly all on one HTML-derived line).
  const keywordRe = /\b(?:security\s+code|verification\s+code|confirmation\s+code|one[-\s]?time\s+(?:password|code)|otp|passcode|your\s+code|greenhouse\s+code|code)\b/gi;
  for (const k of clean.matchAll(keywordRe)) {
    const tail = clean.slice(k.index + k[0].length, k.index + k[0].length + 100);
    const sentence = tail.split(/[.!?](?:\s|$)|\n/)[0] || '';
    for (const tok of sentence.match(/[A-Za-z0-9]{4,12}/g) || []) {
      if (isCodeCandidate(tok)) return tok;
    }
  }

  // Standalone code on its own line in a plain-text email.
  const standalone = raw.match(/^\s*([A-Za-z0-9]{4,12})\s*$/m);
  if (standalone && isCodeCandidate(standalone[1])) return standalone[1];
  return null;
}

function headerValue(message, name) {
  const headers = message?.payload?.headers;
  if (!Array.isArray(headers)) return '';
  const wanted = String(name || '').toLowerCase();
  const hit = headers.find((h) => String(h?.name || '').toLowerCase() === wanted);
  return hit?.value ? String(hit.value) : '';
}

function isGreenhouseSender(fromHeader) {
  const raw = String(fromHeader || '');
  // If there is an angle-bracket address, validate ONLY that address (a display
  // name containing "no-reply@greenhouse.io" must not spoof the sender).
  const angle = raw.match(/<([^>]+)>/);
  const addrSource = angle ? angle[1] : raw;
  const m = addrSource.match(/[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/i);
  if (!m) return false;
  const domain = m[1].toLowerCase().replace(/[)>.,;]+$/g, '');
  return OTP_SENDER_DOMAINS.some((allowed) => domain === allowed || domain.endsWith('.' + allowed));
}

function messageTimestamp(message) {
  const n = Number(message?.internalDate);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Gmail `after:` expects YYYY/MM/DD (not epoch). Subtract one day for timezone
 *  safety; exact cutoff is enforced with internalDate. */
function gmailAfterDate(afterTimestamp) {
  const d = new Date(Number(afterTimestamp) - 24 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

function buildSearchQueries(afterTimestamp) {
  const after = gmailAfterDate(afterTimestamp);
  const queries = [];
  const seen = new Set();
  const add = (q) => { if (!seen.has(q)) { seen.add(q); queries.push(q); } };
  for (const d of OTP_QUERY_DOMAINS) add(`in:anywhere after:${after} from:${d}`);
  add(`in:anywhere after:${after} from:greenhouse`);
  return queries;
}

function listMessagesPath(q) {
  return `/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=${LIST_LIMIT}&includeSpamTrash=true`;
}

function metadataPath(id) {
  return `/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`;
}

function fullMessagePath(id) {
  return `/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`;
}

/**
 * Run one poll: gather candidate IDs, fetch metadata, filter stale / non-
 * Greenhouse messages, sort newest-first by internalDate, and return the OTP
 * from the latest fresh email that contains one.
 *
 * Returns { code, messageId, internalDate, from, subject } | null.
 * Exported for unit tests (gmailGet / markRead injectable, no network).
 */
async function findLatestOtp({
  afterTimestamp, accessToken, queries = buildSearchQueries(afterTimestamp),
  gmailGet: getFn = gmailGet, markRead: markReadFn = markRead,
  metaCache = new Map(), fullCache = new Map(), log = console.log,
}) {
  const ids = new Set();
  for (const q of queries) {
    try {
      const list = await getFn(listMessagesPath(q), accessToken);
      if (list?.error) {
        log(`[gmail-otp] Gmail query error for "${q}": ${list.error.message || JSON.stringify(list.error).slice(0, 200)}`);
        continue;
      }
      for (const m of list?.messages || []) if (m?.id) ids.add(String(m.id));
    } catch (e) {
      log(`[gmail-otp] Gmail query failed for "${q}": ${e.message}`);
    }
  }
  if (!ids.size) return null;

  const metas = [];
  let older = 0, missingDate = 0, wrongSender = 0;
  for (const id of ids) {
    let meta = metaCache.get(id);
    if (!meta) {
      try {
        meta = await getFn(metadataPath(id), accessToken);
        if (meta?.error) {
          log(`[gmail-otp] Gmail metadata error for ${id}: ${meta.error.message || JSON.stringify(meta.error).slice(0, 200)}`);
          continue;
        }
        metaCache.set(id, meta);
      } catch (e) {
        log(`[gmail-otp] Gmail metadata failed for ${id}: ${e.message}`);
        continue;
      }
    }
    const ts = messageTimestamp(meta);
    const from = headerValue(meta, 'From');
    if (!ts) { missingDate++; continue; }
    if (ts < afterTimestamp) { older++; continue; }
    if (!isGreenhouseSender(from)) { wrongSender++; continue; }
    metas.push({ id, meta, ts, from, subject: headerValue(meta, 'Subject') || '(no subject)' });
  }
  if (older || missingDate || wrongSender) {
    log(`[gmail-otp] Ignored ${older} older-than-cutoff, ${missingDate} without internalDate, ${wrongSender} non-Greenhouse/sender-missing message(s)`);
  }
  if (!metas.length) return null;

  // Explicitly newest-first; never trust Gmail's list ordering.
  metas.sort((a, b) => b.ts - a.ts || String(b.id).localeCompare(String(a.id)));

  for (const cand of metas) {
    let full = fullCache.get(cand.id);
    if (!full) {
      try {
        full = await getFn(fullMessagePath(cand.id), accessToken);
        if (full?.error) {
          log(`[gmail-otp] Gmail full-message error for ${cand.id}: ${full.error.message || JSON.stringify(full.error).slice(0, 200)}`);
          continue;
        }
        fullCache.set(cand.id, full);
      } catch (e) {
        log(`[gmail-otp] Gmail full-message failed for ${cand.id}: ${e.message}`);
        continue;
      }
    }
    const ts = messageTimestamp(full) || cand.ts;
    if (ts < afterTimestamp) continue;
    const from = headerValue(full, 'From') || cand.from;
    if (!isGreenhouseSender(from)) continue;
    const subject = headerValue(full, 'Subject') || cand.subject;
    const text = extractText(full.payload);
    const code = extractOtp(text);
    log(`[gmail-otp] Checking latest fresh email: received=${new Date(ts).toISOString()} from="${from}" subject="${subject}" (${text.length} chars)`);
    if (!code) {
      log('[gmail-otp] No OTP in this email body; checking next older fresh email if any');
      continue;
    }
    log(`[gmail-otp] OTP found in latest matching email (${new Date(ts).toISOString()}): ${code}`);
    try { await markReadFn(cand.id, accessToken); }
    catch (e) { log(`[gmail-otp] markRead failed: ${e.message}`); }
    return { code, messageId: cand.id, internalDate: ts, from, subject };
  }
  return null;
}

async function pollForOtp(afterTimestamp, timeoutMs = 360000, pollIntervalMs = 5000, deps = {}) {
  const log = deps.log || console.log;
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const getToken = deps.getAccessToken || getAccessToken;
  const getFn = deps.gmailGet || gmailGet;
  const markReadFn = deps.markRead || markRead;

  if (!isConfigured()) {
    log('[gmail-otp] Not configured — missing GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN. Falling back to file polling.');
    return null;
  }

  const numericCutoff = Number(afterTimestamp);
  const cutoff = Number.isFinite(numericCutoff) && numericCutoff > 0 ? numericCutoff : now();
  const deadline = now() + timeoutMs;
  const queries = buildSearchQueries(cutoff);
  const label = process.env.GREENHOUSE_OTP_EMAIL || 'the configured Gmail account';
  log(`[gmail-otp] Polling for latest Greenhouse OTP (account: ${label}, timeout: ${timeoutMs / 1000}s)`);
  log(`[gmail-otp] Accepting emails with internalDate >= ${new Date(cutoff).toISOString()} (send-time cutoff)`);

  let accessToken;
  try {
    accessToken = await getToken();
    log('[gmail-otp] Access token obtained');
  } catch (e) {
    log('[gmail-otp] Failed to get access token:', e.message);
    return null;
  }

  let tokenRefreshedAt = now();
  let pollCount = 0;
  const metaCache = new Map();
  const fullCache = new Map();

  while (now() < deadline) {
    if (now() - tokenRefreshedAt > TOKEN_REFRESH_MS) {
      try {
        accessToken = await getToken();
        tokenRefreshedAt = now();
        log('[gmail-otp] Access token refreshed');
      } catch (e) {
        log('[gmail-otp] Access token refresh failed (using existing):', e.message);
      }
    }

    pollCount++;
    try {
      const found = await findLatestOtp({
        afterTimestamp: cutoff, accessToken, queries,
        gmailGet: getFn, markRead: markReadFn, metaCache, fullCache, log,
      });
      if (found) return found.code;
      if (pollCount === 1 || pollCount % 6 === 0) {
        log(`[gmail-otp] Poll #${pollCount}: no fresh matching OTP yet (${Math.max(0, Math.round((deadline - now()) / 1000))}s remaining)…`);
      }
    } catch (e) {
      log('[gmail-otp] Poll error:', e.message);
    }

    if (now() + pollIntervalMs >= deadline) break;
    await sleep(pollIntervalMs);
  }

  log('[gmail-otp] Timed out waiting for OTP.');
  return null;
}

async function markRead(messageId, accessToken) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ removeLabelIds: ['UNREAD'] });
    const req = https.request({
      hostname: 'gmail.googleapis.com',
      path: `/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/modify`,
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

module.exports = {
  pollForOtp, isConfigured, extractOtp, extractText,
  findLatestOtp, buildSearchQueries, isGreenhouseSender, gmailAfterDate,
  OTP_SENDER_DOMAINS,
};
