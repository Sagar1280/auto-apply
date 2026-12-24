# Autonomous Job Search & Application Agent — Implementation Plan

## 1. Inspection findings

### What already works (reuse, do not rebuild)
- `server/db.js` — SQLite (`node:sqlite`, Node >= 22.5) with `profiles`, `company_alias`, `job_queue`, `applications`, `company_policy`, `app_state`; normalized keys (`company_key`, `role_key`, `role_url_key`) with UNIQUE indexes; skip taxonomy; sync triggers `job_queue -> applications`.
- `server/routes/jobs.js` — fail-closed claim protocol (`claim_token`, `submitted_at` set immediately before the submit click), dedup on URL + (company, role), company policy blocks/cooldowns, 5 submissions/company/day and 10 lifetime ceilings, pause flag.
- `server/routes/profiles.js` — profile CRUD, multipart resume upload, intake gating (work authorization fields + resume present).
- `scripts/lib/answers.js` — shared answer policy, demographic/EEO questions never auto-answered.
- `scripts/lib/{ashby,greenhouse,lever}.js` — Playwright form engines with dry-run, screenshots, `beforeSubmit` fence hook, Greenhouse security-code polling.
- `scripts/scout.js` (Ashby + Greenhouse APIs), `scripts/apply.js` (queue + batch runner), React client, `test/pipeline.test.js`.

### What is missing
- Scout is `usOnly: true` and rejects Indian and most non-US locations; title filters disqualify QA Automation / associate / new-grad / entry-level roles and `classifySkip` permanently skips onsite roles.
- No job description storage, experience/location/work-authorization checks, match score (0-100), or DeepSeek integration.
- Only Ashby + Greenhouse discovery; no Lever postings API, Remote OK, We Work Remotely, Remotive, Jobicy, or config-driven company career/JSON feeds.
- No India vs international classification, eligibility rules, or 5 + 5 daily quotas / 10 total daily cap.
- Single static resume; no resume parsing, factual tailoring, variant selection, or per-application resume association.
- No `Discovered / Evaluated / Rejected / Ready / Submitted / Failed / Needs Review` status lifecycle or daily report.
- SQLite-only persistence: GitHub Actions runners are ephemeral, so history/dedup would be lost; needs PostgreSQL (Supabase/Neon) support.
- No scheduled daily workflow or dry-run-first orchestration.

### Security and correctness risks in the existing code
| Risk | Location | Fix |
|---|---|---|
| Unknown Yes/No questions default to `"yes"` | `scripts/lib/answers.js` `pickYesNo` | Default `null` (skip + flag Needs Review). |
| Unknown required Greenhouse selects/agreements/experience checks default to `"Yes"` / `"Acknowledged"` | `scripts/lib/greenhouse.js` | Remove positive defaults for unknown required fields; fail closed, flag Needs Review. |
| No global pre-submit gate on unmapped required fields across engines | `scripts/apply.js` | Gate submission on `warnings`/`missingFields`/`still_empty_required` and ambiguous outcomes. |
| `cors()` allows any origin | `server/index.js` | Restrict to localhost origins in dev; same-origin only in production. |
| `.apply-browser-profile/` not ignored | `.gitignore` | Add browser profile + tailored reports/private dirs to `.gitignore`. |
| Greenhouse email code in `/tmp/gh_seccode.txt` | `scripts/lib/greenhouse.js` | Default to a private repo-local ignored path. |
| `scout_watcher` builds a shell command with `exec` | `server/services/scout_watcher.js` | Use `execFile` with argument array. |
| `classifySkip` treats `on-site` as permanent | `server/db.js` | Remove onsite from permanent skip taxonomy. |

### Dependencies and environment
- Local: Node v22.22.3 (satisfies >= 22.5), npm 11.19.1, git, Python 3.14 with PyMuPDF available for local PDF inspection.
- Resume source of truth: `C:\Users\Sagar Work\Desktop\Sagar_Murali_Resume.pdf` (most recent, matches stated skills and <1 year experience). Kept in gitignored `uploads/`; never committed.
- Required secrets (env vars, never committed): `DEEPSEEK_API_KEY`, `DATABASE_URL` (Supabase/Neon PostgreSQL for CI), `APP_PASSWORD`, `PROFILE_JSON` (verified candidate facts, base64), `RESUME_BASE64` (original resume).
- DeepSeek API key and PostgreSQL credentials are not present in this environment; the code uses env vars only and the workflow reads GitHub Secrets.

