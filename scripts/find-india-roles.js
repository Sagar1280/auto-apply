// Search the configured India boards without submitting applications.
// Uses the same rule-based matcher as the daily agent: India roles only,
// target technical role families, up to 3 years experience, and at least
// 50% resume match against verified PROFILE.skills.
'use strict';
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { discoverIndiaJobs } = require('./lib/sources');
const { evaluate, minimumYears, MIN_RESUME_MATCH_PCT } = require('./lib/matcher');
const { toFlat } = require('./lib/private-profile');

async function main() {
  const flat = toFlat();
  const blockedKeys = flat.blockedCompanies || [];
  const normalizeKey = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const configured = Number(process.env.MIN_MATCH_SCORE || MIN_RESUME_MATCH_PCT);
  if (!Number.isFinite(configured) || configured < 0 || configured > 100) throw new Error('Invalid MIN_MATCH_SCORE');
  // The 50% resume-match floor cannot be lowered via env configuration.
  const minScore = Math.max(MIN_RESUME_MATCH_PCT, configured);
  const { jobs, errors } = await discoverIndiaJobs();
  const seen = new Set();
  const matches = [];
  for (const job of jobs) {
    // Skip blocked companies.
    if (blockedKeys.includes(normalizeKey(job.company))) continue;

    const result = evaluate(job);
    if (result.reject || result.bucket !== 'india' || result.score < minScore || !job.role_url || seen.has(job.role_url)) continue;
    seen.add(job.role_url);
    matches.push({ company: job.company, title: job.role_title, location: result.location,
      score: result.score, resumeMatchPct: result.resumeMatchPct,
      minimumYears: minimumYears(`${job.role_title || ''} ${job.description || ''}`), url: job.role_url, reasons: result.reasons });
  }
  matches.sort((a, b) => b.score - a.score);
  const dir = path.join(__dirname, '..', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'india-matches.json');
  fs.writeFileSync(out, JSON.stringify({ searchedAt: new Date().toISOString(), minScore, matches, errors }, null, 2));
  console.log(JSON.stringify({ matches: matches.length, minScore, errors, report: out }));
  for (const m of matches) console.log(`${m.score}% | ${m.company} | ${m.title} | ${m.location} | ${m.url}`);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
