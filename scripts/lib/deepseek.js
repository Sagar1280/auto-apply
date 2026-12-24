// DeepSeek integration: structured job evaluation and truthful
// application-question assistance.
//
// All calls are optional — if DEEPSEEK_API_KEY is missing or the API fails,
// the module falls back to scripts/lib/matcher.js (rule-based) so the agent
// still works without an LLM. The LLM never makes legal / sponsorship /
// demographic claims; those are always answered from the verified profile or
// flagged Needs Review.

'use strict';

const fetch = globalThis.fetch;
const matcher = require('./matcher');
const { PROFILE } = require('./private-profile');

const API_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

function apiKey() {
  return process.env.DEEPSEEK_API_KEY || null;
}

async function postJson(payload, timeoutMs = 30000) {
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
 * Returns the same shape as matcher.evaluate, potentially refined by the LLM.
 * Never invents facts; on any failure falls back to rule-based matching.
 */
async function evaluateJob(job) {
  const rule = matcher.evaluate(job);

  const key = apiKey();
  if (!key) {
    rule.source = 'rule-based (no API key)';
    return rule;
  }

  const profileText = JSON.stringify(PROFILE, null, 2).slice(0, 4000);
  const jobText = [
    `Company: ${job.company || ''}`,
    `Role: ${job.role_title || job.title || ''}`,
    `Location: ${job.location || ''}`,
    `URL: ${job.role_url || job.url || ''}`,
    `Description: ${(job.description || job.notes || '').slice(0, 6000)}`,
  ].join('\n');

  const system = `You are a strict, honest job-evaluation agent. Compare the job description against the candidate profile and return ONLY a JSON object.

Candidate profile (source of truth, never contradict): ${profileText}

Rules:
- score: 0-100 integer. Prefer >=70 for relevant junior (<1 yr exp) SDE/backend/fullstack/QA-automation/AI-automation roles.
- reject: true only if the role requires substantially MORE experience (<1 yr candidate), a work authorization the candidate lacks, a mandatory skill the candidate plainly does not possess, or a location the candidate cannot work in.
- Never assume "remote" means open to India unless it explicitly says so.
- Never claim visa/work-authorization status beyond what's in the profile.
- reasons: short, factual array.
- mandatorySkillsMissing: skills clearly required but absent from profile.

Return JSON: { score, reject, rejectReason, reasons: string[], mandatorySkillsMissing: string[], bucket: "india"|"international"|"ineligible", location, notes }`;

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
    rule.source = 'rule-based (deepseek failed: ' + (result.error || '') + ')';
    return rule;
  }

  let parsed;
  try {
    const content = result.data.choices?.[0]?.message?.content || '{}';
    parsed = JSON.parse(content);
  } catch (e) {
    rule.source = 'rule-based (deepseek unparseable: ' + e.message + ')';
    return rule;
  }

  // Merge: LLM refines score/reasons, but hard rejects from rules always win.
  const score = Number.isInteger(parsed.score) ? parsed.score : rule.score;
  const reject = parsed.reject === true || rule.reject;
  const rejectReason = rule.rejectReason || parsed.rejectReason || null;
  const reasons = Array.isArray(parsed.reasons) ? parsed.reasons : rule.reasons;

  return {
    score: Math.min(100, Math.max(0, score)),
    reasons,
    reject,
    rejectReason,
    bucket: parsed.bucket || rule.bucket,
    location: parsed.location || rule.location,
    mandatorySkillsMissing: Array.isArray(parsed.mandatorySkillsMissing) ? parsed.mandatorySkillsMissing : [],
    source: 'deepseek',
    notes: parsed.notes || '',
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

module.exports = { evaluateJob, answerQuestion, apiKey };
