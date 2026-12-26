// Autonomous daily job-search and application agent.
//
// Flow:
//   discover → dedupe → classify location → evaluate (rule-based resume
//   match + optional DeepSeek advisory) → store every evaluation in the DB
//   first → select up to 5 India roles with >=50% resume match and <=3 years
//   required → apply (ATS engine + pre-submit gate + submission verification)
//   → record → daily report.
//
// Runs once per day. --dry-run discovers/evaluates/ranks/fills forms but does
// NOT submit any application. Safe to run repeatedly; never applies twice to
// the same job and never exceeds 5 India applications per day. International
// applications are disabled (MAX_INTL = 0).

'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const store = require('../server/lib/store');
const { discoverJobs } = require('./lib/sources');
const { classifyLocation } = require('./lib/location');
const { evaluate: evaluateJob, MIN_RESUME_MATCH_PCT, MAX_EXPERIENCE_YEARS } = require('./lib/matcher');
const { evaluateJob: deepseekEvaluate } = require('./lib/deepseek');
const { tailorResume, extractText } = require('./lib/resume');
const { buildPolicy } = require('./lib/answers');
const { toFlat, PROFILE: rawProfile } = require('./lib/private-profile');
const { connectBrowser, closeBrowser } = require('./lib/browser');
const { applyAshbyRole } = require('./lib/ashby');
const { applyGreenhouseRole } = require('./lib/greenhouse');
const { applyLeverRole } = require('./lib/lever');
const { applyGate, gateReasons } = require('./lib/gate');

const ROOT = path.join(__dirname, '..');
const RESUME_DIR = path.join(ROOT, 'uploads');
const RESUME_PATH = path.join(RESUME_DIR, 'resume.pdf');

const MAX_INDIA = Number(process.env.MAX_INDIA_APPLICATIONS || 5);
const MAX_INTL = 0;   // International disabled — India only for now
const MAX_TOTAL = MAX_INDIA;
const configuredMinScore = Number(process.env.MIN_MATCH_SCORE);
// The hard resume-match floor (50%) cannot be weakened by env configuration.
const MIN_SCORE = Number.isFinite(configuredMinScore) && configuredMinScore > 0
  ? Math.max(MIN_RESUME_MATCH_PCT, configuredMinScore)
  : MIN_RESUME_MATCH_PCT;

const DRY_RUN = process.argv.includes('--dry-run');
const LIVE = !DRY_RUN;

function log(...args) { console.log(new Date().toISOString(), ...args); }

function detectAts(url) {
  if (/ashbyhq\.com/i.test(url || '')) return 'ashby';
  if (/greenhouse\.io/i.test(url || '')) return 'greenhouse';
  if (/lever\.co/i.test(url || '')) return 'lever';
  return null;
}

function companyKey(c) { return store.normalizeKey(c); }
function roleKey(t) { return store.normalizeKey(t); }

async function ensureResume(profile) {
  fs.mkdirSync(RESUME_DIR, { recursive: true });
  const configured = profile.resume && fs.existsSync(profile.resume) ? profile.resume
    : (fs.existsSync(RESUME_PATH) ? RESUME_PATH : null);
  if (!configured) {
    // Last resort: any resume on the Desktop matching known names.
    const candidates = [
      path.join(ROOT, '..', '..', 'Desktop', 'Sagar_Murali_Resume.pdf'),
      path.join(ROOT, '..', '..', 'Desktop', 'Sag_Res.pdf'),
      path.join(ROOT, '..', '..', 'Desktop', 'CV.pdf'),
    ];
    const found = candidates.find((c) => fs.existsSync(c));
    if (found) { fs.copyFileSync(found, RESUME_PATH); return RESUME_PATH; }
    throw new Error('No resume found. Place your resume at uploads/resume.pdf or set resume.source in private/profile.json.');
  }
  if (configured !== RESUME_PATH) { fs.copyFileSync(configured, RESUME_PATH); }
  return RESUME_PATH;
}

