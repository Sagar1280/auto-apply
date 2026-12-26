// Unit tests for the Gmail OTP reader (no network, no real Gmail account).
// The Gmail transport is injected so we can verify time filtering, explicit
// newest-first ordering, query construction and OTP parsing deterministically.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  findLatestOtp, pollForOtp, extractOtp, extractText,
  buildSearchQueries, isGreenhouseSender, gmailAfterDate,
} = require('../scripts/lib/gmail-otp');

function b64url(text) {
  return Buffer.from(String(text), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function headers(from, subject) {
  return [
    { name: 'From', value: from },
    { name: 'Subject', value: subject },
  ];
}

function makeRecord({
  id, internalDate, from = 'Greenhouse <no-reply@greenhouse.io>',
  subject = 'Your security code', text = '', payload,
}) {
  const hdrs = headers(from, subject);
  const date = internalDate == null ? undefined : String(internalDate);
  const fullPayload = payload || { mimeType: 'text/plain', headers: hdrs, body: { data: b64url(text) } };
  return {
    meta: { id, internalDate: date, payload: { headers: hdrs } },
    full: { id, internalDate: date, payload: fullPayload },
  };
}

function makeGmailMock(records, listIds) {
  const calls = { list: [], meta: [], full: [] };
  async function gmailGet(path) {
    const u = new URL('https://gmail.googleapis.com' + path);
    if (u.pathname === '/gmail/v1/users/me/messages') {
      const q = u.searchParams.get('q') || '';
      calls.list.push({
        q,
        maxResults: u.searchParams.get('maxResults'),
        includeSpamTrash: u.searchParams.get('includeSpamTrash'),
      });
      const ids = typeof listIds === 'function' ? listIds(q) : listIds;
      return ids && ids.length ? { messages: ids.map((id) => ({ id })) } : {};
    }
    const m = u.pathname.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
    if (!m) throw new Error('unexpected Gmail path: ' + path);
    const id = decodeURIComponent(m[1]);
    const rec = records[id];
    if (!rec) return { error: { code: 404, message: 'not found' } };
    if (u.searchParams.get('format') === 'full') {
      calls.full.push(id);
      return rec.full;
    }
    calls.meta.push(id);
    return rec.meta;
  }
  return { gmailGet, calls };
}

test('gmail-otp: picks newest fresh email by internalDate regardless of list order', async () => {
  const cutoff = Date.parse('2026-12-26T12:00:00Z');
  const records = {
    old: makeRecord({ id: 'old', internalDate: cutoff - 60000, text: 'Your security code is: 111111' }),
    freshOld: makeRecord({
      id: 'freshOld', internalDate: cutoff + 5000,
      from: 'Greenhouse <no-reply@greenhouse-mail.io>',
      text: 'Your security code is: 222222',
    }),
    freshNew: makeRecord({
      id: 'freshNew', internalDate: cutoff + 10000,
      from: 'Greenhouse <no-reply@us.greenhouse-mail.io>',
      subject: 'Verify your email',
      text: 'Your security code is: 333333',
    }),
  };
  // Deliberately oldest-first / unsorted list input.
  const { gmailGet, calls } = makeGmailMock(records, ['old', 'freshOld', 'freshNew']);
  const marked = [];
  const result = await findLatestOtp({
    afterTimestamp: cutoff,
    accessToken: 'token',
    gmailGet,
    markRead: async (id) => { marked.push(id); },
    log: () => {},
  });

  assert.ok(result, 'expected an OTP result');
  assert.equal(result.code, '333333');
  assert.equal(result.messageId, 'freshNew');
  assert.deepEqual(calls.full, ['freshNew'], 'only the newest fresh message should need a full fetch');
  assert.deepEqual(marked, ['freshNew'], 'only the consumed email should be marked read');

  // Time-based Gmail queries: date-based after: (never epoch), all sender domains.
  assert.equal(calls.list.length, 5);
  const allQueries = calls.list.map((c) => c.q).join('\n');
  for (const c of calls.list) {
    assert.match(c.q, /in:anywhere/);
    assert.match(c.q, /after:2026\/12\/25\b/);
    assert.doesNotMatch(c.q, /after:\d{6,}/, 'must not pass epoch seconds to Gmail after:');
    assert.equal(c.maxResults, '25');
    assert.equal(c.includeSpamTrash, 'true');
  }
  assert.match(allQueries, /from:greenhouse\.io/);
  assert.match(allQueries, /from:greenhouse-mail\.io/);
  assert.match(allQueries, /from:us\.greenhouse-mail\.io/);
  assert.match(allQueries, /from:greenhouse\b/);
});

test('gmail-otp: skips stale, undated, wrong-sender and newer non-OTP emails', async () => {
  const cutoff = Date.parse('2026-12-26T12:00:00Z');
  const records = {
    nonOtp: makeRecord({ id: 'nonOtp', internalDate: cutoff + 20000, text: 'Thank you for applying! We received your application.' }),
    freshOtp: makeRecord({ id: 'freshOtp', internalDate: cutoff + 10000, text: 'Your security code is: 444444' }),
    staleOtp: makeRecord({ id: 'staleOtp', internalDate: cutoff - 1, text: 'Your security code is: 555555' }),
    wrongSender: makeRecord({
      id: 'wrongSender', internalDate: cutoff + 30000,
      from: 'Security <no-reply@greenhouse.io.evil.example>',
      text: 'Your security code is: 666666',
    }),
    missingDate: makeRecord({ id: 'missingDate', internalDate: null, text: 'Your security code is: 777777' }),
  };
  const { gmailGet, calls } = makeGmailMock(records, ['staleOtp', 'missingDate', 'wrongSender', 'freshOtp', 'nonOtp']);
  const marked = [];
  const result = await findLatestOtp({
    afterTimestamp: cutoff,
    accessToken: 'token',
    gmailGet,
    markRead: async (id) => { marked.push(id); },
    log: () => {},
  });

  assert.ok(result);
  assert.equal(result.code, '444444');
  assert.equal(result.messageId, 'freshOtp');
  // Newer fresh non-OTP is checked first, then the next older fresh OTP.
  assert.deepEqual(calls.full, ['nonOtp', 'freshOtp']);
  assert.deepEqual(marked, ['freshOtp']);
});

test('gmail-otp: returns null when only stale or wrong-sender emails exist', async () => {
  const cutoff = Date.parse('2026-12-26T12:00:00Z');
  const records = {
    stale: makeRecord({ id: 'stale', internalDate: cutoff - 1000, text: 'Your security code is: 123456' }),
    wrong: makeRecord({
      id: 'wrong', internalDate: cutoff + 1000,
      from: 'someone@example.com', text: 'Your security code is: 654321',
    }),
  };
  const { gmailGet, calls } = makeGmailMock(records, ['stale', 'wrong']);
  const marked = [];
  const result = await findLatestOtp({
    afterTimestamp: cutoff,
    accessToken: 'token',
    gmailGet,
    markRead: async (id) => { marked.push(id); },
    log: () => {},
  });
  assert.equal(result, null);
  assert.deepEqual(calls.full, []);
  assert.deepEqual(marked, []);
});

test('gmail-otp: pollForOtp polls until a fresh code arrives and passes the send-time cutoff', async () => {
  const saved = {
    id: process.env.GMAIL_CLIENT_ID,
    secret: process.env.GMAIL_CLIENT_SECRET,
    refresh: process.env.GMAIL_REFRESH_TOKEN,
  };
  process.env.GMAIL_CLIENT_ID = 'test-client';
  process.env.GMAIL_CLIENT_SECRET = 'test-secret';
  process.env.GMAIL_REFRESH_TOKEN = 'test-refresh';

  try {
    const start = Date.parse('2026-12-26T12:00:00Z');
    const cutoff = start - 3000;
    let fakeNow = start;
    let listCalls = 0;
    const fresh = makeRecord({ id: 'fresh1', internalDate: start + 6000, text: 'Your security code is: 999888' });
    const queriesSeen = [];
    const marked = [];

    async function gmailGet(path) {
      const u = new URL('https://gmail.googleapis.com' + path);
      if (u.pathname === '/gmail/v1/users/me/messages') {
        listCalls++;
        queriesSeen.push(u.searchParams.get('q') || '');
        // First poll (5 queries) has no matching email; second poll has it.
        return Math.floor((listCalls - 1) / 5) >= 1 ? { messages: [{ id: 'fresh1' }] } : {};
      }
      if (u.searchParams.get('format') === 'full') return fresh.full;
      return fresh.meta;
    }

    const code = await pollForOtp(cutoff, 30000, 5000, {
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
      getAccessToken: async () => 'token',
      gmailGet,
      markRead: async (id) => { marked.push(id); },
      log: () => {},
    });

    assert.equal(code, '999888');
    assert.equal(listCalls, 10, 'two polls × five queries');
    assert.deepEqual(marked, ['fresh1']);
    assert.ok(queriesSeen.every((q) => /after:2026\/12\/25\b/.test(q)));
    assert.ok(queriesSeen.some((q) => q.includes('from:greenhouse.io')));
    assert.ok(queriesSeen.some((q) => q.includes('from:greenhouse-mail.io')));
  } finally {
    if (saved.id == null) delete process.env.GMAIL_CLIENT_ID; else process.env.GMAIL_CLIENT_ID = saved.id;
    if (saved.secret == null) delete process.env.GMAIL_CLIENT_SECRET; else process.env.GMAIL_CLIENT_SECRET = saved.secret;
    if (saved.refresh == null) delete process.env.GMAIL_REFRESH_TOKEN; else process.env.GMAIL_REFRESH_TOKEN = saved.refresh;
  }
});

test('gmail-otp: extractText prefers plain text but keeps HTML as a code fallback', () => {
  const htmlOnly = {
    mimeType: 'multipart/mixed',
    parts: [{
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: b64url('') } },
        { mimeType: 'text/html', body: { data: b64url('<style>.x{color:red}</style><div>Your security code is: <strong>654321</strong></div>') } },
      ],
    }],
  };
  assert.equal(extractOtp(extractText(htmlOnly)), '654321');

  const both = {
    mimeType: 'multipart/alternative',
    parts: [
      { mimeType: 'text/html', body: { data: b64url('<p>Your security code is: 111111</p>') } },
      { mimeType: 'text/plain', body: { data: b64url('Your security code is: 222222') } },
    ],
  };
  assert.equal(extractOtp(extractText(both)), '222222');

  // Plain part exists but is boilerplate; the code lives only in the HTML part.
  const boilerplatePlain = {
    mimeType: 'multipart/alternative',
    parts: [
      { mimeType: 'text/plain', body: { data: b64url('View this email in your browser.') } },
      { mimeType: 'text/html', body: { data: b64url('<p>Please use the following security code to verify your email:</p><div>654321</div>') } },
    ],
  };
  assert.equal(extractOtp(extractText(boilerplatePlain)), '654321');
});

