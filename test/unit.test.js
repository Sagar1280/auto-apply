// Unit tests for the new autonomous-agent modules:
//   job matching, location classification, duplicate detection, application
//   tracking. These run against a throwaway SQLite DB (no network, no API key).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point the store at a throwaway file BEFORE requiring it: server/lib/store.js
// reads DB_PATH when it is first loaded. Setting DB_PATH inside before() was
// too late — every `npm test` run was inserting test profiles/applications
// into the real local DB (server/data/auto_apply.db).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-unit-'));
process.env.DB_PATH = path.join(tmpDir, 'unit.db');

const { evaluate, isTargetTitle, resumeMatch } = require('../scripts/lib/matcher');
const { classifyLocation } = require('../scripts/lib/location');
const store = require('../server/lib/store');

before(async () => {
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

test('matcher: allows roles requiring up to 3 years and rejects >3 years', () => {
  for (const description of [
    'Java, JavaScript. Minimum of 3 years of experience required.',
    'Java, JavaScript. 3-5 years of Java experience required.',
    'Java, JavaScript. 3+ years required.',
  ]) {
    const r = evaluate(job({ description }));
    assert.equal(r.reject, false, description);
    assert.ok(r.score >= 50, description);
  }
  for (const description of [
    'Java, JavaScript. Minimum of 4 years of experience required.',
    'Java, JavaScript. 4+ years required.',
    'Java, JavaScript. 4-6 years of Java experience required.',
    'Java, JavaScript. More than 3 years of experience required.',
  ]) {
    const r = evaluate(job({ description }));
    assert.equal(r.reject, true, description);
    assert.equal(r.score, 0, description);
    assert.equal(r.rejectReason, 'experience_minimum', description);
  }
});

test('matcher: accepts relevant fresher through three-year roles and excludes advanced levels', () => {
  for (const description of [
    '0-2 years of Java experience',
    'Minimum of 1 year of Java experience',
    '2+ years with Java and Spring Boot',
    '3-5 years of Java experience required',
  ]) {
    const r = evaluate(job({ description }));
    assert.equal(r.reject, false, description);
    assert.ok(r.score >= 50, description);
  }
  for (const role_title of ['Senior Software Engineer', 'Staff Java Developer', 'SDE III', 'Software Engineer IV', 'Engineering Manager', 'Software Engineer (Mid Level)']) {
    assert.equal(evaluate(job({ role_title })).reject, true, role_title);
  }
  assert.equal(evaluate(job({ role_title: 'Recruiter' })).reject, true);
});

test('matcher: covers target engineering roles and excludes leadership, unrelated families, frontend and manual QA', () => {
  // Should PASS (default fixture has verified Java/JavaScript skills)
  for (const role_title of ['Java Developer', 'Backend Engineer', 'Full Stack Developer',
    'QA Automation Engineer', 'SDET', 'AI Automation Engineer', 'Applied AI Engineer',
    'AI/ML Engineer', 'Cloud Engineer', 'Software Test Engineer', 'DevOps Engineer', 'Platform Engineer',
    'Node.js Developer', 'AI Engineer', 'SDE-1', 'SDE 2', 'Software Engineer',
    'QA Engineer - Automation', 'QA Engineer (Automation)',
    'Automation QA Engineer', 'Automation Test Engineer', 'QA Tester - Automation',
    'Automated QA Engineer']) {
    assert.equal(evaluate(job({ role_title })).reject, false, `should accept: ${role_title}`);
    assert.equal(isTargetTitle(role_title), true, `title prefilter should accept: ${role_title}`);
  }
  // Should REJECT
  for (const role_title of ['Frontend Engineer', 'React Developer', 'UI Developer',
    'Quality Assurance Analyst', 'Manual Tester', 'QA Analyst',
    'QA Engineer', 'QA Engineer – Platform – India', 'SDET- QA Engineer',
    'Product Manager', 'Technical Program Manager', 'Product Lead',
    'Product Owner, Technical - AI Finance', 'Engineering Manager', 'Software Architect',
    'Data Engineer', 'Integration Engineer', 'Product Engineer', 'Developer Productivity Engineer']) {
    assert.equal(evaluate(job({ role_title })).reject, true, `should reject: ${role_title}`);
    assert.equal(isTargetTitle(role_title), false, `title prefilter should reject: ${role_title}`);
  }
  assert.equal(evaluate(job({ role_title: 'Frontend Engineer' })).rejectReason, 'frontend_only');
  assert.equal(evaluate(job({ role_title: 'QA Engineer' })).rejectReason, 'qa_role_excluded');
  assert.equal(evaluate(job({ role_title: 'SDET- QA Engineer' })).rejectReason, 'qa_role_excluded');
});

test('matcher: resume-match gate requires >=50% of recognized skill families (no blind apply)', () => {
  // No recognized skill families → fail closed, never blindly apply.
  const zeroSkills = evaluate(job({ role_title: 'SDE-1', description: 'Build internal tools and coordinate with the team.' }));
  assert.equal(zeroSkills.reject, true);
  assert.equal(zeroSkills.rejectReason, 'resume_match_below_threshold');
  assert.equal(zeroSkills.score, 0);
  assert.equal(zeroSkills.resumeMatchPct, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(zeroSkills, 'blindApply'), false);
  assert.equal(zeroSkills.reasons.some((r) => /blind apply/i.test(r)), false);

  // Exactly 50% (1 matched family out of 2) passes.
  const half = evaluate(job({ role_title: 'SDE-1', description: 'Java and AWS. 0-2 years.' }));
  assert.equal(half.reject, false);
  assert.equal(half.score, 50);
  assert.equal(half.resumeMatchPct, 50);
  assert.deepEqual(half.resumeMatch.matched, ['java']);
  assert.deepEqual(half.resumeMatch.missing, ['cloud']);
  assert.equal(Object.prototype.hasOwnProperty.call(half, 'blindApply'), false);

  // Below 50% (1 of 3 = 33%) is rejected even for a target India title.
  const third = evaluate(job({ role_title: 'SDE-1', description: 'Java, AWS and Docker. 0-2 years.' }));
  assert.equal(third.reject, true);
  assert.equal(third.score, 33);
  assert.equal(third.rejectReason, 'resume_match_below_threshold');
  assert.equal(third.bucket, 'india');

  // Target family titles are recognized, but still need >=50% verified match.
  for (const role_title of [
    'SDE-1', 'SDE 1', 'SDE1', 'SDE-I', 'SDE-2', 'SDE 2', 'SDE2', 'SDE-II',
    'AI/ML Engineer', 'Artificial Intelligence Engineer', 'AI Engineer',
    'Automation Engineer', 'AI & Automation Engineer', 'QA Automation Engineer',
    'Software Developer', 'Junior Software Developer', 'Java Spring Boot Developer',
    'Backend Developer', 'Cloud Engineer', 'SDET',
  ]) {
    const r = evaluate(job({ role_title, description: 'Java, JavaScript. Entry level. 0-1 years.' }));
    assert.equal(r.reject, false, `should pass resume match: ${role_title}`);
    assert.equal(r.bucket, 'india', `India bucket: ${role_title}`);
    assert.ok(r.score >= 50, `score gate: ${role_title}`);
    assert.equal(isTargetTitle(role_title), true, `title prefilter: ${role_title}`);
  }
});

test('matcher: skill families group aliases and alternatives so each counts once', () => {
  const cloudOnly = resumeMatch('AWS, GCP, or Azure');
  assert.equal(cloudOnly.total, 1);
  assert.equal(cloudOnly.pct, 0);
  assert.deepEqual(cloudOnly.missing, ['cloud']);

  const mixed = resumeMatch('AWS, GCP, or Azure. Java required.');
  assert.equal(mixed.total, 2);
  assert.equal(mixed.matched.length, 1);
  assert.equal(mixed.pct, 50);
  assert.deepEqual(mixed.matched, ['java']);

  const sqlAliases = resumeMatch('MySQL, PostgreSQL, SQLite and SQL');
  assert.equal(sqlAliases.total, 1);
  assert.equal(sqlAliases.pct, 100);
  assert.deepEqual(sqlAliases.matched, ['sql']);

  const aiAliases = resumeMatch('LLMs, Large Language Models, RAG, retrieval-augmented generation, LangChain');
  assert.equal(aiAliases.total, 3);
  assert.equal(aiAliases.pct, 100);
  assert.deepEqual(aiAliases.matched, ['llm', 'rag', 'langchain']);

  const none = resumeMatch('Build internal tools and coordinate with the team.');
  assert.deepEqual(none, { pct: 0, matched: [], missing: [], total: 0 });
});

test('matcher: rejects senior/advanced/leadership, >3 years, non-India, frontend-only and manual QA', () => {
  for (const role_title of [
    'SDE-3', 'SDE-III', 'SDE3', 'SWE-3', 'Software Engineer III',
    'Senior SDE-2', 'Lead AI Engineer', 'Engineering Manager', 'Software Architect',
    'Product Manager', 'Technical Program Manager', 'Product Lead',
    'Group Product Manager – Ads Intelligence Platform (ML)',
    'Associate Product Manager / Product Manager ', 'Product Owner, Technical - AI Finance',
  ]) {
    assert.equal(evaluate(job({ role_title })).reject, true, `should reject level: ${role_title}`);
    assert.equal(isTargetTitle(role_title), false, `title prefilter should reject: ${role_title}`);
  }
  for (const role_title of ['SDE-1', 'SDE-2', 'AI Automation Engineer', 'Software Engineer', 'Automation Engineer']) {
    const tooManyYears = evaluate(job({ role_title, description: 'Requires 4+ years of experience with Java.' }));
    assert.equal(tooManyYears.reject, true, `>3 years should reject: ${role_title}`);
    assert.equal(tooManyYears.rejectReason, 'experience_minimum', role_title);

    const threeYears = evaluate(job({ role_title, description: 'Java, JavaScript. Requires 3+ years of experience.' }));
    assert.equal(threeYears.reject, false, `3 years should pass: ${role_title}`);
    assert.equal(threeYears.score, 100, role_title);

    const abroad = evaluate(job({ role_title, location: 'London, United Kingdom', description: 'Onsite role.' }));
    assert.equal(abroad.reject, true, `non-India should reject: ${role_title}`);
    assert.equal(abroad.bucket, 'ineligible', role_title);
  }
  for (const role_title of [
    'Frontend Engineer', 'React Developer', 'UI Developer', 'Manual Tester',
    'Quality Assurance Analyst', 'QA Analyst', 'QA Engineer', 'SDET- QA Engineer',
    'Software Engineer I, Frontend (Bangalore, India)', 'Software Engineer II, Frontend',
    'Software Engineer (Frontend)', 'Frontend Software Engineer', 'Software Engineer, UI',
    'Frontend Engineer - Capital One', 'Frontend Engineer, Rapid Prototyping',
  ]) {
    assert.equal(evaluate(job({ role_title })).reject, true, `should reject out-of-scope role: ${role_title}`);
    assert.equal(isTargetTitle(role_title), false, `title prefilter should reject: ${role_title}`);
  }
  // Full-stack/backend titles that mention frontend as a secondary skill stay eligible.
  for (const role_title of ['Full Stack Engineer (React/Node)', 'Backend Engineer (React/AWS)', 'Software Engineer, Backend/UI']) {
    assert.equal(evaluate(job({ role_title })).reject, false, `should accept combined role: ${role_title}`);
  }
});

test('matcher: new-grad years in titles are not mistaken for advanced levels', () => {
  for (const role_title of [
    'Software Engineer - 2024 Grad', 'Software Engineer, 2025 New Grad',
    'SDE-1 (2026 Batch)', 'Graduate Software Engineer 2026',
  ]) {
    const r = evaluate(job({ role_title, description: 'Java, JavaScript. Entry level. 0-1 years experience.' }));
    assert.equal(r.reject, false, `should accept: ${role_title}`);
    assert.ok(r.score >= 50, role_title);
  }
  for (const role_title of ['Software Engineer 10', 'SDE 12', 'Developer 15']) {
    assert.equal(evaluate(job({ role_title })).reject, true, `should reject advanced level: ${role_title}`);
  }
});

test('matcher: minimum-years variants reject >3 years and honor preferred-only years', () => {
  for (const description of [
    'Java. Candidates need 4 or more years of experience.',
    'Java. 5 plus years of backend development required.',
    'Java. 4+ yrs required; 2+ yrs preferred.',
    'Java. Minimum of 4 years of Java (Spring preferred).',
    'Java. Requires more than 3 years of experience.',
    'Java. Over 3 years required.',
  ]) {
    const r = evaluate(job({ description }));
    assert.equal(r.reject, true, description);
    assert.equal(r.rejectReason, 'experience_minimum', description);
  }
  for (const description of [
    'Java. 0-2 years of experience.',
    'Java. 2+ years required, 3+ years preferred.',
    'Java. 3+ yrs required; 2+ yrs preferred.',
    'Java. 3+ years of Java preferred but not required.',
    'Java. 2-4 years of Java experience; 3+ years preferred.',
    'Java. 3-5 years of Java experience required.',
    'Java. Candidates need 3 or more years of experience.',
    'Java. Minimum of 3 years of Java (Spring preferred).',
    'Java. Requires more than 2 years of experience.',
  ]) {
    const r = evaluate(job({ description }));
    assert.equal(r.reject, false, description);
    assert.ok(r.score >= 50, description);
  }
});

test('deepseek: advisory only — never raises score, loosens hard gates or changes bucket', async () => {
  const origProfileJson = process.env.PROFILE_JSON;
  const origKey = process.env.DEEPSEEK_API_KEY;
  const origFetch = global.fetch;
  const calls = [];
  const reply = (obj) => async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }] }) };
  };
  process.env.PROFILE_JSON = Buffer.from(JSON.stringify({
    identity: { first_name: 'Test', last_name: 'User' },
    employment: { years_of_experience: '0-1' },
    skills: { languages: ['Java'] },
  })).toString('base64');
  process.env.DEEPSEEK_API_KEY = 'test-key';
  try {
    const deepseek = require('../scripts/lib/deepseek');
    const matcher = require('../scripts/lib/matcher');
    const baseJob = {
      company: 'Acme', role_title: 'Software Engineer', location: 'Bengaluru, India',
      description: 'Java and AWS. 0-2 years of experience. ' + 'Build reliable services. '.repeat(5),
    };
    const rule = matcher.evaluate(baseJob);
    assert.equal(rule.reject, false);
    assert.equal(rule.score, 50);

    // LLM tries to raise score / change bucket: ignored.
    global.fetch = reply({ reject: false, rejectReason: null, score: 99, bucket: 'international', reasons: ['Strong Java fit'], mandatorySkillsMissing: [], notes: 'ok' });
    const out = await deepseek.evaluateJob(baseJob, rule);
    assert.equal(calls.length, 1);
    assert.equal(out.source, 'deepseek');
    assert.equal(out.score, 50);
    assert.equal(out.resumeMatchPct, 50);
    assert.equal(out.bucket, 'india');
    assert.equal(out.location, rule.location);
    assert.equal(out.reject, false);
    assert.ok(out.reasons.some((r) => r.startsWith('DeepSeek: Strong Java fit')));

    // Rule-rejected job (e.g. Product Manager) → no LLM call, stays rejected.
    global.fetch = reply({ reject: false, score: 100, reasons: ['looks great'] });
    const pmJob = { ...baseJob, role_title: 'Product Manager' };
    const pmRule = matcher.evaluate(pmJob);
    assert.equal(pmRule.reject, true);
    const pmOut = await deepseek.evaluateJob(pmJob, pmRule);
    assert.equal(calls.length, 1);
    assert.equal(pmOut.reject, true);
    assert.equal(pmOut.score, 0);

    // LLM may conservatively reject a passing role, but cannot change score/bucket.
    global.fetch = reply({ reject: true, rejectReason: 'mandatory_aws', reasons: ['AWS required'], mandatorySkillsMissing: ['AWS'] });
    const rejectedOut = await deepseek.evaluateJob(baseJob, rule);
    assert.equal(calls.length, 2);
    assert.equal(rejectedOut.reject, true);
    assert.equal(rejectedOut.rejectReason, 'mandatory_aws');
    assert.equal(rejectedOut.score, 50);
    assert.equal(rejectedOut.bucket, 'india');
    assert.ok(rejectedOut.reasons.some((r) => /Mandatory skills missing: AWS/.test(r)));
  } finally {
    if (origFetch === undefined) delete global.fetch; else global.fetch = origFetch;
    if (origKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = origKey;
    if (origProfileJson === undefined) delete process.env.PROFILE_JSON; else process.env.PROFILE_JSON = origProfileJson;
  }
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

test('location: international contract role → ineligible (India-only mode: remote required)', () => {
  const c = classifyLocation({
    location: 'London, United Kingdom',
    role_title: 'Contract Software Engineer',
    description: '6-month contract engagement building Java backend services.',
  });
  assert.equal(c.bucket, 'ineligible');
  assert.equal(c.eligible, false);
});

test('location: international permanent onsite role without sponsorship signal stays ineligible', () => {
  const c = classifyLocation({
    location: 'Singapore',
    role_title: 'Software Engineer',
    description: 'Full-time permanent role. Relocation offered.',
  });
  assert.equal(c.bucket, 'ineligible');
  assert.equal(c.eligible, false);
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
