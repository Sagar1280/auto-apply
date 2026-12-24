// Rule-based job matching (0–100). Deterministic and testable; DeepSeek
// (scripts/lib/deepseek.js) can override/refine the score and reasons.
//
// Target roles (<1 year experience): SDE 1, Software Engineer, Java Developer,
// Backend Developer, Full Stack Developer, Automation Engineer / QA Automation,
// AI Automation Engineer, Junior AI Engineer, Software Development Engineer.
//
// Hard rejects:
//   1. Seniority mismatch (senior/staff/principal/director/manager/lead/head/vp/
//      architect, or an explicit minimum of 3+ years experience).
//   2. Work authorization / location not met.
//   3. Mandatory skills the profile does not possess (clear stack mismatch).

'use strict';

const { classifyLocation } = require('./location');

// Target role keywords (matched against the job title).
const TITLE_RE = /\b(software\s*engineer|swe\b|sde\b|software\s*development\s*engineer|java\s*developer|backend\s*(engineer|developer)|full.?stack\s*(engineer|developer)|automation\s*engineer|qa\s*automation|sdet|ai\s*automation\s*engineer|junior\s*ai\s*engineer|ai\s*engineer|machine\s*learning\s*engineer|ml\s*engineer|backend\s*developer|full[- ]stack\s*developer)\b/i;

// Seniority / experience disqualifiers (title-level).
const SENIOR_TITLE_RE = /\b(senior|staff|principal|distinguished|director|manager|lead\b|head of|vp\b|chief|architect|engineering manager|team lead|tech lead)\b/i;
// Explicit minimum years in title/description.
const MIN_YEARS_RE = /\b(3\s*[\+\-]\s*years|4\s*[\+\-]\s*years|5\s*[\+\-]\s*years|7\s*[\+\-]\s*years|minimum of\s*\d+\s*years|at least\s*\d+\s*years)\b/i;
// Entry-level / junior friendly signals (never disqualify).
const JUNIOR_RE = /\b(intern|internship|new.?grad|university.?grad|entry.?level|junior|associate|fresher|0.?[- ]?2\s*years|1\s*year|less than\s*2\s*years|0[- ]1\s*year)\b/i;

// Mandatory stack-mismatch detectors: a role whose PRIMARY stack is a
// technology the profile does not know (and it's not a generalist SDE role).
const STACK_MISMATCH_RE = /\b(ruby\s*on\s*rails|ruby developer|ios developer|iphone|android developer|kotlin developer|swift developer|flutter developer|mobile engineer|embedded\s*(engineer|developer)|firmware|hardware\s*engineer|sap\s*(abap|fi|mm|sd)|salesforce\s*developer|abap developer)\b/i;

// Skills the profile actually possesses (verbatim from resume).
const PROFILE_SKILLS = [
  'java','javascript','typescript','node.js','nodejs','express','spring boot','spring','react','next.js','nextjs',
  'playwright','mcp','model context protocol','langchain','rag','ai agents','llm','rest api','rest apis','websockets',
  'mysql','postgresql','postgres','elasticsearch','git','github','maven','jenkins','kibana','c++','python','sql',
  'oop','data structures','algorithms','system design','multithreading','dbms','operating systems',
];

function skillOverlap(text) {
  const t = text.toLowerCase();
  const found = new Set();
  for (const s of PROFILE_SKILLS) {
    if (t.includes(s.toLowerCase())) found.add(s);
  }
  return found;
}

function titleScore(title) {
  if (!title) return 0;
  if (SENIOR_TITLE_RE.test(title)) return 0; // hard reject handled by caller
  if (TITLE_RE.test(title)) return 30;
  if (JUNIOR_RE.test(title) && /engineer|developer|analyst|intern/i.test(title)) return 12;
  return 6; // generic technical role, low relevance
}

function experienceScore(title, description) {
  const t = (title || '').toLowerCase();
  const d = (description || '').toLowerCase();
  const combined = t + ' ' + d;
  if (MIN_YEARS_RE.test(combined)) return 0; // explicit 3+ years minimum
  if (JUNIOR_RE.test(combined)) return 25;
  if (/entry.?level|0.?[- ]?2|1 year|less than 2|fresher/i.test(combined)) return 25;
  // No explicit experience signal: neutral.
  return 12;
}