test('gmail-otp: extractOtp handles Greenhouse formats, HTML entities and rejects non-codes', () => {
  assert.equal(extractOtp('Your security code is: 123456'), '123456');
  assert.equal(extractOtp('Your security code is 482913. It expires in 10 minutes.'), '482913');
  assert.equal(extractOtp('verification code: AB12CD'), 'AB12CD');
  assert.equal(extractOtp('Please enter this code 778899 to verify'), '778899');
  assert.equal(extractOtp('Use code 778899 to verify your email'), '778899');
  assert.equal(extractOtp('Your one-time code is 987654'), '987654');
  assert.equal(extractOtp('OTP: 445566'), '445566');
  assert.equal(extractOtp('Your&nbsp;security&nbsp;code&nbsp;is:&nbsp;000123'), '000123');
  assert.equal(extractOtp('Your security code is:<br><b>482913</b>'), '482913');
  assert.equal(extractOtp('Please use the following security code to verify your email address: 123456'), '123456');
  assert.equal(extractOtp('Your verification code is valid for 10 minutes. Enter code: 778899'), '778899');
  assert.equal(extractOtp('Please use the security code below to verify your email.\n\n246810'), '246810');
  assert.equal(extractOtp('123456\n'), '123456');
  assert.equal(extractOtp('  AB12CD  '), 'AB12CD');
  // English words / short numbers must never be mistaken for a code.
  assert.equal(extractOtp('This is a verification code information notice.'), null);
  assert.equal(extractOtp('No code here'), null);
  assert.equal(extractOtp('Your security code is: 123'), null);
  assert.equal(extractOtp('The code expires in 10 minutes.'), null);
});

