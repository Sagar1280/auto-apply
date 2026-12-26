// Unit tests for discovery sources and Gmail OTP parsing (no network, no DB).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Stub global fetch BEFORE requiring fetch.js (it captures globalThis.fetch).
const calls = [];
global.fetch = async (url) => {
  calls.push(String(url));
  if (String(url).includes('/posting-api/job-board/acme')) {
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        jobs: [
          {
            id: '1', title: 'Software Engineer', location: 'Bengaluru, India', isListed: true,
            jobUrl: 'https://jobs.ashbyhq.com/acme/1',
            descriptionPlain: 'Java backend role. 0-1 years. ' + 'x'.repeat(120),
            descriptionHtml: '<p>Java backend role</p>',
          },
          {
            id: '2', title: 'Software Engineer', location: 'San Francisco, USA', isListed: true,
            jobUrl: 'https://jobs.ashbyhq.com/acme/2',
            descriptionPlain: 'US-only role',
          },
          {
            id: '3', title: 'Software Engineer', location: 'Remote - India', isListed: true,
            jobUrl: 'https://jobs.ashbyhq.com/acme/3',
            descriptionHtml: '<p>Node.js &amp; TypeScript role</p>',
          },
        ],
      }),
    };
  }
  return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
};

const { fetchAshby } = require('../scripts/lib/sources/ashby');
const { extractOtp } = require('../scripts/lib/gmail-otp');

test('ashby: reads descriptionPlain/descriptionHtml from the list response (no detail call)', async () => {
  const r = await fetchAshby('acme');
  assert.equal(r.jobs.length, 2, 'US-only location should be pre-filtered out');
  assert.match(r.jobs[0].description, /Java backend role/);
  assert.match(r.jobs[1].description, /Node\.js & TypeScript role/);
  // Only the single board-list call: no per-job detail endpoint (which 401s).
  assert.equal(calls.length, 1);
  assert.ok(!calls.some((u) => /\/job\//.test(u)));
});

test('gmail-otp: extractOtp handles common Greenhouse phrasings', () => {
  assert.equal(extractOtp('Your security code is: 123456'), '123456');
  assert.equal(extractOtp('Your security code is 482913. It expires in 10 minutes.'), '482913');
  assert.equal(extractOtp('verification code: AB12CD'), 'AB12CD');
  assert.equal(extractOtp('Please enter this code 778899 to verify'), '778899');
  assert.equal(extractOtp('123456\n'), '123456');
  // English words must never be mistaken for a code.
  assert.equal(extractOtp('This is a verification code information notice.'), null);
  assert.equal(extractOtp('No code here'), null);
});

test('daily.js applications mirror INSERT has one value per column', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daily.js'), 'utf8');
  const m = src.match(/INSERT INTO applications \(([^)]+)\)\s*VALUES \(([^)]+)\)/);
  assert.ok(m, 'applications INSERT not found in daily.js');
  const cols = m[1].split(',').length;
  const vals = m[2].split(',').length;
  assert.equal(vals, cols, `applications INSERT column/value mismatch: ${cols} columns vs ${vals} values`);
});

test('daily.js job_evaluations INSERTs have one value per column and store rejection_reason', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daily.js'), 'utf8');
  const matches = [...src.matchAll(/INSERT INTO job_evaluations \(([^)]+)\)\s*VALUES \(([^)]+)\)/g)];
  assert.ok(matches.length >= 2, `expected job_evaluations INSERTs in daily.js, found ${matches.length}`);
  for (const m of matches) {
    const cols = m[1].split(',').map((s) => s.trim());
    const vals = m[2].split(',').map((s) => s.trim());
    assert.equal(vals.length, cols.length, `job_evaluations INSERT mismatch: ${cols.length} columns vs ${vals.length} values`);
    assert.ok(cols.includes('rejection_reason'), 'job_evaluations INSERT must persist rejection_reason');
  }
});