function skillsScore(title, description) {
  const found = skillOverlap((title || '') + ' ' + (description || ''));
  const n = found.size;
  if (n >= 8) return 25;
  if (n >= 5) return 20;
  if (n >= 3) return 15;
  if (n >= 1) return 8;
  return 0;
}

function locationScore(job) {
  const { bucket, eligible } = classifyLocation(job);
  if (!eligible) return 0;
  if (bucket === 'india') return 10;
  return 8; // international eligible, slightly lower due to sponsorship friction
}

function salaryScore(description) {
  const d = (description || '').toLowerCase();
  // Prefer >₹12 LPA when disclosed, but do NOT reject solely for undisclosed.
  const inrRe = /(?:₹|rs\.?|inr|lpa)\s*(\d+(?:\.\d+)?)\s*(\s*[-–to]\s*(\d+(?:\.\d+)?)?)?\s*(lpa|lakh|per annum)/i;
  const m = d.match(inrRe);
  if (m) {
    const top = parseFloat(m[3] || m[1]);
    if (top >= 12) return 10;
    if (top >= 8) return 6;
    return 4;
  }
  // Undisclosed salary: neutral, not penalized.
  return 5;
}

/**
 * Evaluate a job against the profile.
 * Returns { score (0-100), reasons: string[], reject: boolean, rejectReason }
 */
function evaluate(job) {
  const title = job.role_title || job.title || '';
  const description = job.description || job.notes || '';
  const reasons = [];

  // ── Hard rejects ─────────────────────────────────────────────────────────
  const loc = classifyLocation(job);
  if (!loc.eligible) {
    return { score: 0, reasons: [loc.reason], reject: true, rejectReason: loc.reason, bucket: loc.bucket, location: loc.location };
  }
  if (SENIOR_TITLE_RE.test(title)) {
    return { score: 0, reasons: ['Senior/staff/lead/manager role — exceeds <1 year experience'], reject: true, rejectReason: 'seniority_mismatch', bucket: loc.bucket, location: loc.location };
  }
  if (MIN_YEARS_RE.test((title + ' ' + description).toLowerCase())) {
    return { score: 0, reasons: ['Requires 3+ years minimum experience'], reject: true, rejectReason: 'experience_minimum', bucket: loc.bucket, location: loc.location };
  }
  if (STACK_MISMATCH_RE.test((title + ' ' + description).toLowerCase())) {
    return { score: 0, reasons: ['Primary stack not in profile (clear skill mismatch)'], reject: true, rejectReason: 'stack_mismatch', bucket: loc.bucket, location: loc.location };
  }

  // ── Scoring ──────────────────────────────────────────────────────────────
  const tScore = titleScore(title);
  const eScore = experienceScore(title, description);
  const sScore = skillsScore(title, description);
  const lScore = locationScore(job);
  const saScore = salaryScore(description);

  const score = Math.min(100, Math.round(tScore + eScore + sScore + lScore + saScore));

  if (tScore === 0) reasons.push('Title not among target roles');
  else if (tScore >= 25) reasons.push('Strong role-title match');
  else reasons.push('Weak role-title match');

  if (eScore >= 20) reasons.push('Entry-level / junior suitable');
  else if (eScore === 0) reasons.push('Explicit experience minimum');
  else reasons.push('Experience level unspecified');

  const found = skillOverlap((title || '') + ' ' + description);
  if (found.size > 0) reasons.push('Skill overlap: ' + [...found].slice(0, 6).join(', '));
  else reasons.push('No detected skill overlap');

  reasons.push(`Location: ${loc.reason}`);

  if (saScore >= 8) reasons.push('Salary meets preference');
  else if (saScore === 5) reasons.push('Salary not disclosed (not penalized)');
  else reasons.push('Salary disclosed below preference');

  return {
    score, reasons, reject: false, rejectReason: null,
    bucket: loc.bucket, location: loc.location,
    breakdown: { title: tScore, experience: eScore, skills: sScore, location: lScore, salary: saScore },
    skillsFound: [...found],
  };
}

module.exports = { evaluate, skillOverlap, titleScore, experienceScore, skillsScore, locationScore, salaryScore, classifyLocation };