## 2. Implementation stages

### Stage 1 — Safe foundations
1. Add dependencies: `pg`, `pdf-parse`, `pdfkit`, `fast-xml-parser`; scripts for `daily`, `report`, `setup:private`.
2. Fail-closed answer policy and pre-submit required-field gate; remove risky Greenhouse defaults; harden CORS, `.gitignore`, `execFile`, code file path, skip taxonomy.
3. Database schema additions: `job_evaluations` (statuses, score, reasons, bucket, description, tailored resume path), `daily_runs`, extra columns on `applications` (bucket, location, salary, match_score, resume_used, confirmation); PostgreSQL schema + SQLite-compatible `pg` facade so all existing routes work with `DATABASE_URL`.
4. API endpoints: `/api/evaluations/upsert`, `/api/evaluations/claim-ready`, `/api/evaluations/:id`, `/api/quota`, `/api/reports/daily`, `/api/applications` extended fields; server-side 5 India + 5 international + 10 total daily caps.

### Stage 2 — Discovery, evaluation, tailoring
1. `scripts/lib/sources/` — official public APIs/feeds: Ashby posting API, Greenhouse boards API, Lever postings API, Remote OK API, Remotive API, Jobicy API, We Work Remotely RSS, plus config-driven company career/JSON feeds. Polite rate limiting, User-Agent, timeouts, no CAPTCHA/anti-bot bypass.
2. `scripts/lib/location.js` — India vs international-eligible vs ineligible classification; explicit work-authorization gates (never assume "remote" = worldwide).
3. `scripts/lib/matcher.js` — deterministic rule-based title/experience/skill scoring + rejection reasons; 0-100 score.
4. `scripts/lib/deepseek.js` — structured JD evaluation and truthful question assistance; strictly grounded in verified profile facts; hard block on legal/sponsorship/demographic guesses.
5. `scripts/lib/resume.js` — extract original resume text (verbatim source of truth), select/create factual tailored variant by reordering original factual sections/bullets, save per-application PDF in gitignored `uploads/tailored/`, fall back to original on any parse error.
6. `scripts/lib/private-profile.js` + `config/profile.example.json` — load verified candidate facts from gitignored private JSON / env secret; seed from the resume with only verified data.

### Stage 3 — Orchestration, reporting, scheduling
1. `scripts/daily.js` — discover -> dedupe -> evaluate -> rank -> select up to 5 India + 5 international (score >= 70) -> tailor resume -> apply via the existing ATS engines with the claim protocol -> verify submission -> record status -> generate report. `--dry-run` performs all steps except submission.
2. `scripts/report.js` — daily Markdown + JSON report with discovered/submitted/rejected/needs-review tables, reasons, URLs, unfilled slots.
3. `.github/workflows/daily-auto-apply.yml` — scheduled daily run, Node 22, Playwright Chromium, restore private profile + resume from GitHub Secrets, DATABASE_URL, dry-run by default unless `ENABLE_LIVE_APPLY` is set to `true`.
4. Update README with setup, secrets, local & CI usage, and safety properties.

### Stage 4 — Tests and dry-run verification
- Unit tests: job matching, duplicate detection, location classification, work-authorization gating, daily quota enforcement, application tracking, report generation, PostgreSQL SQL facade translation.
- Integration/dry-run test over mocked sources + mocked DeepSeek to validate the complete workflow without submitting.
- Local setup: copy resume to gitignored `uploads/`, create gitignored private profile, run `npm test`, `npm run daily -- --dry-run`, and `npm run doctor`.

## 3. Safety invariants (non-negotiable)
- Never submit without a confirmed submission signal from the ATS; uncertain outcomes become `Needs Review` and block re-apply.
- Never guess work authorization, sponsorship, legal declarations, demographics, or missing mandatory answers.
- Never apply twice to the same job (URL + company/role dedup in DB with UNIQUE indexes).
- Never exceed 5 India + 5 international + 10 total successful applications per day (enforced server-side).
- Never commit secrets, resume, private profile, or browser session data.
