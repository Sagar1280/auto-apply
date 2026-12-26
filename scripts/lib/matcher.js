// Rule-based job matching for the India-only daily agent.
//
// Eligibility (hard filters):
//   1. Location — India-based roles (or explicitly worldwide-remote roles open
//      to India; international applications are currently disabled by
//      MAX_INTL = 0).
//   2. Role family — SDE / software engineer (incl. full-stack), AI engineer,
//      backend / AI backend, automation (incl. QA Automation and SDET), and
//      cloud / DevOps / platform / SRE / infrastructure. Leadership/PM roles,
//      pure frontend/UI, manual QA, and unrelated role families are rejected.
//   3. Level — SDE-1/SDE-2 / Engineer I-II / junior/entry level. Senior/staff/
//      lead/manager/architect and SDE-3+/Engineer III+ are rejected.
//   4. Experience — roles requiring up to 3 years are eligible; an explicit
//      minimum above 3 years is rejected.
//   5. Resume match — at least 50% of the recognized technical skill families
//      in the job title + description must be present in the verified
//      candidate profile. The resume-match percentage is the `score` (0-100).
//
// Candidate skills come only from the verified profile (private/profile.json
// or PROFILE_JSON env, never invented). Skill families that the candidate does
// not have still count in the denominator (e.g. AWS, Docker, Kubernetes).

'use strict';

const { classifyLocation } = require('./location');

const MIN_RESUME_MATCH_PCT = 50;
const MAX_EXPERIENCE_YEARS = 3;

// Target role keywords (matched against the job title).
// Policy families: SDE / software engineer/developer (incl. full-stack),
// backend, AI/ML/GenAI, automation, cloud/DevOps/platform/SRE/infrastructure.
// QA Automation and SDET are also allowed. Pure frontend/UI, manual QA, and
// leadership/PM roles are excluded by dedicated checks below.
const TITLE_RE = /\b(?:software\s*(?:(?:development|test(?:ing)?)\s*)?(?:engineer|developer)|swe(?:\s*[-–— ]?\s*(?:1|2|i{1,2}))?|sde(?:\s*[-–— ]?\s*(?:1|2|i{1,2}))?|(?:java|javascript|typescript|python|node\.?js|spring(?:\s*boot)?|backend|back.end|full.?stack|api|ai\s+automation|test\s+automation|automation|applied\s+ai|generative\s+ai|genai|agentic(?:\s+ai)?|rag|prompt|artificial\s+intelligence|ai\s+agents?|ai|llm|machine\s+learning|mlops|ml|devops|platform|site\s+reliability|sre|cloud|infrastructure)(?:\s+(?:software|systems?|applications?))?\s*(?:engineer|developer)|automation\s+(?:(?:qa|test)\s+)?(?:engineer|developer|tester)|automated\s+qa(?:\s+(?:engineer|developer|tester))?|qa\s*automation(?:\s+(?:engineer|developer|tester|analyst))?|qa\s+(?:engineer|developer|tester)\b[^;|]*\b(?:automat(?:ion|ed|or)|sdet)|sdet)\b/i;

// Backend/full-stack signals that make a title eligible even when it mentions
// a frontend technology (e.g. "Full Stack Engineer (React/Node)").
// Word boundaries prevent "Capital" matching "api" or "Rapid" matching "api".
const NON_FRONTEND_SIGNAL_RE = /\b(?:backend|back[\s-]?end|full[\s-]?stack|api|node|server)\b/i;

// Pure frontend / UI roles — rejected unless combined with backend/full-stack.
const FRONTEND_ONLY_RE = /\b(?:front[\s-]?end|ui|ux|react(?:\s+(?:js|native|developer|engineer))?|angular(?:\s+(?:developer|engineer))?|vue(?:\s+(?:js|developer|engineer))?)\b/i;

// QA / manual testing — rejected unless the title signals automation.
// "QA Engineer" (plain) and "SDET- QA Engineer" are rejected; "QA Automation
// Engineer", "Automation QA Engineer", "QA Tester - Automation" and "SDET"
// are allowed.
const QA_TOKEN_RE = /\b(?:qa|quality\s+assurance)\b/i;
const QA_MANUAL_RE = /\b(?:manual\s+test(?:er|ing)?|qa\s+analyst|test\s+analyst|quality\s+engineer|testing\s+engineer|tester)\b/i;
const AUTOMATION_RE = /\bautomat(?:ion|ed)\b/i;

