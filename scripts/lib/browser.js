// Shared browser connection for Playwright apply flows.
// Extracted so both scripts/apply.js and scripts/daily.js can use the same
// CDP / persistent-Chromium logic.
//
// Headless mode:
//   - Local (no CI env var): headed (headless: false) so you can watch forms fill
//   - GitHub Actions / CI: headless (no display available)
//   - Override: set HEADLESS=true or HEADLESS=false in .env

'use strict';

const { chromium } = require('playwright');
const path = require('path');

const CDP_PORT = process.env.CDP_PORT || '9222';

// Auto-detect: CI environments set CI=true. Also respect explicit override.
const IS_CI = process.env.CI === 'true' || process.env.CI === '1';
const HEADLESS = process.env.HEADLESS !== undefined
  ? process.env.HEADLESS === 'true'
  : IS_CI;  // headed locally, headless on CI

async function connectBrowser() {
  try {
    const browser = await chromium.connectOverCDP({ endpointURL: `http://127.0.0.1:${CDP_PORT}`, timeout: 90000 });
    console.log('CONNECT: attached to Chrome via CDP :' + CDP_PORT);
    return { browser, ctx: browser.contexts()[0], persistent: false };
  } catch (e) {
    console.log(`CONNECT: CDP :${CDP_PORT} failed (${e.message.split('\n')[0]}) — launching ${HEADLESS ? 'headless' : 'headed'} browser`);
    const profileDir = process.env.BROWSER_PROFILE_DIR || path.join(process.cwd(), '.apply-browser-profile');
    const ctx = await chromium.launchPersistentContext(profileDir, {
      headless: HEADLESS,
      viewport: HEADLESS ? { width: 1280, height: 900 } : null,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',                    // required on Linux CI
        '--disable-setuid-sandbox',        // required on Linux CI
        '--disable-dev-shm-usage',         // prevents crashes on low-memory CI runners
        ...(HEADLESS ? [] : ['--start-maximized']),
      ],
    });
    return { browser: ctx.browser(), ctx, persistent: true };
  }
}

async function closeBrowser({ browser, ctx, persistent }) {
  if (persistent) { try { await ctx.close(); } catch { /* ok */ } }
  else { try { await browser.close(); } catch { /* ok */ } }
}

module.exports = { connectBrowser, closeBrowser, CDP_PORT, HEADLESS };