async function upsertProfile(flat) {
  let row = await store.prepare('SELECT id FROM profiles ORDER BY id ASC LIMIT 1').get();
  const values = {
    first_name: flat.firstName, last_name: flat.lastName, preferred_name: flat.preferredName,
    email: flat.email, phone: flat.phone, linkedin: flat.linkedin, github: flat.github, website: flat.website,
    city: flat.city, state: flat.state, country: flat.country, zip: flat.zip, address_line1: flat.addressLine1,
    currently_employed: flat.currentlyEmployed ? 1 : 0, current_employer: flat.currentEmployer, current_title: flat.currentTitle,
    years_of_experience: flat.yoe, school: flat.school, degree: flat.degree, discipline: flat.discipline,
    edu_start_year: flat.eduStartYear, edu_end_year: flat.eduEndYear,
    work_authorized: flat.workAuthorized ? 1 : 0, needs_sponsorship: flat.needsSponsorship ? 1 : 0,
    visa_status: flat.visaStatus, sponsorship_note: flat.sponsorshipExplain,
    is_student: flat.isStudent ? 1 : 0, over_18: flat.over18 ? 1 : 0, willing_to_relocate: flat.willingToRelocate ? 1 : 0,
    no_noncompete: flat.noNoncompete ? 1 : 0,
    background: flat.background, positioning: flat.positioning, desired_compensation: flat.desiredComp,
    start_availability: flat.startAvailability, how_heard: flat.howHeard,
    resume_path: flat.resume, resume_filename: flat.resumeFilename,
  };
  if (!row) {
    const cols = Object.keys(values).join(', ');
    const paramList = store.PG ? Object.keys(values).map((_, i) => `$${i + 1}`).join(', ') : Object.keys(values).map(() => '?').join(', ');
    const r = await store.prepare(`INSERT INTO profiles (${cols}) VALUES (${paramList})${store.PG ? ' RETURNING id' : ''}`).run(...Object.values(values));
    row = { id: r.lastInsertRowid };
  } else {
    const sets = Object.keys(values).map((k) => `${k} = ?`).join(', ');
    await store.prepare(`UPDATE profiles SET ${sets} WHERE id = ?`).run(...Object.values(values), row.id);
  }
  return row.id;
}

async function alreadyProcessed(profileId, companyKey, roleKey, roleUrlKey) {
  // Split into two queries to avoid PostgreSQL's inability to infer type of
  // a NULL parameter in an OR branch (error 42P18).
  const ev = roleUrlKey
    ? await store.prepare(`
        SELECT id, status, match_score AS score, bucket, match_reasons, rejection_reason, location, description, submitted_at, applied_at FROM job_evaluations
        WHERE profile_id = ? AND ((company_key = ? AND role_key = ?) OR role_url_key = ?)
        ORDER BY discovered_at DESC LIMIT 1
      `).get(profileId, companyKey, roleKey, roleUrlKey)
    : await store.prepare(`
        SELECT id, status, match_score AS score, bucket, match_reasons, rejection_reason, location, description, submitted_at, applied_at FROM job_evaluations
        WHERE profile_id = ? AND company_key = ? AND role_key = ?
        ORDER BY discovered_at DESC LIMIT 1
      `).get(profileId, companyKey, roleKey);
  if (ev) return ev;
  const app = roleUrlKey
    ? await store.prepare(`
        SELECT id AS application_id, status FROM applications
        WHERE profile_id = ? AND ((company_key = ? AND role_key = ?) OR role_url_key = ?)
        LIMIT 1
      `).get(profileId, companyKey, roleKey, roleUrlKey)
    : await store.prepare(`
        SELECT id AS application_id, status FROM applications
        WHERE profile_id = ? AND company_key = ? AND role_key = ?
        LIMIT 1
      `).get(profileId, companyKey, roleKey);
  return app;
}

// ── Company-level auto-block on repeated/terminal failures ──────────────────
// Called after a Failed outcome. Records why the role failed so the report
// can surface it, and writes a company_policy 'blocked' row so future runs
// skip the whole company without re-attempting.
//
// Terminal failure reasons that warrant an immediate block:
//   security_code_required  — Greenhouse email-verification; we can't fulfil it on CI
//   closed_or_dup           — role is closed/already applied
//   unsupported_ats         — ATS type the engine doesn't handle
//
// Transient reasons (network, timeout, page_open_failed) are NOT blocked — they
// will be retried next run via the existing 'Failed' status retry path.
const TERMINAL_FAILURE_PATTERNS = [
  // Only block security_code if Gmail auto-reader is NOT configured.
  // If Gmail IS configured, the OTP is handled automatically — a timeout
  // would be transient (email delay) and should be retried.
  ...(!process.env.GMAIL_CLIENT_ID ? [
    { re: /security.?code.?required|SECURITY_CODE_REQUIRED|security_code_timeout/i, reason: 'Greenhouse email-verification code required; cannot fulfil on CI (set GMAIL_* secrets to enable auto-read)' },
  ] : []),
  { re: /closed_or_dup/i,    reason: 'Role is closed or already applied' },
  { re: /unsupported_ats/i,  reason: 'ATS type not supported by any engine' },
];

async function maybeBlockCompany(profileId, companyKey, companyName, failureNote) {
  const match = TERMINAL_FAILURE_PATTERNS.find((p) => p.re.test(failureNote || ''));
  if (!match) return null; // transient — do not block
  const reason = `Auto-blocked: ${match.reason} (failure: ${(failureNote || '').slice(0, 120)})`;
  try {
    if (store.PG) {
      await store.prepare(
        'INSERT INTO company_policy (profile_id, company_key, policy, reason) VALUES ($1, $2, $3, $4) ON CONFLICT (profile_id, company_key) DO UPDATE SET policy=$3, reason=$4'
      ).run(profileId, companyKey, 'blocked', reason);
    } else {
      await store.prepare(
        'INSERT OR REPLACE INTO company_policy (profile_id, company_key, policy, reason) VALUES (?, ?, ?, ?)'
      ).run(profileId, companyKey, 'blocked', reason);
    }
    log(`AUTO-BLOCKED company "${companyName}" (key: ${companyKey}): ${reason}`);
  } catch (err) {
    log(`AUTO-BLOCK write failed for "${companyName}": ${err.message}`);
  }
  return reason;
}

