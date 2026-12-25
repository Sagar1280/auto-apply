// One-shot dry-run test for a single role.
// Usage: node scripts/test-one.js
// Skips discovery/DB — goes straight to form-fill on the hardcoded role.
'use strict';

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { buildPolicy } = require('./lib/answers');
const { toFlat } = require('./lib/private-profile');
const { connectBrowser, closeBrowser } = require('./lib/browser');
const { applyAshbyRole } = require('./lib/ashby');
const { applyGreenhouseRole } = require('./lib/greenhouse');
const { applyLeverRole } = require('./lib/lever');

// ── Pick the role to test ────────────────────────────────────────────────────
const ROLE = {
  company: 'AiPrise',
  role_title: 'Software Engineer I (Bangalore, India)',
  title: 'Software Engineer I (Bangalore, India)',
  url: 'https://jobs.ashbyhq.com/aiprise/3763c791-a387-4078-9ca4-00cbfbf9b1a6',
  ats: 'ashby',
};

const DRY_RUN = !process.argv.includes('--live');

async function run() {
  const flat = toFlat();
  const resumePath = path.join(__dirname, '..', 'uploads', 'resume.pdf');
  if (!fs.existsSync(resumePath)) {
    console.error('No resume at uploads/resume.pdf — place your resume there first.');
    process.exit(1);
  }
  flat.resume = resumePath;
  flat.resumeFilename = path.basename(resumePath);
  const policy = buildPolicy(flat);

  console.log('\n═══════════════════════════════════════════════');
  console.log(`${DRY_RUN ? 'DRY-RUN' : '🔴 LIVE'} TEST: ${ROLE.company} — ${ROLE.title}`);
  console.log(`URL: ${ROLE.url}`);
  console.log('═══════════════════════════════════════════════\n');

  const { browser, ctx, persistent } = await connectBrowser();
  let page;
  try {
    page = await ctx.newPage();
    const applyFn = ROLE.ats === 'ashby' ? applyAshbyRole
      : ROLE.ats === 'greenhouse' ? applyGreenhouseRole
      : applyLeverRole;

    const result = await applyFn(page, ROLE, policy, {
      dryRun: DRY_RUN,
      beforeSubmit: DRY_RUN ? undefined : async () => {
        console.log('\n🔴 SUBMITTING NOW...\n');
      },
    });

    console.log('\n── RESULT ──────────────────────────────────────');
    console.log('Status    :', result.status);
    console.log('Note      :', result.note || '(none)');
    console.log('Warnings  :', result.warnings?.length ? result.warnings : '(none)');
    console.log('QA filled :', result.qa?.length || 0, 'fields');
    if (result.qa?.length) {
      for (const q of result.qa) console.log('  ·', (q.question || '').slice(0, 50).padEnd(52), '→', String(q.answer || '').slice(0, 60));
    }
    if (result.shot) console.log('Screenshot:', result.shot);
    console.log('────────────────────────────────────────────────\n');

    if (result.warnings?.length) {
      console.log('⚠️  Warnings that would block submission:');
      for (const w of result.warnings) console.log('  !', w);
    } else {
      console.log('✅ No blocking warnings — form filled cleanly.');
    }
  } finally {
    if (page) await page.close().catch(() => {});
    await closeBrowser({ browser, ctx, persistent });
  }
}

run().catch((e) => { console.error('FATAL:', e); process.exit(1); });
