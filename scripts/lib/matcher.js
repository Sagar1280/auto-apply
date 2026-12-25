// Rule-based job matching (0–100). Deterministic and testable; DeepSeek
// (scripts/lib/deepseek.js) can override/refine the score and reasons.
//
// Target roles (6 months of experience, open to 1–2 year requirements): SDE 1, Software Engineer, Java Developer,
// Backend Developer, Full Stack Developer, Automation Engineer / QA Automation,
// AI Automation Engineer, Junior AI Engineer, Software Development Engineer.
//
// Hard rejects:
//   1. Seniority mismatch or an explicit minimum above 2 years.
//   2. Work authorization / location not met.
//   3. Mandatory skills the profile does not possess (clear stack mismatch).

'use strict';

const { classifyLocation } = require('./location');

// Target role keywords (matched against the job title).
// Covers: SDE, backend, full-stack, AI/ML, automation, devops, QA automation.
// EXCLUDED: pure frontend developer, pure QA/manual testing, UI developer.
const TITLE_RE = /\b(software\s*(?:development|test(?:ing)?)?\s*engineer|swe|sde|(?:java|javascript|typescript|python|node\.?js|backend|back.end|full.?stack|ai\s*automation|test\s*automation|automation|applied\s*ai|generative\s*ai|genai|ai|llm|machine\s*learning|ml|data|integration|developer productivity|api|product|devops|platform|site\s*reliability|sre|cloud|infrastructure)\s*(?:engineer|developer)|qa\s*automation|sdet)\b/i;

// Pure frontend / UI roles — rejected unless combined with backend/full-stack.
const FRONTEND_ONLY_RE = /\b(front.?end\s+developer|ui\s+developer|react\s+developer|angular\s+developer|vue\s+developer|frontend\s+engineer(?!\s*[,/&].*(?:backend|full.?stack|api)))\b/i;

// Pure QA / manual testing — rejected. QA automation is allowed (caught by TITLE_RE).
const QA_MANUAL_RE = /\b(quality\s+assurance\s+analyst|manual\s+test(?:er|ing)|qa\s+analyst|qa\s+tester|test\s+analyst|testing\s+engineer(?!.*automat)|quality\s+engineer(?!.*automat))\b/i;

// Seniority / experience disqualifiers (title-level).
const SENIOR_TITLE_RE = /\b(senior|staff|principal|distinguished|director|manager|lead|head of|vp|chief|architect|mid[\s-]*level)\b/i;
const ADVANCED_LEVEL_RE = /\b(?:engineer|developer|sde|swe)\s+(?:III|IV|V|VI|[3-9])\b/i;
function plainText(value) {
  return String(value || '').replace(/&amp;/gi, '&').replace(/&nbsp;/gi, ' ')
    .replace(/&#(?:x([\da-f]+)|(\d+));/gi, (_, hex, dec) => {
      const n = parseInt(hex || dec, hex ? 16 : 10);
      return n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }).replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
// Explicit minimum years in title/description.
function minimumYears(text) {
  text = plainText(text);
  const years = [];
  // Read the lower bound of ranges and explicit minimums, including 2+ years.
  const re = /\b(\d+(?:\.\d+)?)\s*(?:\+\s*|(?:[-–—]|to)\s*\d+(?:\.\d+)?\s*|\s+)(?:years?|yrs?)\b/gi;
  for (const match of (text || '').matchAll(re)) {
    const context = (text || '').slice(Math.max(0, match.index - 25), match.index + match[0].length + 25);
    if (!/preferred|nice.to.have|our (?:company|team)|we have|founded/i.test(context)) years.push(Number(match[1]));
  }
  return years.length ? Math.max(...years) : null;
}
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
    const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i').test(t)) found.add(s);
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
  if (minimumYears(combined) > 2) return 0;
  if (JUNIOR_RE.test(combined) || minimumYears(combined) !== null) return 25;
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
  const description = plainText(job.description || job.notes || '');
  const reasons = [];

  // ── Hard rejects ─────────────────────────────────────────────────────────
  const loc = classifyLocation(job);
  if (!loc.eligible) {
    return { score: 0, reasons: [loc.reason], reject: true, rejectReason: loc.reason, bucket: loc.bucket, location: loc.location };
  }
  if (SENIOR_TITLE_RE.test(title) || ADVANCED_LEVEL_RE.test(title)) {
    return { score: 0, reasons: ['Senior/staff/lead/manager title is outside the target level'], reject: true, rejectReason: 'seniority_mismatch', bucket: loc.bucket, location: loc.location };
  }
  if (!TITLE_RE.test(title)) {
    return { score: 0, reasons: ['Role title is outside the target engineering roles'], reject: true, rejectReason: 'role_mismatch', bucket: loc.bucket, location: loc.location };
  }
  // Reject pure frontend developer roles (no backend/full-stack signal in title).
  if (FRONTEND_ONLY_RE.test(title) && !/backend|full.?stack|api|node|server/i.test(title)) {
    return { score: 0, reasons: ['Pure frontend/UI developer role — not in target scope'], reject: true, rejectReason: 'frontend_only', bucket: loc.bucket, location: loc.location };
  }
  // Reject pure manual QA roles.
  if (QA_MANUAL_RE.test(title)) {
    return { score: 0, reasons: ['Pure manual QA/testing role — not in target scope (QA automation is fine)'], reject: true, rejectReason: 'manual_qa_only', bucket: loc.bucket, location: loc.location };
  }
  if (minimumYears(title + ' ' + description) > 2) {
    return { score: 0, reasons: ['Requires more than 2 years of experience'], reject: true, rejectReason: 'experience_minimum', bucket: loc.bucket, location: loc.location };
  }
  if (STACK_MISMATCH_RE.test(title)) {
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

module.exports = { evaluate, skillOverlap, titleScore, experienceScore, skillsScore, locationScore, salaryScore, classifyLocation, minimumYears, isTargetTitle: (title) => {
  if (!title) return false;
  if (SENIOR_TITLE_RE.test(title) || ADVANCED_LEVEL_RE.test(title)) return false;
  if (FRONTEND_ONLY_RE.test(title) && !/backend|full.?stack|api|node|server/i.test(title)) return false;
  if (QA_MANUAL_RE.test(title)) return false;
  return TITLE_RE.test(title);
}};