async function run() {
  log(`=== Daily agent start === dryRun=${DRY_RUN} maxIndia=${MAX_INDIA} maxIntl=${MAX_INTL} maxTotal=${MAX_TOTAL} minScore=${MIN_SCORE} (hard resume-match floor ${MIN_RESUME_MATCH_PCT}%)`);
  if (LIVE) log('WARNING: LIVE mode — applications will be submitted. Use --dry-run to review first.');

  await store.initSchema();
  const flat = toFlat();

  // Load dynamic company blocklist from DB (auto-blocked on previous failures).
  let dbBlocked = [];
  try {
    dbBlocked = await store.prepare(
      "SELECT company_key, reason FROM company_policy WHERE profile_id = (SELECT id FROM profiles ORDER BY id ASC LIMIT 1) AND policy = 'blocked'"
    ).all() || [];
  } catch (e) {
    dbBlocked = [];
  }
  const dbBlockedSet = new Set(dbBlocked.map((r) => r.companyKey || r.company_key));
  if (dbBlocked.length) log(`DB-blocked companies (${dbBlocked.length}): ${[...dbBlockedSet].join(', ')}`);
  const resumePath = await ensureResume(flat);
  flat.resume = resumePath;
  flat.resumeFilename = path.basename(resumePath);
  const profileId = await upsertProfile(flat);
  const policy = buildPolicy(flat);
  log(`Profile id=${profileId} resume=${resumePath}`);

  // ── Discover ─────────────────────────────────────────────────────────────
  const { jobs, bySource, errors } = await discoverJobs();
  log(`Discovered ${jobs.length} raw job(s) from sources:`, JSON.stringify(bySource));
  if (errors.length) log('Source errors:', JSON.stringify(errors));

  // ── Dedupe + classify + evaluate ────────────────────────────────────────
  const evaluations = [];
  // Eligible counts only: indiaDiscovered/intlDiscovered count jobs that passed
  // location classification; ineligibleDiscovered counts location/role skips.
  let indiaDiscovered = 0, intlDiscovered = 0, ineligibleDiscovered = 0;
  const seenRoleKeys = new Set();
  const seenUrlKeys = new Set();

  for (const raw of jobs) {
    const ck = companyKey(raw.company);
    const rk = roleKey(raw.role_title || raw.title);
    const ruk = store.normalizeUrl(raw.role_url || raw.url);
    const roleDedupKey = `${ck}\u0000${rk}`;
    if (seenRoleKeys.has(roleDedupKey) || (ruk && seenUrlKeys.has(ruk))) {
      log(`DUPLICATE in discovery scan: ${raw.company} — ${raw.role_title || raw.title} — skipping`);
      continue;
    }
    seenRoleKeys.add(roleDedupKey);
    if (ruk) seenUrlKeys.add(ruk);

    // Company blocklist — skip silently, no DB record.
    if (flat.blockedCompanies && flat.blockedCompanies.includes(ck)) {
      log(`BLOCKED company: ${raw.company} — skipping`);
      continue;
    }
    // DB auto-blocklist (terminal failures from previous runs).
    if (dbBlockedSet.has(ck)) {
      log(`DB-BLOCKED company: ${raw.company} — skipping`);
      continue;
    }

    const existing = await alreadyProcessed(profileId, ck, rk, ruk);
    if (existing) {
      // Retry Ready / Evaluated rows (never selected last run) and Failed rows
      // (transient engine/network errors) — but NEVER if a submission fence was
      // already set for that row (submitted_at / applied_at): the ATS may have
      // received the form before the error, so re-applying could duplicate it.
      const fenced = !!(existing.submitted_at || existing.applied_at);
      if (['Ready', 'Evaluated', 'Failed'].includes(existing.status) && !fenced) {
        const loc = classifyLocation(raw);
        const match = evaluateJob(raw);
        if (loc.eligible && !match.reject && match.score >= MIN_SCORE) {
          // Refresh the stored evaluation with the current resume-match gate
          // before selection (persisted before any browser/apply work).
          await store.prepare(`
            UPDATE job_evaluations
            SET bucket = ?, location = ?, ats = ?, match_score = ?, match_reasons = ?,
                rejection_reason = NULL, description = ?, evaluated_at = ${store.sqlNow}
            WHERE id = ?
          `).run(
            loc.bucket, loc.location, raw.ats || null, match.score, JSON.stringify(match.reasons),
            raw.description || raw.notes || '', existing.id
          );
          evaluations.push({ ...raw, ...match, id: existing.id,
            bucket: loc.bucket, location: loc.location, status: existing.status,
            companyKey: ck, roleKey: rk, roleUrlKey: ruk });
        } else {
          // Fresh evaluation no longer meets the current resume-match policy —
          // refresh the stored row so stale scores cannot be selected/reported.
          const why = match.rejectReason || (match.score < MIN_SCORE ? 'below_match_threshold' : 'rejected_by_evaluator');
          await store.prepare(`
            UPDATE job_evaluations
            SET bucket = ?, location = ?, ats = ?, match_score = ?, match_reasons = ?,
                status = 'Rejected', rejection_reason = ?, description = ?, evaluated_at = ${store.sqlNow}
            WHERE id = ?
          `).run(
            loc.bucket, loc.location, raw.ats || null, match.score, JSON.stringify(match.reasons), why,
            raw.description || raw.notes || '', existing.id
          );
        }
        continue;
      }
      // Self-healing recovery: rows rejected when the source returned an empty
      // description (the old Ashby bug) are re-evaluated once a real description
      // is available. The stored description becomes non-empty, so it runs once.
      const staleEmptyDesc = existing.status === 'Rejected'
        && existing.bucket !== 'ineligible'
        && !fenced
        && !(existing.description || '').trim()
        && !!(raw.description || raw.notes || '').trim();
      if (!staleEmptyDesc) continue;
      log(`RE-EVALUATING (previous description was empty): ${raw.company} — ${raw.role_title || raw.title}`);
      await store.prepare('DELETE FROM job_evaluations WHERE id = ?').run(existing.id);
    }

    const loc = classifyLocation(raw);
    if (!loc.eligible) {
      await store.prepare(`
        INSERT INTO job_evaluations (profile_id,company,role_title,role_url,company_key,role_key,role_url_key,ats,bucket,location,salary,match_score,match_reasons,status,rejection_reason,description,evaluated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'Rejected',?,?,${store.sqlNow})
      `).run(
        profileId, raw.company, raw.role_title || raw.title, raw.role_url || raw.url || null, ck, rk, ruk, raw.ats || null,
        loc.bucket, loc.location, null, 0, JSON.stringify([loc.reason]), loc.reason, raw.description || raw.notes || ''
      );
      ineligibleDiscovered++;
      continue;
    }

    let match = evaluateJob(raw);
    // DeepSeek advisory (falls back to rule-based if no key / failure). It
    // never raises the rule-based resume-match score, loosens hard gates, or
    // changes bucket/location; it can add reasons or conservatively reject.
    try {
      match = await deepseekEvaluate(raw, match);
    } catch (e) {
      log(`DeepSeek evaluation skipped for ${raw.company}: ${e.message}`);
    }

    const score = match.score;
    const reject = match.reject || loc.bucket === 'ineligible' || score < MIN_SCORE;
    const status = reject ? 'Rejected' : 'Evaluated';
    const rejectReason = match.rejectReason || (reject ? (score < MIN_SCORE ? 'below_match_threshold' : 'rejected_by_evaluator') : null);

    const insertRes = await store.prepare(`
      INSERT INTO job_evaluations (profile_id,company,role_title,role_url,company_key,role_key,role_url_key,ats,bucket,location,salary,match_score,match_reasons,status,rejection_reason,description,evaluated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,${store.sqlNow})${store.PG ? ' RETURNING id' : ''}
    `).run(
      profileId, raw.company, raw.role_title || raw.title, raw.role_url || raw.url || null, ck, rk, ruk, raw.ats || null,
      loc.bucket, loc.location, null, score, JSON.stringify(match.reasons), status, rejectReason, raw.description || raw.notes || ''
    );

    evaluations.push({ ...raw, ...match, reject, rejectReason, id: insertRes.lastInsertRowid, bucket: loc.bucket, location: loc.location, status, companyKey: ck, roleKey: rk, roleUrlKey: ruk });
    if (loc.bucket === 'india') indiaDiscovered++;
    else if (loc.bucket === 'international') intlDiscovered++;
  }

  log(`Evaluated ${evaluations.length} job(s) (India eligible=${indiaDiscovered}, International eligible=${intlDiscovered}, ineligible skipped=${ineligibleDiscovered}).`);

  // ── Select: up to MAX_INDIA India roles meeting the resume-match gate;
  // international cap is 0. Evaluations were stored before selection. ───────
  const ready = evaluations.filter((e) => !e.reject && e.score >= MIN_SCORE);
  const indiaReady = ready.filter((e) => e.bucket === 'india').sort((a, b) => b.score - a.score).slice(0, MAX_INDIA);
  const intlReady = ready.filter((e) => e.bucket === 'international').sort((a, b) => b.score - a.score).slice(0, MAX_INTL);
  const selected = [...indiaReady, ...intlReady];
  log(`Selected ${selected.length} job(s) to apply: India=${indiaReady.length} International=${intlReady.length}`);

  // Mark Ready
  for (const e of selected) {
    await store.prepare(`UPDATE job_evaluations SET status='Ready' WHERE id = ?`).run(e.id);
  }

  // ── Apply ───────────────────────────────────────────────────────────────
  let indiaSubmitted = 0, intlSubmitted = 0, totalSubmitted = 0;
  let indiaAttempts = 0, intlAttempts = 0;
  // Count earlier submissions and uncertain clicks today across process runs.
  const prior = await store.prepare(
    "SELECT bucket, COUNT(*) AS n FROM job_evaluations WHERE profile_id = ? " +
    "AND (applied_at IS NOT NULL OR submitted_at IS NOT NULL) " +
    "AND date(COALESCE(applied_at, submitted_at)) = " + store.sqlToday + " GROUP BY bucket"
  ).all(profileId);
  const priorIndia = Number(prior.find((r) => r.bucket === 'india')?.n || 0);
  const priorIntl = Number(prior.find((r) => r.bucket === 'international')?.n || 0);
  const results = [];

  let { browser, ctx, persistent } = await connectBrowser();
  /** Reconnect after a crashed/closed context; returns true when usable again. */
  const ensureBrowser = async () => {
    try {
      const p = await ctx.newPage();
      await p.close();
      return true;
    } catch {
      try { await closeBrowser({ browser, ctx, persistent }); } catch { /* already dead */ }
      try {
        ({ browser, ctx, persistent } = await connectBrowser());
        return true;
      } catch (e2) {
        log(`BROWSER RECONNECT failed: ${e2.message}`);
        return false;
      }
    }
  };
  try {
    for (const e of selected) {
      if (priorIndia + priorIntl + indiaAttempts + intlAttempts >= MAX_TOTAL) {
        log(`Daily total cap (${MAX_TOTAL}) reached — stopping.`);
        break;
      }
      const cap = e.bucket === 'india' ? MAX_INDIA : MAX_INTL;
      const submittedSoFar = e.bucket === 'india' ? priorIndia + indiaAttempts : priorIntl + intlAttempts;
      if (submittedSoFar >= cap) {
        log(`SKIP (bucket cap reached): ${e.company} — ${e.role_title}`);
        results.push({ ...e, outcome: 'skipped_cap', reason: `${e.bucket} cap reached` });
        continue;
      }

      // Dedup against applications table (defensive, per-run).
      const already = e.roleUrlKey
        ? await store.prepare(`SELECT id FROM applications WHERE profile_id = ? AND ((company_key = ? AND role_key = ?) OR role_url_key = ?)`).get(profileId, e.companyKey, e.roleKey, e.roleUrlKey)
        : await store.prepare(`SELECT id FROM applications WHERE profile_id = ? AND company_key = ? AND role_key = ?`).get(profileId, e.companyKey, e.roleKey);
      if (already) {
        log(`SKIP (already applied): ${e.company} — ${e.role_title}`);
        results.push({ ...e, outcome: 'skipped_applied' });
        continue;
      }

      // User rule: upload the ORIGINAL single resume only — no tailored
      // variants. Tailoring stays available for future use behind a flag.
      let tailoredPath = resumePath;
      let tailoring = [];
      if (process.env.ENABLE_RESUME_TAILORING === 'true') {
        try {
          const t = await tailorResume(resumePath, e, path.join(RESUME_DIR, 'tailored', `tailored_${store.normalizeKey(e.company)}_${store.normalizeKey(e.role_title || e.title)}_${Date.now()}.pdf`));
          tailoredPath = t.tailoredPath; tailoring = t.changes;
        } catch (err) {
          log(`Tailoring failed for ${e.company}, using original resume: ${err.message}`);
        }
      }

      // App profile uses the ORIGINAL single resume — tailored variants are
      // disabled (user rule) unless ENABLE_RESUME_TAILORING=true.
      const appProfile = { ...flat, resume: resumePath, resumeFilename: path.basename(resumePath) };
      const appPolicy = buildPolicy(appProfile);
      const role = {
        company: e.company, role_title: e.role_title || e.title, title: e.role_title || e.title,
        url: e.role_url || e.url, ats: ['ashby', 'greenhouse', 'lever'].includes(e.ats) ? e.ats : detectAts(e.role_url || e.url),
      };

      const ats = role.ats;
      if (!ats) {
        log(`SKIP (unsupported ATS): ${e.company} — ${e.role_title}`);
        await store.prepare(`UPDATE job_evaluations SET status='Failed', rejection_reason='unsupported_ats' WHERE id = ?`).run(e.id);
        await maybeBlockCompany(profileId, e.companyKey, e.company, 'unsupported_ats');
        results.push({ ...e, outcome: 'failed', reason: 'unsupported_ats', note: 'unsupported_ats' });
        continue;
      }

      // One page per role — the ATS engines drive a Playwright PAGE, not a context.
      let page;
      try {
        page = await ctx.newPage();
      } catch (err) {
        log(`Page open failed for ${e.company} (${err.message}) — attempting browser reconnect`);
        if (!(await ensureBrowser())) {
          await store.prepare(`UPDATE job_evaluations SET status='Failed', rejection_reason=? WHERE id = ?`).run('page_open_failed:' + err.message, e.id);
          results.push({ ...e, outcome: 'failed', reason: 'page_open_failed' });
          continue;
        }
        try { page = await ctx.newPage(); } catch (err2) {
          await store.prepare(`UPDATE job_evaluations SET status='Failed', rejection_reason=? WHERE id = ?`).run('page_open_failed:' + err2.message, e.id);
          results.push({ ...e, outcome: 'failed', reason: 'page_open_failed' });
          continue;
        }
      }

      const runEngine = async () => (ats === 'ashby' ? applyAshbyRole : ats === 'greenhouse' ? applyGreenhouseRole : applyLeverRole)(
        page, role, appPolicy, DRY_RUN ? { dryRun: true } : {
          dryRun: false,
          beforeSubmit: async () => {
            // Mark the submission fence immediately before the click.
            await store.prepare(`UPDATE job_evaluations SET submitted_at = ${store.sqlNow} WHERE id = ?`).run(e.id);
            if (e.bucket === 'india') indiaAttempts++; else intlAttempts++;
            log(`SUBMIT_FENCE_SET — ${e.company} — ${e.role_title}`);
          },
        }
      );

      if (DRY_RUN) {
        // Dry run: fill the form via the engine but do not click submit.
        let engineResult;
        try {
          engineResult = await runEngine();
        } catch (err) {
          if (/has been closed/i.test(err.message || '')) {
            // Context crashed mid-fill: reconnect and retry this role once.
            log(`Browser died mid-fill for ${e.company} — reconnecting and retrying once`);
            if (await ensureBrowser()) {
              try { page = await ctx.newPage(); engineResult = await runEngine(); } catch (e3) {
                engineResult = { status: 'failed', note: 'engine_error:' + e3.message, submitClicked: false, warnings: [] };
              }
            }
          }
          if (!engineResult) engineResult = { status: 'failed', note: 'engine_error:' + err.message, submitClicked: false, warnings: [] };
        }
        log(`DRY_RUN: ${e.company} — ${e.role_title} (${ats}) ${engineResult.status} ${engineResult.note || ''}`);
        // Dry run must never create a no-reapply fence: keep status 'Ready' so
        // the next live run can still apply. Still surface gate blockers and
        // failures in the report exactly as a live run would see them.
        await store.prepare(`UPDATE job_evaluations SET status='Ready', tailored_resume_path=?, resume_used=?, match_reasons=? WHERE id = ?`)
          .run(tailoredPath, path.basename(tailoredPath), JSON.stringify(tailoring), e.id);
        let dryOutcome = 'dry_run';
        let dryNote = engineResult.note || '';
        let dryGateReasons;
        if (engineResult.status === 'needs_review') {
          dryOutcome = 'needs_review';
          dryGateReasons = engineResult.gateReasons || gateReasons(engineResult);
          dryNote = engineResult.note || ('needs_review:' + (dryGateReasons || []).join('; '));
        } else if (engineResult.status === 'failed') {
          dryOutcome = 'failed';
        } else {
          // Engines only run the pre-submit gate in LIVE mode; evaluate the
          // same blockers here so the dry-run report shows what would stop it.
          const blocking = gateReasons(engineResult);
          if (blocking.length) {
            dryOutcome = 'needs_review';
            dryGateReasons = blocking;
            dryNote = 'gate_would_block: ' + blocking.join('; ');
          }
        }
        results.push({ ...e, outcome: dryOutcome, note: dryNote, gateReasons: dryGateReasons, tailoredResume: tailoredPath, shot: engineResult.shot, warnings: engineResult.warnings });
        await page.close().catch(() => {});
        continue;
      }

      // LIVE apply: fill → gate → submit fence → click → verify.
      let engineResult;
      try {
        engineResult = await (ats === 'ashby' ? applyAshbyRole : ats === 'greenhouse' ? applyGreenhouseRole : applyLeverRole)(
          page, role, appPolicy,
          {
            dryRun: false,
            beforeSubmit: async () => {
              // Mark the submission fence immediately before the click.
              await store.prepare(`UPDATE job_evaluations SET submitted_at = ${store.sqlNow} WHERE id = ?`).run(e.id);
              if (e.bucket === 'india') indiaAttempts++; else intlAttempts++;
              log(`SUBMIT_FENCE_SET — ${e.company} — ${e.role_title}`);
            },
          }
        );
      } catch (err) {
        engineResult = { status: 'failed', note: 'engine_error:' + err.message, submitClicked: false, warnings: [], shot: '' };
      }

      // Pre-submit gate already ran inside the engine (needs_review → returned before click).
      // Determine outcome.
      let outcome, appStatus, note;
      if (engineResult.status === 'needs_review') {
        outcome = 'needs_review'; appStatus = 'Needs Review';
        note = 'needs_review:' + (engineResult.gateReasons || engineResult.warnings || []).join('; ');
        log(`NEEDS REVIEW (no submit): ${e.company} — ${e.role_title}: ${note}`);
      } else if (engineResult.status === 'done') {
        outcome = 'submitted'; appStatus = 'Submitted';
        note = 'applied via daily agent; shot=' + (engineResult.shot || '');
        totalSubmitted++;
        if (e.bucket === 'india') indiaSubmitted++; else intlSubmitted++;
        log(`SUBMITTED: ${e.company} — ${e.role_title} (${ats})`);
      } else {
        const clicked = !!engineResult.submitClicked;
        outcome = clicked ? 'needs_review' : 'failed';
        appStatus = clicked ? 'Needs Review' : 'Failed';
        note = engineResult.note || engineResult.status;
        log(`${clicked ? 'CLICKED-UNCONFIRMED' : 'FAILED'}: ${e.company} — ${e.role_title}: ${note}`);
        // Auto-block company if this is a terminal failure reason.
        if (!clicked) {
          const blockReason = await maybeBlockCompany(profileId, e.companyKey, e.company, note);
          if (blockReason) note = blockReason;
        }
      }

      await store.prepare(`
        UPDATE job_evaluations
        SET status=?, tailored_resume_path=?, resume_used=?, applied_at=CASE WHEN ?='Submitted' THEN ${store.sqlNow} ELSE applied_at END,
            match_reasons=?, needs_review_reason=?
        WHERE id = ?
      `).run(appStatus, tailoredPath, path.basename(tailoredPath), appStatus, JSON.stringify(tailoring), note, e.id);

      // Mirror into applications (permanent record + dedup).
      try {
        // 17 columns → 16 `?` params + created_at expression. (A missing `?`
        // here previously made every insert fail silently under an empty catch.)
        const appRes = await store.prepare(`
          INSERT INTO applications (profile_id,company,role_title,role_url,company_key,role_key,role_url_key,ats,bucket,location,salary,match_score,resume_used,status,notes,qa_json,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,${store.sqlNow})${store.PG ? ' RETURNING id' : ''}
        `).run(
          profileId, e.company, e.role_title || e.title, e.role_url || e.url, e.companyKey, e.roleKey, e.roleUrlKey, e.ats,
          e.bucket, e.location, null, e.score, path.basename(tailoredPath), appStatus, note, JSON.stringify(engineResult.warnings || [])
        );
        if (appRes && appRes.lastInsertRowid) {
          try { await store.prepare('UPDATE job_evaluations SET application_id = ? WHERE id = ?').run(appRes.lastInsertRowid, e.id); }
          catch (linkErr) { log(`WARN: could not link application_id for ${e.company}: ${linkErr.message}`); }
        }
      } catch (e2) {
        log(`ERROR: applications mirror insert failed for ${e.company} — ${e.role_title}: ${e2.message}`);
      }

      results.push({ ...e, outcome, note, gateReasons: engineResult.gateReasons, tailoredResume: tailoredPath, shot: engineResult.shot, warnings: engineResult.warnings });
      await page.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    await closeBrowser({ browser, ctx, persistent });
  }

  // ── Report ──────────────────────────────────────────────────────────────
  const { execFile } = require('child_process');
  const reportPath = await generateReport({
    profileId, indiaDiscovered, intlDiscovered, ineligibleDiscovered, indiaSubmitted, intlSubmitted, totalSubmitted,
    results, evaluations, selected, dryRun: DRY_RUN,
  });

  await store.prepare(`
    INSERT INTO daily_runs (profile_id, run_date, india_submitted, international_submitted, india_discovered, international_discovered, status, report_path, created_at)
    VALUES (?, ${store.sqlToday}, ?, ?, ?, ?, 'completed', ?, ${store.sqlNow})
    ON CONFLICT(profile_id, run_date) DO UPDATE SET
      india_submitted=excluded.india_submitted, international_submitted=excluded.international_submitted,
      india_discovered=excluded.india_discovered, international_discovered=excluded.international_discovered,
      status='completed', report_path=excluded.report_path, created_at=${store.sqlNow}
  `).run(profileId, indiaSubmitted, intlSubmitted, indiaDiscovered, intlDiscovered, reportPath);

  log(`=== Daily agent complete === submitted: India=${indiaSubmitted} International=${intlSubmitted} Total=${totalSubmitted} ===`);
  log(`Report: ${reportPath}`);
  process.exit(0);
}

async function generateReport(opts) {
  const { profileId, indiaDiscovered, intlDiscovered, ineligibleDiscovered = 0, indiaSubmitted, intlSubmitted, totalSubmitted, results, evaluations, dryRun } = opts;
  const reportDir = path.join(ROOT, 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  const reportPath = path.join(reportDir, `daily-${stamp}.md`);
  const jsonPath = path.join(reportDir, `daily-${stamp}.json`);

  const submitted = results.filter((r) => r.outcome === 'submitted');
  const needsReview = results.filter((r) => r.outcome === 'needs_review');
  const failed = results.filter((r) => r.outcome === 'failed');
  const dryRunOk = results.filter((r) => r.outcome === 'dry_run');
  const rejected = evaluations.filter((e) => e.reject);
  // `evaluations` holds every eligible job evaluated this run (including the
  // rejected ones) — do NOT add rejected.length again.
  const discoveredAll = evaluations.length;

  const lines = [];
  lines.push('# Daily Job Application Report');
  lines.push(`Date: ${new Date().toISOString().slice(0, 10)}`);
  lines.push(`Mode: ${dryRun ? 'DRY RUN (no submissions)' : 'LIVE'}`);
  lines.push('');
  lines.push('## Summary');
  lines.push(`- Jobs eligible for evaluation: ${discoveredAll}`);
  lines.push(`  - India eligible: ${indiaDiscovered}`);
  lines.push(`  - International eligible: ${intlDiscovered}`);
  lines.push(`- Skipped (ineligible location/role): ${ineligibleDiscovered}`);
  lines.push(`- Jobs rejected (evaluation): ${rejected.length}`);
  lines.push(`- Applications submitted: ${totalSubmitted} (cap ${MAX_TOTAL})`);
  lines.push(`  - India: ${indiaSubmitted} / ${MAX_INDIA}`);
  lines.push(`  - International: ${intlSubmitted} / ${MAX_INTL}`);
  lines.push(`- Resume-match threshold: ${MIN_SCORE}% (hard floor ${MIN_RESUME_MATCH_PCT}%) | Max experience: ${MAX_EXPERIENCE_YEARS} years`);
  lines.push(`- Unfilled slots: India ${Math.max(0, MAX_INDIA - indiaSubmitted)} | International ${Math.max(0, MAX_INTL - intlSubmitted)}`);
  lines.push(`- Needs review: ${needsReview.length} | Failed: ${failed.length}${dryRun ? ` | Dry-run form fills OK: ${dryRunOk.length}` : ''}`);
  lines.push('');

  lines.push('## Submitted Applications');
  if (submitted.length) {
    for (const r of submitted) {
      lines.push(`- **${r.company} — ${r.role_title}** (${r.bucket}, resume match ${r.score}%)`);
      lines.push(`  Location: ${r.location} | URL: ${r.role_url || r.url}`);
      lines.push(`  Resume: ${r.tailoredResume}`);
      if (r.warnings?.length) lines.push(`  Warnings: ${r.warnings.join('; ')}`);
    }
  } else lines.push('(none)');
  lines.push('');

  lines.push('## Needs Your Attention');
  if (needsReview.length) {
    for (const r of needsReview) {
      lines.push(`- **${r.company} — ${r.role_title}** (${r.bucket}, resume match ${r.score}%)`);
      lines.push(`  URL: ${r.role_url || r.url} | Reason: ${r.note || 'unanswered form fields'}`);
      if (r.gateReasons) lines.push(`  Gate reasons: ${r.gateReasons.join('; ')}`);
    }
  } else lines.push('(none)');
  lines.push('');

  // Auto-blocked companies (written to DB this run or in previous runs).
  let autoBlocked = [];
  try {
    autoBlocked = await store.prepare(
      "SELECT company_key, reason FROM company_policy WHERE profile_id = ? AND policy = 'blocked' ORDER BY company_key LIMIT 50"
    ).all(profileId) || [];
  } catch (e) {
    autoBlocked = [];
  }
  if (autoBlocked && autoBlocked.length) {
    lines.push('## Auto-Blocked Companies (will be skipped on future runs)');
    for (const b of autoBlocked) {
      lines.push(`- **${b.company_key}**: ${b.reason}`);
    }
    lines.push('');
  }

  lines.push('## Rejected Jobs (evaluation)');
  if (rejected.length) {
    for (const r of rejected.slice(0, 40)) {
      lines.push(`- **${r.company} — ${r.role_title}** (${r.bucket}, resume match ${r.score}%)`);
      lines.push(`  Reason: ${(r.rejectReason || (r.reasons || []).join('; '))}`);
      lines.push(`  URL: ${r.role_url || r.url}`);
    }
    if (rejected.length > 40) lines.push(`... and ${rejected.length - 40} more`);
  } else lines.push('(none)');
  lines.push('');

  lines.push('## All Evaluated Jobs (score = resume match %)');
  const all = [...evaluations].sort((a, b) => b.score - a.score);
  for (const e of all) {
    const mark = e.reject ? 'REJECTED' : (e.status === 'Submitted' ? 'SUBMITTED' : (e.status === 'Ready' ? 'READY' : e.status));
    lines.push(`- ${mark} | ${e.bucket.padEnd(13)} | resume match ${String(e.score).padStart(3)}% | ${e.company} — ${e.role_title} | ${e.location} | ${e.role_url || e.url}`);
  }

  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');

  const json = {
    date: new Date().toISOString().slice(0, 10), dryRun,
    resumeMatchThreshold: MIN_SCORE, maxExperienceYears: MAX_EXPERIENCE_YEARS,
    indiaDiscovered, intlDiscovered, ineligibleDiscovered, indiaSubmitted, intlSubmitted, totalSubmitted,
    unfilledIndia: Math.max(0, MAX_INDIA - indiaSubmitted),
    unfilledInternational: Math.max(0, MAX_INTL - intlSubmitted),
    submitted, needsReview, failed, rejected, dryRunOk,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2), 'utf8');

  return reportPath;
}

run().catch((err) => {
  console.error('DAILY AGENT FATAL:', err);
  process.exit(2);
});
