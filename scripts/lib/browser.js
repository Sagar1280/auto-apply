// Shared browser connection for Playwright apply flows.
// Extracted so both scripts/apply.js and scripts/daily.js can use the same
// CDP / persistent-Chromium logic.

'use strict';

const { chromium } = require('playwright');
const path = require('path');

const CDP_PORT = process.env.CDP_PORT || '9222';

async function connectBrowser() {
  try {
    const browser = await chromium.connectOverCDP({ endpointURL: `http://127.0.0.1:${CDP_PORT}`, timeout: 90000 });
    console.log('CONNECT: attached to Chrome via CDP :' + CDP_PORT);
    return { browser, ctx: browser.contexts()[0], persistent: false };
  } catch (e) {
    console.log(`CONNECT: CDP :${CDP_PORT} failed (${e.message.split('\n')[0]}) — launching persistent browser`);
    const profileDir = process.env.BROWSER_PROFILE_DIR || path.join(process.cwd(), '.apply-browser-profile');
    const ctx = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      viewport: null,
      args: ['--disable-blink-features=AutomationControlled', '--start-maximized'],
    });
    return { browser: ctx.browser(), ctx, persistent: true };
  }
}

async function closeBrowser({ browser, ctx, persistent }) {
  if (persistent) { try { await ctx.close(); } catch { /* ok */ } }
  else { try { await browser.close(); } catch { /* ok */ } }
}

module.exports = { connectBrowser, closeBrowser, CDP_PORT };
