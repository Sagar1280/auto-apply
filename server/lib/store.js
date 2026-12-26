// Persistent store: SQLite (node:sqlite, local dev) OR PostgreSQL (DATABASE_URL
// — Supabase / Neon — for scheduled CI runs where the VM is ephemeral).
//
// Public API — every caller should `await` the result (`await` on a synchronous
// SQLite value is a no-op, so identical code works for both backends):
//
//   const row = await store.prepare(sql).get(params)   // one row or undefined
//   const rows = await store.prepare(sql).all(params)   // array
//   const res = await store.prepare(sql).run(params)    // { changes, lastInsertRowid }
//   await store.exec(sql)                               // e.g. BEGIN IMMEDIATE / COMMIT
//
// SQL is written natively for the active backend ($1..$n for PostgreSQL, ? for
// SQLite). Callers pick the dialect via the `PG` flag or by checking
// `process.env.DATABASE_URL`.

'use strict';

const path = require('path');
const fs = require('fs');

let store;
let PG = false;

if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  // Rewrite SQLite-style `?` placeholders to PostgreSQL `$1`, `$2`, … so that
  // all existing queries written with `?` work transparently on both backends.
  // Skips `?` inside single-quoted string literals (e.g. 'why?') so those are
  // never mistaken for placeholders.
  function pgSql(sql) {
    let i = 0, out = '', inSingle = false;
    for (let k = 0; k < sql.length; k++) {
      const ch = sql[k];
      if (ch === "'") {
        out += ch;
        if (inSingle && sql[k + 1] === "'") { out += sql[k + 1]; k++; }
        else inSingle = !inSingle;
      } else if (ch === '?' && !inSingle) {
        out += `$${++i}`;
      } else {
        out += ch;
      }
    }
    return out;
  }

  store = {
    prepare(sql) {
      const pgQuery = pgSql(sql);
      return {
        async get(...params) {
          const r = await pool.query(pgQuery, params);
          return r.rows[0] || undefined;
        },
        async all(...params) {
          const r = await pool.query(pgQuery, params);
          return r.rows;
        },
        async run(...params) {
          const r = await pool.query(pgQuery, params);
          return {
            changes: r.rowCount,
            lastInsertRowid: r.rows[0] && r.rows[0].id,
          };
        },
      };
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
  PG = true;
} else {
  const { DatabaseSync } = require('node:sqlite');
  const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'auto_apply.db');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  store = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        get(...params) { return stmt.get(...params); },
        all(...params) { return stmt.all(...params); },
        run(...params) { return stmt.run(...params); },
      };
    },
    exec(sql) { db.exec(sql); },
    async transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(store);
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

