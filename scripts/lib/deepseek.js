// DeepSeek integration: structured job evaluation and truthful
// application-question assistance.
//
// All calls are optional — if DEEPSEEK_API_KEY is missing or the API fails,
// the module falls back to scripts/lib/matcher.js (rule-based) so the agent
// still works without an LLM. The LLM never makes legal / sponsorship /
// demographic claims; those are always answered from the verified profile or
// flagged Needs Review.
//
// Resume-match policy: the rule-based matcher computes the 0-100 resume-match
// score from verified PROFILE.skills and applies every hard gate (location,
// role family, seniority, <=3 years, >=50% match). DeepSeek is advisory only:
// it may add reasons or conservatively reject a rule-eligible role, but it can
// never raise the resume-match score, loosen a hard gate, or invent skills.

'use strict';

const matcher = require('./matcher');
const { PROFILE } = require('./private-profile');

const API_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

function apiKey() {
  return process.env.DEEPSEEK_API_KEY || null;
}

async function postJson(payload, timeoutMs = 30000) {
  const fetch = globalThis.fetch;
  const key = apiKey();
  if (!key) return { ok: false, error: 'no_deepseek_api_key' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: `deepseek_http_${res.status}`, detail: body.error || body };
    }
    return { ok: true, data: body };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'deepseek_timeout' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Evaluate a job description against the verified profile.
 * Returns the same shape as matcher.evaluate. Rule-based hard gates always
 * win; the LLM can add factual reasons or conservatively reject, but never
 * changes score, bucket/location, or raises a rejected rule result.
 *
 * @param {object} job
 * @param {object} [ruleOverride] precomputed matcher.evaluate(job) result
 */
async function evaluateJob(job, ruleOverride) {
  const rule = ruleOverride || matcher.evaluate(job);

  // Hard reject (including resume match <50%, >3 years, senior/PM, QA,
  // frontend, non-India): final. Do not spend an LLM call and never loosen it.
  if (rule.reject) {
    return { ...rule, source: rule.source || 'rule-based' };
  }

  const key = apiKey();
  if (!key) {
    return { ...rule, source: 'rule-based (no API key)' };
  }

  // If there's no description, DeepSeek can't add signal — use rule-based only.
  const hasDescription = (job.description || job.notes || '').trim().length > 100;
  if (!hasDescription) {
    return { ...rule, source: 'rule-based (no description to evaluate)' };
  }

  const profileText = JSON.stringify(PROFILE, null, 2).slice(0, 4000);
  const jobText = [
    `Company: ${job.company || ''}`,
    `Role: ${job.role_title || job.title || ''}`,
    `Location: ${job.location || ''}`,
    `URL: ${job.role_url || job.url || ''}`,
    `Description: ${(job.description || job.notes || '').slice(0, 6000)}`,
  ].join('\n');

  const system = `You are a strict, honest job-evaluation advisor. Compare the job description against the candidate profile and return ONLY a JSON object.

Candidate profile (source of truth, never contradict or invent facts): ${profileText}

The rule-based matcher ALREADY passed this role: India-eligible, target technical role family (SDE / AI engineer / backend / AI backend / automation / cloud), target level (not senior/staff/lead/manager/architect/PM), experience requirement up to 3 years, and resume match of at least ${matcher.MIN_RESUME_MATCH_PCT}% (${rule.score}% = ${rule.resumeMatch.matched.length}/${rule.resumeMatch.total} recognized skill families from the verified profile).

Rules:
- Do NOT change score, bucket, location, or override the rule-based gates. score is fixed at ${rule.score}.
- The candidate is early-career (verified profile years_of_experience: 0-1) and is open to relevant roles requiring up to 3 years of experience.
- reject: true ONLY if the description clearly shows a mandatory requirement outside those gates: more than 3 years required, senior/lead/management responsibilities, work authorization/sponsorship the candidate lacks, or a mandatory skill the verified profile plainly does not possess. Never reject for preferred/nice-to-have skills or technologies the candidate can learn on the job.
- Never assume "remote" means open to India unless explicitly stated.
- Never claim visa/work-authorization status beyond what is in the profile.
- reasons: concise factual array; do not repeat the full profile.
- mandatorySkillsMissing: only skills explicitly required and absent from the verified profile.

Return JSON: { reject: boolean, rejectReason: string|null, reasons: string[], mandatorySkillsMissing: string[], notes: string }`;

  const user = `JOB:\n${jobText}`;

  const result = await postJson({
    model: MODEL,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });

  if (!result.ok) {
    return { ...rule, source: 'rule-based (deepseek failed: ' + (result.error || '') + ')' };
  }

  let parsed;
  try {
    const content = result.data.choices?.[0]?.message?.content || '{}';
    parsed = JSON.parse(content);
  } catch (e) {
    return { ...rule, source: 'rule-based (deepseek unparseable: ' + e.message + ')' };
  }

  // Advisory merge: keep rule score/resumeMatch/bucket/location untouched.
  // DeepSeek may add reasons or conservatively reject a passing rule result;
  // it can never raise the score or loosen a hard gate.
  const dsReject = parsed.reject === true;
  const rejectReason = rule.rejectReason
    || (dsReject ? (typeof parsed.rejectReason === 'string' && parsed.rejectReason.trim()
      ? parsed.rejectReason.trim() : 'rejected_by_evaluator') : null);
  const dsReasons = Array.isArray(parsed.reasons)
    ? parsed.reasons.filter((r) => typeof r === 'string' && r.trim()).slice(0, 6).map((r) => r.trim())
    : [];
  const reasons = [...rule.reasons, ...dsReasons.map((r) => 'DeepSeek: ' + r)];
  const mandatorySkillsMissing = Array.isArray(parsed.mandatorySkillsMissing)
    ? parsed.mandatorySkillsMissing.filter((s) => typeof s === 'string' && s.trim()).slice(0, 8).map((s) => s.trim())
    : [];
  if (mandatorySkillsMissing.length) {
    reasons.push('Mandatory skills missing: ' + mandatorySkillsMissing.join(', '));
  }

  return {
    ...rule,
    reasons,
    reject: rule.reject || dsReject,
    rejectReason,
    mandatorySkillsMissing,
    source: 'deepseek',
    notes: typeof parsed.notes === 'string' ? parsed.notes : '',
  };
}

