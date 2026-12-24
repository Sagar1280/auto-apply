// Standalone daily report generator.
//
// Generates a Markdown + JSON report from the persisted application history
// (job_evaluations, applications, daily_runs tables). Can be run on any day to
// review past runs, independent of the daily agent.
//
// Usage:
//   node scripts/report.js [--date YYYY-MM-DD] [--profile-id N] [--out reports/]

'use strict';

const fs = require('fs');
const path = require('path');

const store = require('../server/lib/store');

const ROOT = path.join(__dirname, '..', '..');
const REPORT_DIR = path.join(ROOT, 'reports');

function fmtDate(d) { return new Date(d).toISOString().slice(0, 10); }

async function run() {
  const args = process.argv.slice(2);
  const dateIdx = args.indexOf('--date');
  const targetDate = dateIdx >= 0 ? args[dateIdx + 1] : null;
  const pidIdx = args.indexOf('--profile-id');
  const profileId = pidIdx >= 0 ? Number(args[pidIdx + 1]) : null;
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : REPORT_DIR;

  await store.initSchema();

  let profileName = 'default';
  if (profileId != null) {
    const p = await store.prepare('SELECT first_name, last_name FROM profiles WHERE id = ?').get(profileId);
    if (p) profileName = `${p.first_name} ${p.last_name}`;
  }

  const where = [];
  const params = [];
  if (profileId != null) { where.push('profile_id = ?'); params.push(profileId); }
  if (targetDate) { where.push('DATE(discovered_at) = ?'); params.push(targetDate); }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const evaluations = await store.prepare(`
    SELECT * FROM job_evaluations ${whereSql} ORDER BY discovered_at DESC
  `).all(...params);

  const applications = await store.prepare(`
    SELECT * FROM applications ${whereSql.replace('discovered_at', 'created_at')} ORDER BY created_at DESC
  `).all(...params);

  const runs = await store.prepare(`
    SELECT * FROM daily_runs ${whereSql.replace('discovered_at', 'run_date')} ORDER BY created_at DESC
  `).all(...params);

  const submitted = evaluations.filter((e) => e.status === 'Submitted');
  const needsReview = evaluations.filter((e) => e.status === 'Needs Review');
  const failed = evaluations.filter((e) => e.status === 'Failed');
  const rejected = evaluations.filter((e) => e.status === 'Rejected');
  const ready = evaluations.filter((e) => e.status === 'Ready');

  const lines = [];
  lines.push('# Job Application Report');
  lines.push(`Profile: ${profileName}`);
  lines.push(`Generated: ${new Date().toISOString()}`);
  if (targetDate) lines.push(`Date filter: ${targetDate}`);
  lines.push('');
  lines.push('## Summary');
  lines.push(`- Jobs evaluated: ${evaluations.length}`);
  lines.push(`- Applications submitted: ${submitted.length}`);
  lines.push(`- Ready (not yet applied): ${ready.length}`);
  lines.push(`- Needs review: ${needsReview.length}`);
  lines.push(`- Failed: ${failed.length}`);
  lines.push(`- Rejected: ${rejected.length}`);
  lines.push('');

  lines.push('## Submitted Applications');
  if (submitted.length) {
    for (const r of submitted) {
      lines.push(`- **${r.company} — ${r.role_title}** (${r.bucket}, score ${r.match_score})`);
      lines.push(`  Location: ${r.location} | URL: ${r.role_url}`);
      lines.push(`  Resume used: ${r.resume_used} | Applied: ${fmtDate(r.applied_at)}`);
    }
  } else lines.push('(none)');
  lines.push('');

  lines.push('## Needs Your Attention');
  if (needsReview.length) {
    for (const r of needsReview) {
      lines.push(`- **${r.company} — ${r.role_title}** (${r.bucket}, score ${r.match_score})`);
      lines.push(`  URL: ${r.role_url} | Reason: ${r.needs_review_reason || 'unanswered form fields'}`);
    }
  } else lines.push('(none)');
  lines.push('');

  lines.push('## Rejected Jobs');
  if (rejected.length) {
    for (const r of rejected.slice(0, 50)) {
      lines.push(`- **${r.company} — ${r.role_title}** (${r.bucket}, score ${r.match_score})`);
      lines.push(`  Reason: ${r.rejection_reason || (r.match_reasons ? r.match_reasons.slice(0, 200) : '')}`);
      lines.push(`  URL: ${r.role_url}`);
    }
    if (rejected.length > 50) lines.push(`... and ${rejected.length - 50} more`);
  } else lines.push('(none)');
  lines.push('');

  lines.push('## All Evaluations (newest first)');
  for (const e of evaluations) {
    lines.push(`- ${e.status.padEnd(13)} | ${(e.bucket || '').padEnd(13)} | score ${String(e.match_score).padStart(3)} | ${e.company} — ${e.role_title} | ${e.location} | ${e.role_url}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  const mdPath = path.join(outDir, `report-${stamp}.md`);
  const jsonPath = path.join(outDir, `report-${stamp}.json`);
  fs.writeFileSync(mdPath, lines.join('\n'), 'utf8');

  const json = {
    profile: profileName, generated: new Date().toISOString(), dateFilter: targetDate,
    counts: { evaluated: evaluations.length, submitted: submitted.length, ready: ready.length, needsReview: needsReview.length, failed: failed.length, rejected: rejected.length },
    submitted, needsReview, failed, rejected, ready,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2), 'utf8');

  console.log(`Report written: ${mdPath}`);
  console.log(`JSON: ${jsonPath}`);
}

run().catch((err) => { console.error('REPORT ERROR:', err); process.exit(1); });