// Canonical URL normalization (shared with server/db.js). Kept here so the daily
// script can dedup without importing the sync sqlite module.
const URL_ID_PARAMS = ['for', 'token', 'gh_jid', 'gh_jid[]', 'ashby_jid', 'jobId', 'id'];
function normalizeUrl(url) {
  if (!url) return null;
  let s = String(url).trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    const host = u.host.toLowerCase().replace(/^www\./, '');
    const p = u.pathname.replace(/\/+$/, '').toLowerCase().replace(/\/(application|apply)$/, '');
    const ids = [];
    for (const param of URL_ID_PARAMS) {
      const v = u.searchParams.get(param);
      if (v != null && v !== '') ids.push(param + '=' + v);
    }
    ids.sort();
    return ids.length ? host + p + '?' + ids.join('&') : host + p;
  } catch {
    return null;
  }
}
function normalizeKey(s) { return (s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

store.normalizeUrl = normalizeUrl;
store.normalizeKey = normalizeKey;
store.PG = PG;

// ── Schema ──────────────────────────────────────────────────────────────────
// Single source of truth for DDL. Both backends run the same logical schema;
// column types differ slightly (SERIAL vs INTEGER AUTOINCREMENT, TEXT is fine
// on both, JSONB vs TEXT for JSON blobs).

const placeholder = PG ? '$1' : '?';

const SCHEMA_SQLITE = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    first_name TEXT NOT NULL, last_name TEXT NOT NULL, preferred_name TEXT,
    email TEXT NOT NULL, phone TEXT,
    linkedin TEXT, github TEXT, website TEXT,
    city TEXT, state TEXT, country TEXT DEFAULT 'India', zip TEXT, address_line1 TEXT,
    currently_employed INTEGER DEFAULT 0, current_employer TEXT, current_title TEXT, years_of_experience TEXT,
    school TEXT, degree TEXT, discipline TEXT, edu_start_year TEXT, edu_end_year TEXT,
    work_authorized INTEGER, needs_sponsorship INTEGER, visa_status TEXT, sponsorship_note TEXT,
    is_student INTEGER DEFAULT 0, over_18 INTEGER DEFAULT 1, willing_to_relocate INTEGER DEFAULT 1,
    no_noncompete INTEGER DEFAULT 1, clean_record INTEGER,
    background TEXT, positioning TEXT, desired_compensation TEXT,
    start_availability TEXT DEFAULT 'Immediately', how_heard TEXT,
    resume_path TEXT, resume_filename TEXT, resume_uploaded_at DATETIME,
    intake_completed_at DATETIME, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS company_alias (raw_key TEXT PRIMARY KEY, canonical_key TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS job_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company TEXT NOT NULL, role_title TEXT NOT NULL, role_url TEXT,
    company_key TEXT NOT NULL, role_key TEXT NOT NULL, role_url_key TEXT, ats TEXT,
    priority INTEGER DEFAULT 0, status TEXT DEFAULT 'pending',
    claimed_by TEXT, claimed_at DATETIME, claim_token TEXT, submitted_at DATETIME,
    completed_at DATETIME, skip_class TEXT, reopen_after DATETIME, error TEXT, notes TEXT, qa_json TEXT,
    bucket TEXT, location TEXT, salary TEXT, match_score INTEGER, match_reasons TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_job_queue_unique_key ON job_queue(profile_id, company_key, role_key);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_job_queue_unique_url ON job_queue(profile_id, role_url_key) WHERE role_url_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company TEXT NOT NULL, role_title TEXT NOT NULL, role_url TEXT,
    company_key TEXT NOT NULL, role_key TEXT NOT NULL, role_url_key TEXT, ats TEXT,
    status TEXT DEFAULT 'Applied', bucket TEXT, location TEXT, salary TEXT, match_score INTEGER,
    resume_used TEXT, confirmation TEXT, notes TEXT, qa_json TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_unique_key ON applications(profile_id, company_key, role_key);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_unique_url ON applications(profile_id, role_url_key) WHERE role_url_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS job_evaluations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company TEXT NOT NULL, role_title TEXT NOT NULL, role_url TEXT,
    company_key TEXT NOT NULL, role_key TEXT NOT NULL, role_url_key TEXT, ats TEXT,
    bucket TEXT NOT NULL CHECK (bucket IN ('india','international','ineligible')),
    location TEXT, salary TEXT, match_score INTEGER NOT NULL, match_reasons TEXT,
    status TEXT DEFAULT 'Discovered' CHECK (status IN ('Discovered','Evaluated','Rejected','Ready','Submitted','Failed','Needs Review')),
    description TEXT, tailored_resume_path TEXT, resume_used TEXT,
    applied_at DATETIME, submitted_at DATETIME, application_id INTEGER REFERENCES applications(id),
    rejection_reason TEXT, needs_review_reason TEXT,
    discovered_at DATETIME DEFAULT CURRENT_TIMESTAMP, evaluated_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_evaluations_unique_key ON job_evaluations(profile_id, company_key, role_key);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_evaluations_unique_url ON job_evaluations(profile_id, role_url_key) WHERE role_url_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS daily_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    run_date DATE NOT NULL, india_submitted INTEGER DEFAULT 0, international_submitted INTEGER DEFAULT 0,
    india_discovered INTEGER DEFAULT 0, international_discovered INTEGER DEFAULT 0,
    status TEXT DEFAULT 'completed', report_path TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(profile_id, run_date)
  );
  CREATE TABLE IF NOT EXISTS company_policy (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company_key TEXT NOT NULL, policy TEXT NOT NULL CHECK (policy IN ('blocked','cooldown')),
    reopen_after DATETIME, reason TEXT,
    PRIMARY KEY (profile_id, company_key)
  );
  CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT);
`;

const SCHEMA_PG = `
  CREATE TABLE IF NOT EXISTS profiles (
    id SERIAL PRIMARY KEY,
    first_name TEXT NOT NULL, last_name TEXT NOT NULL, preferred_name TEXT,
    email TEXT NOT NULL, phone TEXT,
    linkedin TEXT, github TEXT, website TEXT,
    city TEXT, state TEXT, country TEXT DEFAULT 'India', zip TEXT, address_line1 TEXT,
    currently_employed INTEGER DEFAULT 0, current_employer TEXT, current_title TEXT, years_of_experience TEXT,
    school TEXT, degree TEXT, discipline TEXT, edu_start_year TEXT, edu_end_year TEXT,
    work_authorized INTEGER, needs_sponsorship INTEGER, visa_status TEXT, sponsorship_note TEXT,
    is_student INTEGER DEFAULT 0, over_18 INTEGER DEFAULT 1, willing_to_relocate INTEGER DEFAULT 1,
    no_noncompete INTEGER DEFAULT 1, clean_record INTEGER,
    background TEXT, positioning TEXT, desired_compensation TEXT,
    start_availability TEXT DEFAULT 'Immediately', how_heard TEXT,
    resume_path TEXT, resume_filename TEXT, resume_uploaded_at TIMESTAMP,
    intake_completed_at TIMESTAMP, created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS company_alias (raw_key TEXT PRIMARY KEY, canonical_key TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS job_queue (
    id SERIAL PRIMARY KEY, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company TEXT NOT NULL, role_title TEXT NOT NULL, role_url TEXT,
    company_key TEXT NOT NULL, role_key TEXT NOT NULL, role_url_key TEXT, ats TEXT,
    priority INTEGER DEFAULT 0, status TEXT DEFAULT 'pending',
    claimed_by TEXT, claimed_at TIMESTAMP, claim_token TEXT, submitted_at TIMESTAMP,
    completed_at TIMESTAMP, skip_class TEXT, reopen_after TIMESTAMP, error TEXT, notes TEXT, qa_json TEXT,
    bucket TEXT, location TEXT, salary TEXT, match_score INTEGER, match_reasons TEXT,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_job_queue_unique_key ON job_queue(profile_id, company_key, role_key);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_job_queue_unique_url ON job_queue(profile_id, role_url_key) WHERE role_url_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS applications (
    id SERIAL PRIMARY KEY, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company TEXT NOT NULL, role_title TEXT NOT NULL, role_url TEXT,
    company_key TEXT NOT NULL, role_key TEXT NOT NULL, role_url_key TEXT, ats TEXT,
    status TEXT DEFAULT 'Applied', bucket TEXT, location TEXT, salary TEXT, match_score INTEGER,
    resume_used TEXT, confirmation TEXT, notes TEXT, qa_json TEXT, created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_unique_key ON applications(profile_id, company_key, role_key);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_unique_url ON applications(profile_id, role_url_key) WHERE role_url_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS job_evaluations (
    id SERIAL PRIMARY KEY, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company TEXT NOT NULL, role_title TEXT NOT NULL, role_url TEXT,
    company_key TEXT NOT NULL, role_key TEXT NOT NULL, role_url_key TEXT, ats TEXT,
    bucket TEXT NOT NULL CHECK (bucket IN ('india','international','ineligible')),
    location TEXT, salary TEXT, match_score INTEGER NOT NULL, match_reasons TEXT,
    status TEXT DEFAULT 'Discovered' CHECK (status IN ('Discovered','Evaluated','Rejected','Ready','Submitted','Failed','Needs Review')),
    description TEXT, tailored_resume_path TEXT, resume_used TEXT,
    applied_at TIMESTAMP, submitted_at TIMESTAMP, application_id INTEGER REFERENCES applications(id),
    rejection_reason TEXT, needs_review_reason TEXT,
    discovered_at TIMESTAMP DEFAULT NOW(), evaluated_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_evaluations_unique_key ON job_evaluations(profile_id, company_key, role_key);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_evaluations_unique_url ON job_evaluations(profile_id, role_url_key) WHERE role_url_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS daily_runs (
    id SERIAL PRIMARY KEY, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    run_date DATE NOT NULL, india_submitted INTEGER DEFAULT 0, international_submitted INTEGER DEFAULT 0,
    india_discovered INTEGER DEFAULT 0, international_discovered INTEGER DEFAULT 0,
    status TEXT DEFAULT 'completed', report_path TEXT, created_at TIMESTAMP DEFAULT NOW(),
    UNIQUE(profile_id, run_date)
  );
  CREATE TABLE IF NOT EXISTS company_policy (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    company_key TEXT NOT NULL, policy TEXT NOT NULL CHECK (policy IN ('blocked','cooldown')),
    reopen_after TIMESTAMP, reason TEXT,
    PRIMARY KEY (profile_id, company_key)
  );
  CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT);
`;

// Columns added after the first release. `CREATE TABLE IF NOT EXISTS` does not
// touch an existing table, so older SQLite/PostgreSQL databases (created by
// server/db.js or an earlier commit) need explicit ADD COLUMN migrations.
const COLUMN_MIGRATIONS = [
  ['profiles', 'preferred_name', 'TEXT'],
  ['profiles', 'website', 'TEXT'],
  ['profiles', 'address_line1', 'TEXT'],
  ['profiles', 'background', 'TEXT'],
  ['profiles', 'positioning', 'TEXT'],
  ['profiles', 'desired_compensation', 'TEXT'],
  ['profiles', 'start_availability', 'TEXT'],
  ['profiles', 'how_heard', 'TEXT'],
  ['applications', 'ats', 'TEXT'],
  ['applications', 'bucket', 'TEXT'],
  ['applications', 'location', 'TEXT'],
  ['applications', 'salary', 'TEXT'],
  ['applications', 'match_score', 'INTEGER'],
  ['applications', 'resume_used', 'TEXT'],
  ['applications', 'confirmation', 'TEXT'],
  ['job_evaluations', 'match_reasons', 'TEXT'],
  ['job_evaluations', 'description', 'TEXT'],
  ['job_evaluations', 'tailored_resume_path', 'TEXT'],
  ['job_evaluations', 'resume_used', 'TEXT'],
  ['job_evaluations', 'applied_at', 'TIMESTAMP'],
  ['job_evaluations', 'submitted_at', 'TIMESTAMP'],
  ['job_evaluations', 'application_id', 'INTEGER'],
  ['job_evaluations', 'rejection_reason', 'TEXT'],
  ['job_evaluations', 'needs_review_reason', 'TEXT'],
  ['job_evaluations', 'evaluated_at', 'TIMESTAMP'],
];

async function ensureColumns() {
  if (PG) {
    for (const [table, col, type] of COLUMN_MIGRATIONS) {
      await store.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    }
    return;
  }
  const existing = {};
  for (const [table, col, type] of COLUMN_MIGRATIONS) {
    if (!existing[table]) {
      existing[table] = new Set(store.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
    }
    if (!existing[table].has(col)) {
      store.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
  }
}

async function initSchema() {
  const sql = PG ? SCHEMA_PG : SCHEMA_SQLITE;
  // SQLite: multiple statements separated by ;. PostgreSQL: run statement by
  // statement (pg doesn't allow multiple in one query by default).
  if (PG) {
    const stmts = sql.split(';').map((s) => s.trim()).filter(Boolean);
    for (const s of stmts) await store.exec(s);
  } else {
    store.exec(sql);
  }
  await ensureColumns();
  // Seed company aliases.
  const SEED_ALIASES = [
    ['sierraai','sierra'],['blandai','bland'],['mistralai','mistral'],['modallabs','modal'],
    ['axiomco','axiom'],['convexdev','convex'],['perplexityai','perplexity'],['togetherai','together'],
  ];
  if (PG) {
    const pin = store.prepare('INSERT INTO company_alias (raw_key, canonical_key) VALUES ($1, $2) ON CONFLICT (raw_key) DO NOTHING');
    for (const [raw, canon] of SEED_ALIASES) await pin.run(raw, canon);
  } else {
    const ins = store.prepare('INSERT OR IGNORE INTO company_alias (raw_key, canonical_key) VALUES (?, ?)');
    for (const [raw, canon] of SEED_ALIASES) ins.run(raw, canon);
  }
}

// Backend-agnostic date helpers (SQLite: datetime('now')/date('now'); PostgreSQL: NOW()/CURRENT_DATE).
store.sqlNow = PG ? "NOW()" : "datetime('now')";
store.sqlToday = PG ? "CURRENT_DATE" : "date('now')";
store.sqlIntervalDay = PG ? "INTERVAL '1 day'" : "-1 day";

store.initSchema = initSchema;

module.exports = store;
