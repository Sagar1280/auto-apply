// Combined job-discovery source runner. Reads config/boards.json and
// config/sources.json, runs every enabled source, and returns a unified,
// deduplicated-by-URL stream of raw jobs. Location filtering and eligibility
// are handled separately by scripts/lib/location.js.

'use strict';

const fs = require('fs');
const path = require('path');
const { fetchAshby } = require('./ashby');
const { fetchGreenhouse } = require('./greenhouse');
const { fetchLever } = require('./lever');
const { fetchRemoteOK } = require('./remoteok');
const { fetchRemotive } = require('./remotive');
const { fetchJobicy } = require('./jobicy');
const { fetchWeWorkRemotely } = require('./weworkremotely');
const { isTargetTitle } = require('../matcher');

const ROOT = path.join(__dirname, '..', '..', '..');

function loadJson(rel, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); }
  catch { return fallback; }
}

const boards = loadJson('config/boards.json', { filters: { relevant: '.*', disqualify: '^\s*$', usOnly: false }, ashby: [], greenhouse: {} });
const sourcesCfg = loadJson('config/sources.json', { sources: {}, rate_limit_ms: 1200 });
const indiaBoards = loadJson('config/india-boards.json', { ashby: {}, greenhouse: {}, lever: {} });

function enabled(name) {
  const src = sourcesCfg.sources?.[name];
  return !!src && src.enabled !== false;
}

function titlePasses(title) {
  return isTargetTitle(title);
}

/** Run one source safely (never let one source kill the whole run). */
async function safeRun(fn, label) {
  try { return await fn(); }
  catch (e) { console.error(`[source:${label}] error: ${e.message}`); return { source: label, jobs: [], error: e.message }; }
}

async function runAshby() {
  if (!enabled('ashby')) return { source: 'ashby', jobs: [] };
  const out = [];
  const allBoards = { ...Object.fromEntries((boards.ashby || []).map((s) => [s, s])), ...indiaBoards.ashby };
  for (const [slug, name] of Object.entries(allBoards)) {
    const r = await safeRun(() => fetchAshby(slug), `ashby/${slug}`);
    for (const j of r.jobs) {
      j.company = j.company || name;
      j.source = 'ashby'; j.ats = j.ats || 'ashby';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'ashby', jobs: out };
}

async function runGreenhouse() {
  if (!enabled('greenhouse')) return { source: 'greenhouse', jobs: [] };
  const out = [];
  const allBoards = { ...(boards.greenhouse || {}), ...indiaBoards.greenhouse };
  for (const [token, name] of Object.entries(allBoards)) {
    const r = await safeRun(() => fetchGreenhouse(token, name), `greenhouse/${token}`);
    for (const j of r.jobs) {
      j.source = 'greenhouse'; j.ats = j.ats || 'greenhouse';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'greenhouse', jobs: out };
}

async function runLever() {
  if (!enabled('lever')) return { source: 'lever', jobs: [] };
  const out = [];
  const indiaLever = Object.entries(indiaBoards.lever || {});
  const globalLever = (sourcesCfg.sources.lever?.boards || []).map((s) => [s, s]);
  // India boards first (canonical display name), then any global-only boards.
  // Dedupe by slug — the same board listed in both files must be fetched once.
  const seenSlugs = new Set();
  for (const [slug, name] of [...indiaLever, ...globalLever]) {
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    const r = await safeRun(() => fetchLever(slug), `lever/${slug}`);
    for (const j of r.jobs) {
      if (indiaBoards.lever?.[slug] && !j.company) j.company = name;
      j.source = 'lever'; j.ats = j.ats || 'lever';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'lever', jobs: out };
}

async function runRemoteOK() {
  if (!enabled('remoteok')) return { source: 'remoteok', jobs: [] };
  const r = await safeRun(fetchRemoteOK, 'remoteok');
  const out = [];
  for (const j of r.jobs) { j.source = 'remoteok'; j.ats = j.ats || 'remoteok'; if (titlePasses(j.role_title)) out.push(j); }
  return { source: 'remoteok', jobs: out };
}

async function runRemotive() {
  if (!enabled('remotive')) return { source: 'remotive', jobs: [] };
  const out = [];
  for (const cat of sourcesCfg.sources.remotive?.categories || []) {
    const r = await safeRun(() => fetchRemotive(cat), `remotive/${cat}`);
    for (const j of r.jobs) { j.source = 'remotive'; j.ats = j.ats || 'remotive'; if (titlePasses(j.role_title)) out.push(j); }
  }
  return { source: 'remotive', jobs: out };
}

async function runJobicy() {
  if (!enabled('jobicy')) return { source: 'jobicy', jobs: [] };
  const out = [];
  for (const kw of sourcesCfg.sources.jobicy?.keywords || []) {
    const r = await safeRun(() => fetchJobicy(kw), `jobicy/${kw}`);
    for (const j of r.jobs) { j.source = 'jobicy'; j.ats = j.ats || 'jobicy'; if (titlePasses(j.role_title)) out.push(j); }
  }
  return { source: 'jobicy', jobs: out };
}

async function runWeWorkRemotely() {
  if (!enabled('weworkremotely')) return { source: 'weworkremotely', jobs: [] };
  const r = await safeRun(fetchWeWorkRemotely, 'weworkremotely');
  const out = [];
  for (const j of r.jobs) { j.source = 'weworkremotely'; j.ats = j.ats || 'weworkremotely'; if (titlePasses(j.role_title)) out.push(j); }
  return { source: 'weworkremotely', jobs: out };
}

const RUNNERS = [runAshby, runGreenhouse, runLever, runRemoteOK, runRemotive, runJobicy, runWeWorkRemotely];

/** Search only the India-specific boards. */
async function discoverIndiaJobs() {
  const jobs = [], errors = [];
  for (const [slug, company] of Object.entries(indiaBoards.ashby || {})) {
    if (!enabled('ashby')) break;
    try {
      const r = await fetchAshby(slug);
      if (r.error) errors.push({ board: `ashby/${slug}`, error: r.error });
      for (const j of r.jobs) jobs.push({ ...j, company });
    } catch (e) { errors.push({ board: `ashby/${slug}`, error: e.message }); }
  }
  for (const [token, company] of Object.entries(indiaBoards.greenhouse || {})) {
    if (!enabled('greenhouse')) break;
    try {
      const r = await fetchGreenhouse(token, company);
      if (r.error) errors.push({ board: `greenhouse/${token}`, error: r.error });
      for (const j of r.jobs) jobs.push({ ...j, company });
    } catch (e) { errors.push({ board: `greenhouse/${token}`, error: e.message }); }
  }
  for (const [slug, company] of Object.entries(indiaBoards.lever || {})) {
    if (!enabled('lever')) break;
    try {
      const r = await fetchLever(slug);
      if (r.error) errors.push({ board: `lever/${slug}`, error: r.error });
      for (const j of r.jobs) jobs.push({ ...j, company });
    } catch (e) { errors.push({ board: `lever/${slug}`, error: e.message }); }
  }
  return { jobs, errors };
}

/** Discover jobs from all enabled sources. Returns { jobs, bySource, errors }. */
async function discoverJobs() {
  const results = await Promise.all(RUNNERS.map((fn) => fn()));
  const jobs = [], bySource = {}, errors = [];
  for (const r of results) {
    bySource[r.source] = { count: r.jobs.length, error: r.error };
    if (r.error) errors.push({ source: r.source, error: r.error });
    for (const j of r.jobs) jobs.push(j);
  }
  return { jobs, bySource, errors };
}

module.exports = { discoverJobs, discoverIndiaJobs, titlePasses, RUNNERS };
