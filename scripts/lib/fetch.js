// Polite HTTP fetching with rate limiting and timeouts. Used by all discovery
// sources. No scraping, no CAPTCHA/anti-bot bypass; a browser UA is sent so
// public APIs/feeds know who is calling.

'use strict';

const fetch = globalThis.fetch;

let lastCall = 0;
const MIN_INTERVAL_MS = Number(process.env.SOURCE_RATE_LIMIT_MS || 1200);

async function rateLimitedFetch(url, { timeoutMs = 20000, headers = {} } = {}) {
  // Respect minimum interval between requests to be polite to sources.
  const now = Date.now();
  const wait = MIN_INTERVAL_MS - (now - lastCall);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'Accept': 'application/json, application/rss+xml, text/xml, */*',
        'User-Agent': 'auto-apply-job-agent/1.0 (contact: sagarmurali2004@gmail.com)',
        ...headers,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, text, error: `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, text, headers: Object.fromEntries(res.headers.entries()) };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : e.message, text: '' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, opts) {
  const r = await rateLimitedFetch(url, opts);
  if (!r.ok) return r;
  try { return { ...r, data: JSON.parse(r.text) }; }
  catch (e) { return { ok: false, error: 'invalid_json: ' + e.message, text: r.text }; }
}

module.exports = { rateLimitedFetch, fetchJson };
