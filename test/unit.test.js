// Unit tests for the new autonomous-agent modules:
//   job matching, location classification, duplicate detection, application
//   tracking. These run against the local SQLite store (no network, no API key).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { evaluate } = require('../scripts/lib/matcher');
const { classifyLocation } = require('../scripts/lib/location');
const store = require('../server/lib/store');

let tmpDir;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-unit-'));
  process.env.DB_PATH = path.join(tmpDir, 'unit.db');
  await store.initSchema();
});

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
});

function job(overrides = {}) {
  return {
    role_title: 'Software Engineer',
    company: 'Acme',
    location: 'Bengaluru, India',
    description: 'Java, JavaScript. Entry level. 0-1 years experience.',
    ...overrides,
  };
}

// ── Job matching ──────────────────────────────────────────────────────────

test('matcher: relevant junior role scores above 70', () => {
  const r = evaluate(job());
  assert.ok(r.score >= 70, `expected >=70, got ${r.score}`);
  assert.equal(r.reject, false);
  assert.equal(r.bucket, 'india');
});

test('matcher: senior role is rejected', () => {
  const r = evaluate(job({ role_title: 'Senior Software Engineer', description: '8+ years experience required.' }));
  assert.equal(r.reject, true);
  assert.equal(r.score, 0);
  assert.ok(/senior/i.test((r.rejectReason || '') || (r.reasons || []).join(' ')));
});

test('matcher: experience minimum 3+ years is rejected', () => {
  const r = evaluate(job({ description: 'Minimum of 3 years of experience required.' }));
  assert.equal(r.reject, true);
  assert.equal(r.score, 0);
});

test('matcher: US-only work authorization is rejected', () => {
  const r = evaluate(job({ location: 'San Francisco, US', description: 'Must be authorized to work in the US.' }));
  assert.equal(r.reject, true);
  assert.equal(r.bucket, 'ineligible');
});

test('matcher: worldwide remote open to India is international and eligible', () => {
  const r = evaluate(job({
    location: 'Remote Worldwide',
    description: 'Java, JavaScript, Node.js, Playwright automation, REST APIs. Open to applicants from India. Entry level.',
  }));
  assert.equal(r.reject, false);
  assert.equal(r.bucket, 'international');
  assert.ok(r.score >= 70, `expected >=70, got ${r.score}`);
});

test('matcher: undisclosed salary is not penalized', () => {
  const withSalary = evaluate(job({ description: 'Java backend. Salary ₹20 LPA.' }));
  const without = evaluate(job());
  assert.ok(without.score >= withSalary.score - 5, 'undisclosed salary should not be heavily penalized');
});

// ── Location classification ───────────────────────────────────────────────

test('location: Indian city → india bucket', () => {
  const c = classifyLocation({ location: 'Hyderabad, India', role_title: 'Software Engineer' });
  assert.equal(c.bucket, 'india');
  assert.equal(c.eligible, true);
});

test('location: remote worldwide open to India → international', () => {
  const c = classifyLocation({
    location: 'Remote Worldwide',
    role_title: 'Software Engineer',
    description: 'Open to applicants from India.',
  });
  assert.equal(c.bucket, 'international');
  assert.equal(c.eligible, true);
});

test('location: remote US → ineligible', () => {
  const c = classifyLocation({ location: 'Remote US', role_title: 'Software Engineer' });
  assert.equal(c.bucket, 'ineligible');
  assert.equal(c.eligible, false);
});

test('location: Berlin onsite no India signal → ineligible', () => {
  const c = classifyLocation({
    location: 'Berlin, Germany',
    role_title: 'Backend Developer',
    description: 'Onsite role.',
  });
  assert.equal(c.bucket, 'ineligible');
  assert.equal(c.eligible, false);
});

test('location: remote India → india bucket', () => {
  const c = classifyLocation({ location: 'Remote India', role_title: 'Software Engineer' });
  assert.equal(c.bucket, 'india');
  assert.equal(c.eligible, true);
});

// ── Duplicate detection / normalization ───────────────────────────────────

test('store: normalizeUrl canonicalizes Ashby URLs', () => {
  const a = store.normalizeUrl('https://jobs.ashbyhq.com/Acme/abc-123/application');
  const b = store.normalizeUrl('http://jobs.ashbyhq.com/acme/abc-123');
  assert.equal(a, b);
});

test('store: normalizeUrl keeps identifying query params', () => {
  const a = store.normalizeUrl('https://boards.greenhouse.io/acme/jobs/1?gh_jid=123');
  const b = store.normalizeUrl('https://boards.greenhouse.io/acme/jobs/1?gh_jid=456');
  assert.notEqual(a, b);
});

test('store: normalizeKey lowercases and strips non-alphanum', () => {
  assert.equal(store.normalizeKey('Software  Engineer!'), 'softwareengineer');
  assert.equal(store.normalizeKey('QA Automation'), 'qaautomation');
});

// ── Application tracking (via store) ──────────────────────────────────────

test('store: insert + dedup prevents duplicate applications', async () => {
  const profile = await store.prepare('INSERT INTO profiles (first_name,last_name,email,work_authorized,needs_sponsorship,visa_status,resume_path) VALUES (?,?,?,?,?,?,?)').run('T','U','t@e.com',1,1,'other','/tmp/r.pdf');
  const pid = profile.lastInsertRowid;

  const a1 = await store.prepare(`INSERT INTO applications (profile_id,company,role_title,company_key,role_key,role_url,role_url_key,status) VALUES (?,?,?,?,?,?,?,'Applied')`)
    .run(pid, 'Acme', 'Software Engineer', 'acme', 'softwareengineer', 'https://acme.com/apply/1', store.normalizeUrl('https://acme.com/apply/1'));
  const id1 = a1.lastInsertRowid;
  assert.ok(id1);

  // Duplicate by (company_key, role_key) → blocked by UNIQUE index.
  let threw = false;
  try {
    await store.prepare(`INSERT INTO applications (profile_id,company,role_title,company_key,role_key,role_url,role_url_key,status) VALUES (?,?,?,?,?,?,?,'Applied')`)
      .run(pid, 'Acme', 'Software  Engineer!', 'acme', 'softwareengineer', 'https://acme.com/apply/2', store.normalizeUrl('https://acme.com/apply/2'));
  } catch (e) { threw = true; }
  assert.equal(threw, true, 'duplicate application should be blocked');

  // Same job different profile → allowed.
  const profile2 = await store.prepare('INSERT INTO profiles (first_name,last_name,email,work_authorized,needs_sponsorship,visa_status,resume_path) VALUES (?,?,?,?,?,?,?)').run('T2','U2','t2@e.com',1,1,'other','/tmp/r.pdf');
  const pid2 = profile2.lastInsertRowid;
  const a2 = await store.prepare(`INSERT INTO applications (profile_id,company,role_title,company_key,role_key,role_url,role_url_key,status) VALUES (?,?,?,?,?,?,?,'Applied')`)
    .run(pid2, 'Acme', 'Software Engineer', 'acme', 'softwareengineer', 'https://acme.com/apply/1', store.normalizeUrl('https://acme.com/apply/1'));
  assert.ok(a2.lastInsertRowid);

  const rows = await store.prepare('SELECT COUNT(*) AS n FROM applications WHERE profile_id = ?').get(pid);
  assert.equal(rows.n, 1, 'profile should have exactly 1 application');
});