test('gmail-otp: sender validation and date-based query helpers', () => {
  assert.equal(isGreenhouseSender('Greenhouse <no-reply@greenhouse.io>'), true);
  assert.equal(isGreenhouseSender('Greenhouse <no-reply@greenhouse-mail.io>'), true);
  assert.equal(isGreenhouseSender('Greenhouse <no-reply@us.greenhouse-mail.io>'), true);
  assert.equal(isGreenhouseSender('no-reply@greenhouse.io.evil.example'), false);
  assert.equal(isGreenhouseSender('evilgreenhouse.io <x@evilgreenhouse.io>'), false);
  assert.equal(isGreenhouseSender('someone@example.com'), false);
  assert.equal(isGreenhouseSender('"no-reply@greenhouse.io" <attacker@evil.example>'), false);
  assert.equal(isGreenhouseSender(''), false);

  const cutoff = Date.parse('2026-12-26T23:30:00Z');
  assert.equal(gmailAfterDate(cutoff), '2026/12/25');
  const queries = buildSearchQueries(cutoff);
  assert.equal(new Set(queries).size, queries.length, 'queries must be deduped');
  assert.ok(queries.every((q) => q.includes('after:2026/12/25') && q.includes('in:anywhere')));
  assert.ok(queries.some((q) => q.includes('from:greenhouse.io')));
  assert.ok(queries.some((q) => q.includes('from:greenhouse-mail.io')));
  assert.ok(queries.every((q) => !/after:\d{6,}/.test(q)));
});