function isQaRole(title) {
  if (AUTOMATION_RE.test(title)) return false;
  return QA_TOKEN_RE.test(title) || QA_MANUAL_RE.test(title);
}

// Seniority / leadership disqualifiers (title-level).
const SENIOR_TITLE_RE = /\b(?:senior|sr|staff|principal|distinguished|fellow|director|manager|management|lead|leader|leadership|head\s+of|vp|vice\s+president|chief|architect|mid[\s-]*level|product\s+owner|scrum\s+master|president|founder|co-?founder)\b/i;
// SDE-3 / Engineer III / Developer 4 / SDET-3 / SDE-III / SDE3 / SWE-3 etc.
// SDE-1/2, SDET-1/2 and Engineer I/II remain valid target levels.
const ADVANCED_LEVEL_RE = /\b(?:sde|swe|sdet|(?:software\s+(?:development\s+)?)?(?:engineer|developer))\s*[-–—:]?\s*(?:III|IV|VI{0,3}|IX|X|[3-9]|1\d)\b/i;

function plainText(value) {
  return String(value || '').replace(/&amp;/gi, '&').replace(/&nbsp;/gi, ' ')
    .replace(/&#(?:x([\da-f]+)|(\d+));/gi, (_, hex, dec) => {
      const n = parseInt(hex || dec, hex ? 16 : 10);
      return n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }).replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

// Explicit minimum years in title/description.
// - Reads the lower bound of ranges ("2-4 years" -> 2), "+", "plus" and
//   "or more" forms.
// - "more than N years" / "over N years" is treated as N + 1 (so "more than
//   3 years" is rejected while "more than 2 years" stays within the 3-year cap).
// - "less than / under / up to N years" are ceilings, not minimums, and are
//   ignored.
// - "preferred / nice-to-have" requirements are ignored unless also required.
// - Company-history phrases ("backed by 100+ years of combined experience",
//   "over the last 17 years, Acme has ...") are ignored.
function minimumYears(text) {
  text = plainText(text);
  const years = [];
  const re = /\b(\d+(?:\.\d+)?)\s*(?:(?:\+|plus)\s*|(?:[-–—]|to)\s*\d+(?:\.\d+)?\s*|(?:or\s+(?:more|above)|and\s+above)\s+|\s+)(?:years?|yrs?)\b/gi;
  for (const match of (text || '').matchAll(re)) {
    const n = Number(match[1]);
    if (!Number.isFinite(n) || n > 40) continue; // obvious company history
    const start = match.index;
    const end = start + match[0].length;
    // Only look within the local clause (and ignore parenthetical asides) so
    // "4+ yrs required, 2+ yrs preferred" cannot let the word "preferred" hide
    // the required 4+ year minimum. Also ignore "4+ years of Java (Spring preferred)".
    const before = text.slice(Math.max(0, start - 50), start).split(/[.;,\n]/).pop() || '';
    const after = text.slice(end, end + 50).split(/[.;,\n]/)[0] || '';
    const ctx = `${before} ${after}`.replace(/\([^)]*\)/g, ' ');
    const wide = text.slice(Math.max(0, start - 70), end + 70);

    // Ceilings / upper bounds are not minimums.
    if (/(?:less\s+than|under|up\s+to|no\s+more\s+than|at\s+most)\s*$/i.test(before)) continue;
    // Company / team history.
    if (/\b(?:combined|team behind|the team|our team|veterans?|backed by|founded|established|since|in business|in operation|anniversary)\b/i.test(ctx)) continue;
    if (/\b(?:over the last|over the past|in business for|combined (?:industry )?(?:experience|expertise)|team behind|backed by)\b/i.test(wide)) continue;

    const required = /\b(?:must|minimum|at least)\b/i.test(ctx)
      || (/\brequired\b/i.test(ctx) && !/\bnot\s+required\b/i.test(ctx));
    const preferred = /\b(?:preferred|nice[\s-]*to[\s-]*have|a plus|is a plus|advantage)\b/i.test(ctx);
    if (preferred && !required) continue;

    const strictLowerBound = /(?:more\s+than|over|above|greater\s+than)\s*$/i.test(before);
    years.push(strictLowerBound ? n + 1 : n);
  }
  return years.length ? Math.max(...years) : null;
}

