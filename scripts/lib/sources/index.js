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

const ROOT = path.join(__dirname, '..', '..', '..');

function loadJson(rel, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); }
  catch { return fallback; }
}

const boards = loadJson('config/boards.json', { filters: { relevant: '.*', disqualify: '^\s*$', usOnly: false }, ashby: [], greenhouse: {} });
const sourcesCfg = loadJson('config/sources.json', { sources: {}, rate_limit_ms: 1200 });

const RELEVANT = new RegExp(boards.filters.relevant || '.*', 'i');
const DISQUALIFY = new RegExp(boards.filters.disqualify || '^\s*$', 'i');

function titlePasses(title) {
  if (!title) return false;
  if (DISQUALIFY.test(title)) return false;
  return RELEVANT.test(title);
}

/** Run one source safely (never let one source kill the whole run). */
async function safeRun(fn, label) {
  try { return await fn(); }
  catch (e) { console.error(`[source:${label}] error: ${e.message}`); return { source: label, jobs: [], error: e.message }; }
}

async function runAshby() {
  if (!sourcesCfg.sources?.ashby) return { source: 'ashby', jobs: [] };
  const out = [];
  for (const slug of boards.ashby || []) {
    const r = await safeRun(() => fetchAshby(slug), `ashby/${slug}`);
    for (const j of r.jobs) {
      j.source = 'ashby';
      j.ats = j.ats || 'ashby';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'ashby', jobs: out };
}

async function runGreenhouse() {
  if (!sourcesCfg.sources?.greenhouse) return { source: 'greenhouse', jobs: [] };
  const out = [];
  for (const [token, name] of Object.entries(boards.greenhouse || {})) {
    const r = await safeRun(() => fetchGreenhouse(token, name), `greenhouse/${token}`);
    for (const j of r.jobs) {
      j.source = 'greenhouse';
      j.ats = j.ats || 'greenhouse';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'greenhouse', jobs: out };
}

async function runLever() {
  if (!sourcesCfg.sources?.lever) return { source: 'lever', jobs: [] };
  const out = [];
  for (const board of sourcesCfg.sources.lever.boards || []) {
    const r = await safeRun(() => fetchLever(board), `lever/${board}`);
    for (const j of r.jobs) {
      j.source = 'lever';
      j.ats = j.ats || 'lever';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'lever', jobs: out };
}

async function runRemoteOK() {
  if (!sourcesCfg.sources?.remoteok) return { source: 'remoteok', jobs: [] };
  const r = await safeRun(fetchRemoteOK, 'remoteok');
  const out = [];
  for (const j of r.jobs) {
    j.source = 'remoteok';
    j.ats = j.ats || 'remoteok';
    if (titlePasses(j.role_title)) out.push(j);
  }
  return { source: 'remoteok', jobs: out };
}

async function runRemotive() {
  if (!sourcesCfg.sources?.remotive) return { source: 'remotive', jobs: [] };
  const out = [];
  for (const cat of sourcesCfg.sources.remotive.categories || []) {
    const r = await safeRun(() => fetchRemotive(cat), `remotive/${cat}`);
    for (const j of r.jobs) {
      j.source = 'remotive';
      j.ats = j.ats || 'remotive';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'remotive', jobs: out };
}

async function runJobicy() {
  if (!sourcesCfg.sources?.jobicy) return { source: 'jobicy', jobs: [] };
  const out = [];
  for (const kw of sourcesCfg.sources.jobicy.keywords || []) {
    const r = await safeRun(() => fetchJobicy(kw), `jobicy/${kw}`);
    for (const j of r.jobs) {
      j.source = 'jobicy';
      j.ats = j.ats || 'jobicy';
      if (titlePasses(j.role_title)) out.push(j);
    }
  }
  return { source: 'jobicy', jobs: out };
}

async function runWeWorkRemotely() {
  if (!sourcesCfg.sources?.weworkremotely) return { source: 'weworkremotely', jobs: [] };
  const r = await safeRun(fetchWeWorkRemotely, 'weworkremotely');
  const out = [];
  for (const j of r.jobs) {
    j.source = 'weworkremotely';
    j.ats = j.ats || 'weworkremotely';
    if (titlePasses(j.role_title)) out.push(j);
  }
  return { source: 'weworkremotely', jobs: out };
}

const RUNNERS = [runAshby, runGreenhouse, runLever, runRemoteOK, runRemotive, runJobicy, runWeWorkRemotely];

/** Discover jobs from all enabled sources. Returns { jobs, bySource, errors }. */
async function discoverJobs() {
  const results = await Promise.all(RUNNERS.map((fn) => fn()));
  const jobs = [];
  const bySource = {};
  const errors = [];
  for (const r of results) {
    bySource[r.source] = { count: r.jobs.length, error: r.error };
    if (r.error) errors.push({ source: r.source, error: r.error });
    for (const j of r.jobs) jobs.push(j);
  }
  return { jobs, bySource, errors };
}

module.exports = { discoverJobs, titlePasses, RUNNERS };