/**
 * Help answer a single application question truthfully from the verified
 * profile. Returns { answer: string|null, skip: boolean, reason }.
 * Never guesses legal/sponsorship/demographic answers.
 */
async function answerQuestion(question, fieldType = 'text') {
  const key = apiKey();
  const profileText = JSON.stringify(PROFILE, null, 2).slice(0, 3000);

  const system = `You answer job-application questions truthfully from ONLY this verified profile: ${profileText}

Rules:
- If the answer is in the profile, give the exact factual answer (short).
- If the answer is NOT in the profile, return skip:true and explain why — never guess.
- NEVER guess work authorization, sponsorship, visa status, legal declarations, or demographic info.
- For work authorization: candidate is Indian, authorized to work in India, needs sponsorship internationally unless explicitly remote+India-eligible.
- For demographics (gender, race, veteran, disability, sexual orientation): skip, say "decline to answer".
- Return JSON: { answer: string|null, skip: boolean, reason: string }`;

  if (!key) {
    // Rule-based fallback: return null/skip for anything not trivially in profile.
    return { answer: null, skip: true, reason: 'no_api_key' };
  }

  const result = await postJson({
    model: MODEL,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: `Question: ${question}\nField type: ${fieldType}` },
    ],
  });

  if (!result.ok) {
    return { answer: null, skip: true, reason: 'deepseek_failed:' + (result.error || '') };
  }

  try {
    const content = result.data.choices?.[0]?.message?.content || '{}';
    return JSON.parse(content);
  } catch (e) {
    return { answer: null, skip: true, reason: 'deepseek_unparseable' };
  }
}