// Entry-level / junior friendly signals (never disqualify).
const JUNIOR_RE = /\b(intern|internship|new.?grad|university.?grad|entry.?level|junior|associate|fresher|0.?[- ]?[23]\s*years|1\s*year|less than\s*[23]\s*years|0[- ]1\s*year)\b/i;

// Verified fallback skills (kept in sync with private/profile.json skills).
// The runtime profile is preferred; this fallback only covers tests or setups
// where the private profile file is not present.
const FALLBACK_SKILLS = [
  'Java', 'JavaScript', 'TypeScript', 'Python', 'C++', 'SQL',
  'Node.js', 'Express.js', 'Fastify', 'Spring Boot', 'REST APIs', 'WebSockets',
  'React', 'Next.js',
  'LLMs', 'Agentic RAG', 'LangChain', 'AI Agents', 'Model Context Protocol (MCP)',
  'MySQL', 'PostgreSQL', 'Elasticsearch',
  'Playwright', 'Insomnia', 'JMeter',
  'Git', 'GitHub', 'Maven', 'Jenkins', 'Kibana',
  'Data Structures and Algorithms', 'OOP', 'Operating Systems', 'DBMS', 'System Design', 'Multithreading',
];

// Each entry is ONE skill family. A family counts once in the denominator no
// matter how many aliases/alternatives the job description lists (e.g.
// "AWS, GCP, or Azure" is one cloud gap, not three).
const SKILL_FAMILIES = [
  // Languages / core
  ['java', [/\bjava\b/i]],
  ['javascript', [/\bjavascript\b/i, /\becmascript\b/i]],
  ['typescript', [/\btypescript\b/i]],
  ['python', [/\bpython\b/i]],
  ['c++', [/\bc\+\+(?![a-z0-9])/i, /\bcpp\b/i]],
  ['sql', [/\bsql\b/i, /\bmysql\b/i, /\bpostgres(?:ql)?\b/i, /\bsqlite\b/i, /\bmariadb\b/i, /\bpl\/?sql\b/i, /\bt-?sql\b/i]],

  // Backend
  ['node.js', [/\bnode(?:\.?js)?\b/i]],
  ['express', [/\bexpress(?:\.?js)?\b/i]],
  ['fastify', [/\bfastify\b/i]],
  ['spring', [/\bspring(?:\s*boot)?\b/i]],
  ['rest-apis', [/\brest(?:ful)?\b/i, /\bapis?\b/i]],
  ['websockets', [/\bwebsockets?\b/i]],

  // Frontend
  ['react', [/\breact(?:\.?js|jsx)?\b/i]],
  ['next.js', [/\bnext\.?js\b/i]],

  // AI
  ['llm', [/\bllms?\b/i, /\blarge\s+language\s+models?\b/i]],
  ['rag', [/\brag\b/i, /\bretrieval[- ]augmented\b/i]],
  ['langchain', [/\blangchain\b/i]],
  ['ai-agents', [/\bai\s+agents?\b/i, /\bagentic\b/i]],
  ['mcp', [/\bmcp\b/i, /\bmodel\s+context\s+protocol\b/i]],

  // Data / testing / dev tools
  ['elasticsearch', [/\belastic\s*search\b/i]],
  ['e2e-testing', [/\bplaywright\b/i, /\bselenium\b/i, /\bcypress\b/i, /\brobot\s+framework\b/i, /\bappium\b/i, /\bpytest\b/i]],
  ['unit-testing', [/\bjunit\b/i, /\btestng\b/i, /\bjest\b/i, /\bmocha\b/i, /\bchai\b/i, /\bvitest\b/i]],
  ['insomnia', [/\binsomnia\b/i]],
  ['jmeter', [/\bjmeter\b/i, /\bloadrunner\b/i]],
  ['git', [/\bgit\b(?!hub)/i]],
  ['github', [/\bgithub\b/i]],
  ['maven', [/\bmaven\b/i]],
  ['gradle', [/\bgradle\b/i]],
  ['ci-cd', [/\bci\/cd\b/i, /\bcontinuous\s+(?:integration|delivery|deployment)\b/i, /\bjenkins\b/i, /\bgithub\s+actions\b/i, /\bgitlab\b/i, /\bcircleci\b/i]],
  ['kibana', [/\bkibana\b/i]],

  // CS fundamentals
  ['dsa', [/\bdata\s+structures?\b/i, /\balgorithms?\b/i, /\bdsa\b/i]],
  ['oop', [/\boop\b/i, /\bobject[- ]oriented\b/i]],
  ['os', [/\boperating\s+systems?\b/i]],
  ['dbms', [/\bdbms\b/i, /\bdatabase\s+management\s+systems?\b/i]],
  ['system-design', [/\bsystem\s+design\b/i]],
  ['multithreading', [/\bmulti[- ]?thread(?:ed|ing)?\b/i, /\bconcurrency\b/i]],

  // Families the candidate does not have — still counted in the denominator
  ['cloud', [/\baws\b/i, /\bamazon\s+web\s+services\b/i, /\bgcp\b/i, /\bgoogle\s+cloud\b/i, /\bazure\b/i]],
  ['containers', [/\bdocker\b/i, /\bkubernetes\b/i, /\bk8s\b/i, /\bopenshift\b/i, /\bhelm\b/i]],
  ['iac', [/\bterraform\b/i, /\bansible\b/i, /\bpulumi\b/i, /\bcloudformation\b/i]],
  ['messaging', [/\bkafka\b/i, /\brabbitmq\b/i, /\baws\s+sqs\b/i, /\bmessage\s+queues?\b/i, /\bpub\/?sub\b/i, /\bevent[- ]driven\b/i]],
  ['nosql', [/\bmongodb\b/i, /\bdynamodb\b/i, /\bcassandra\b/i, /\bredis\b/i, /\bcouchbase\b/i, /\bfirestore\b/i]],
  ['go', [/\bgolang\b/i, /\bgo\s+language\b/i]],
  ['rust', [/\brust\b/i]],
  ['kotlin', [/\bkotlin\b/i]],
  ['swift', [/\bswift\b/i]],
  ['scala', [/\bscala\b/i]],
  ['ruby', [/\bruby\b/i, /\brails\b/i]],
  ['php', [/\bphp\b/i, /\blaravel\b/i]],
  ['c#', [/\bc#(?![a-z0-9])/i, /\bcsharp\b/i, /\.net\b/i]],
  ['angular', [/\bangular(?:\.?js)?\b/i]],
  ['vue', [/\bvue(?:\.?js)?\b/i]],
  ['svelte', [/\bsvelte\b/i]],
  ['graphql', [/\bgraphql\b/i]],
  ['grpc', [/\bgrpc\b/i]],
  ['microservices', [/\bmicroservices?\b/i]],
  ['serverless', [/\bserverless\b/i, /\baws\s+lambda\b/i]],
  ['linux', [/\blinux\b/i]],
  ['bash', [/\bbash\b/i, /\bshell\s+scripts?\b/i]],
  ['agile', [/\bagile\b/i, /\bscrum\b/i]],
  ['jira', [/\bjira\b/i]],
  ['postman', [/\bpostman\b/i]],
  ['machine-learning', [/\bmachine\s+learning\b/i, /\bml\b/i]],
  ['deep-learning', [/\bdeep\s+learning\b/i]],
  ['pytorch', [/\bpytorch\b/i]],
  ['tensorflow', [/\btensorflow\b/i]],
  ['scikit-learn', [/\bscikit[- ]learn\b/i, /\bsklearn\b/i]],
  ['numpy', [/\bnumpy\b/i]],
  ['pandas', [/\bpandas\b/i]],
  ['nlp', [/\bnlp\b/i, /\bnatural\s+language\s+processing\b/i]],
  ['computer-vision', [/\bcomputer\s+vision\b/i]],
  ['ocr', [/\bocr\b/i]],
  ['vector-db', [/\bvector\s+(?:database|db|store)s?\b/i, /\bpinecone\b/i, /\bfaiss\b/i, /\bchroma\b/i, /\bweaviate\b/i, /\bmilvus\b/i]],
  ['embeddings', [/\bembeddings?\b/i]],
  ['fine-tuning', [/\bfine[- ]?tun(?:e|ing)\b/i]],
  ['huggingface', [/\bhugging\s*face\b/i]],
  ['transformers', [/\btransformers?\b/i]],
  ['prompt-engineering', [/\bprompt\s+engineering\b/i]],
  ['html', [/\bhtml\b/i]],
  ['css', [/\bcss\b/i]],
  ['tailwind', [/\btailwind\b/i]],
  ['oauth', [/\boauth\b/i]],
  ['jwt', [/\bjwt\b/i]],
  ['design-patterns', [/\bdesign\s+patterns?\b/i]],
  ['solid', [/\bsolid\s+principles?\b/i]],
  ['observability', [/\bprometheus\b/i, /\bgrafana\b/i, /\bdatadog\b/i, /\bsplunk\b/i, /\bnew\s+relic\b/i, /\bdynatrace\b/i]],
  ['big-data', [/\bspark\b/i, /\bhadoop\b/i, /\bairflow\b/i, /\bsnowflake\b/i, /\bdatabricks\b/i, /\betl\b/i, /\bdata\s+pipelines?\b/i]],
  ['service-mesh', [/\bservice\s+mesh\b/i, /\bistio\b/i]],
];

let cachedCandidateFamilies = null;

function candidateSkillsText() {
  try {
    // Lazy require so the matcher stays usable in tests without a profile.
    const { PROFILE } = require('./private-profile');
    const values = [];
    for (const v of Object.values((PROFILE && PROFILE.skills) || {})) {
      if (Array.isArray(v)) values.push(...v);
      else if (typeof v === 'string') values.push(v);
    }
    if (values.length) return values.join(' | ');
  } catch { /* fall through to the verified fallback list */ }
  return FALLBACK_SKILLS.join(' | ');
}

/** Detect which recognized skill families appear in a text. */
function detectSkillFamilies(text) {
  const s = plainText(text);
  return SKILL_FAMILIES.filter(([, patterns]) => patterns.some((re) => re.test(s))).map(([id]) => id);
}

function candidateFamilies() {
  if (!cachedCandidateFamilies) cachedCandidateFamilies = new Set(detectSkillFamilies(candidateSkillsText()));
  return cachedCandidateFamilies;
}

/**
 * Resume match against the verified profile skills.
 * Returns { pct (0-100), matched: string[], missing: string[], total: number }.
 * With no recognized skill in the job text, pct is 0 (fail closed).
 */
function resumeMatch(text) {
  const required = detectSkillFamilies(text);
  const have = candidateFamilies();
  const matched = required.filter((id) => have.has(id));
  const missing = required.filter((id) => !have.has(id));
  const total = required.length;
  return { pct: total ? Math.round((matched.length / total) * 100) : 0, matched, missing, total };
}

// Backwards-compatible helper: matched skill-family ids for a job text.
function skillOverlap(text) {
  return resumeMatch(text).matched;
}

function titleScore(title) {
  if (!title) return 0;
  if (SENIOR_TITLE_RE.test(title)) return 0;
  if (TITLE_RE.test(title)) return 30;
  if (JUNIOR_RE.test(title) && /engineer|developer|analyst|intern/i.test(title)) return 12;
  return 6; // generic technical role, low relevance
}

function experienceScore(title, description) {
  const combined = `${title || ''} ${description || ''}`;
  const min = minimumYears(combined);
  if (min !== null && min > MAX_EXPERIENCE_YEARS) return 0;
  if (JUNIOR_RE.test(combined) || min !== null) return 25;
  if (/entry.?level|0.?[- ]?[23]|1 year|less than [23]|fresher/i.test(combined)) return 25;
  // No explicit experience signal: neutral.
  return 12;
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

function rejected(base, rejectReason, reason, extra = {}) {
  return {
    score: 0, reasons: [reason], reject: true, rejectReason,
    bucket: base.bucket, location: base.location,
    resumeMatchPct: 0, resumeMatch: null, ...extra,
  };
}

/**
 * Evaluate a job against the verified profile.
 * Returns { score (0-100 resume match %), reasons, reject, rejectReason,
 *           resumeMatchPct, resumeMatch: { pct, matched, missing, total },
 *           bucket, location, breakdown }.
 */
function evaluate(job) {
  const title = job.role_title || job.title || '';
  const description = plainText(job.description || job.notes || '');
  const loc = classifyLocation(job);
  const base = { bucket: loc.bucket, location: loc.location };
  const reasons = [];

  // ── Hard rejects ─────────────────────────────────────────────────────────
  if (!loc.eligible) {
    return { score: 0, reasons: [loc.reason], reject: true, rejectReason: loc.reason, bucket: loc.bucket, location: loc.location, resumeMatchPct: 0, resumeMatch: null };
  }
  if (SENIOR_TITLE_RE.test(title) || ADVANCED_LEVEL_RE.test(title)) {
    return rejected(base, 'seniority_mismatch', 'Senior/staff/lead/manager/advanced-level title is outside the target level');
  }
  if (FRONTEND_ONLY_RE.test(title) && !NON_FRONTEND_SIGNAL_RE.test(title)) {
    return rejected(base, 'frontend_only', 'Pure frontend/UI developer role — not in target scope');
  }
  if (isQaRole(title)) {
    return rejected(base, 'qa_role_excluded', 'QA/manual testing role — not in target scope (QA Automation and SDET are allowed)');
  }
  if (!TITLE_RE.test(title)) {
    return rejected(base, 'role_mismatch', 'Role title is outside the target engineering roles');
  }

  const minYears = minimumYears(title + ' ' + description);
  if (minYears !== null && minYears > MAX_EXPERIENCE_YEARS) {
    return rejected(base, 'experience_minimum', `Requires more than ${MAX_EXPERIENCE_YEARS} years of experience`);
  }

  // ── Resume match (>= 50% of recognized skill families) ───────────────────
  const match = resumeMatch(title + ' ' + description);
  const tScore = titleScore(title);
  const eScore = experienceScore(title, description);
  const lScore = locationScore(job);
  const saScore = salaryScore(description);

  reasons.push(`Resume match: ${match.pct}% (${match.matched.length}/${match.total} skill families)`);
  if (match.matched.length) reasons.push('Matched skills: ' + match.matched.slice(0, 8).join(', '));
  if (match.missing.length) reasons.push('Missing from resume: ' + match.missing.slice(0, 8).join(', '));
  reasons.push(`Location: ${loc.reason}`);
  reasons.push(eScore >= 20 ? `Experience: entry-level / up to ${MAX_EXPERIENCE_YEARS} years suitable` : (eScore === 0 ? 'Explicit experience minimum' : 'Experience level unspecified'));
  if (saScore >= 8) reasons.push('Salary meets preference');
  else if (saScore === 5) reasons.push('Salary not disclosed (not penalized)');
  else reasons.push('Salary disclosed below preference');

  const breakdown = { title: tScore, experience: eScore, skills: match.pct, location: lScore, salary: saScore };
  const common = {
    score: match.pct, reasons, reject: false, rejectReason: null,
    bucket: loc.bucket, location: loc.location,
    resumeMatchPct: match.pct, resumeMatch: match,
    breakdown, skillsFound: match.matched, minYears,
  };

  if (match.pct < MIN_RESUME_MATCH_PCT) {
    return {
      ...common,
      reasons: [`Resume match ${match.pct}% (${match.matched.length}/${match.total} skill families) is below ${MIN_RESUME_MATCH_PCT}% threshold`, ...reasons],
      reject: true,
      rejectReason: 'resume_match_below_threshold',
    };
  }
  return common;
}

function isTargetTitle(title) {
  if (!title) return false;
  if (SENIOR_TITLE_RE.test(title) || ADVANCED_LEVEL_RE.test(title)) return false;
  if (FRONTEND_ONLY_RE.test(title) && !NON_FRONTEND_SIGNAL_RE.test(title)) return false;
  if (isQaRole(title)) return false;
  return TITLE_RE.test(title);
}

module.exports = {
  evaluate, resumeMatch, detectSkillFamilies, skillOverlap,
  titleScore, experienceScore, locationScore, salaryScore,
  classifyLocation, minimumYears, isTargetTitle, isQaRole,
  MIN_RESUME_MATCH_PCT, MAX_EXPERIENCE_YEARS,
};