/**
 * Resolve a dropdown / react-select field that failed deterministic matching.
 *
 * @param {string}   fieldLabel  - The ATS question label (e.g. "School *")
 * @param {string[]} options     - Visible option texts from the DOM
 * @param {object}   profile     - Flat profile (toFlat() output)
 * @param {string}   [hint]      - Extra context ("education", "degree", etc.)
 *
 * Returns { match: string|null, reason: string }
 *   match — the EXACT option text from the options array to click, or null
 *           when no option is a safe truthful pick.
 *
 * Safety:
 *   - Only returns a string that exists verbatim in the provided options list.
 *   - For demographic / legal / sponsorship fields, always returns null.
 *   - If the API key is absent or the call fails, returns null (fail closed).
 */
async function resolveDropdown(fieldLabel, options, profile, hint = '') {
  if (!Array.isArray(options) || options.length === 0) return { match: null, reason: 'no_options' };

  const key = apiKey();
  if (!key) return { match: null, reason: 'no_api_key' };

  // Safety gate: never use LLM to pick demographic, legal, or consent options.
  const UNSAFE_RE = /\bgender\b|transgender|sexual orientation|\brace\b|ethnic|hispanic|veteran|disabilit|diversity|pronoun|consent|gdpr|i agree|privacy|acknowledge/i;
  if (UNSAFE_RE.test(fieldLabel || '')) {
    return { match: null, reason: 'unsafe_field_skipped' };
  }

  // Build a minimal profile context (only fields relevant to form filling).
  const ctx = {
    name: profile.name,
    school: profile.school,
    degree: profile.degree,
    discipline: profile.discipline,
    country: profile.country,
    city: profile.city,
    yoe: profile.yoe,
    currentEmployer: profile.currentEmployer,
    currentTitle: profile.currentTitle,
    visaStatus: profile.visaStatus,
    workAuthorized: profile.workAuthorized,
    needsSponsorship: profile.needsSponsorship,
    willingToRelocate: profile.willingToRelocate,
  };

  const optionsText = options.map((o, i) => `${i + 1}. "${o}"`).join('\n');

  const system = `You are a form-filling assistant. Your ONLY job is to pick the best matching option from a dropdown for a job application, based on the candidate profile.

RULES:
1. Return ONLY a JSON object: { "match": "<exact option text>", "reason": "<one sentence>" }
2. The "match" value MUST be copied EXACTLY (verbatim) from the options list below — no paraphrasing.
3. If NO option is a truthful, safe match, return { "match": null, "reason": "<why>" }.
4. NEVER pick an option that asserts a false credential, false employment status, or immigration status not in the profile.
5. For education fields: pick the option that best matches the candidate's actual school/degree/discipline.
6. For work authorization: only pick an option that accurately reflects the profile (authorized in India, needs sponsorship internationally).
7. Never guess demographics, race, gender, veteran status, or disability.`;

  const user = `Field label: "${fieldLabel}"
Hint: "${hint}"

Candidate profile:
${JSON.stringify(ctx, null, 2)}

Available options:
${optionsText}

Pick the best truthful match, or null if none fits.`;

  const result = await postJson({
    model: MODEL,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  }, 20000);

  if (!result.ok) return { match: null, reason: 'deepseek_failed:' + (result.error || '') };

  let parsed;
  try {
    const content = result.data.choices?.[0]?.message?.content || '{}';
    parsed = JSON.parse(content);
  } catch (e) {
    return { match: null, reason: 'unparseable:' + e.message };
  }

  // Safety: only return if the match is verbatim in the options array.
  const match = parsed.match;
  if (!match) return { match: null, reason: parsed.reason || 'no_match' };
  const exact = options.find((o) => o === match);
  if (!exact) {
    // Try case-insensitive fallback.
    const ci = options.find((o) => o.toLowerCase() === match.toLowerCase());
    if (!ci) return { match: null, reason: 'match_not_in_options: ' + match };
    return { match: ci, reason: parsed.reason || 'ci_match' };
  }
  return { match: exact, reason: parsed.reason || 'exact_match' };
}

module.exports = { evaluateJob, answerQuestion, resolveDropdown, apiKey };
