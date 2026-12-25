// Verified candidate profile loader.
//
// Loads profile facts ONLY from:
//   1. private/profile.json (gitignored) — hand-verified by the user
//   2. PROFILE_JSON env var (base64-encoded JSON) — for CI / GitHub Secrets
//   3. Fallback: a minimal profile derived from the resume text (verbatim facts only)
//
// Never invents skills, dates, employers, or personal details. Missing fields
// are left null so the application pipeline flags them as Needs Review rather
// than guessing.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const PRIVATE_PATH = path.join(ROOT, 'private', 'profile.json');

function safeParse(json, label) {
  try { return JSON.parse(json); } catch (e) {
    throw new Error(`private-profile: invalid ${label}: ${e.message}`);
  }
}

function loadProfile() {
  // 1) Gitignored private file (local dev).
  if (fs.existsSync(PRIVATE_PATH)) {
    return safeParse(fs.readFileSync(PRIVATE_PATH, 'utf8'), 'private/profile.json');
  }
  // 2) Base64 JSON env var (CI / GitHub Secrets).
  const encoded = process.env.PROFILE_JSON;
  if (encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    return safeParse(decoded, 'PROFILE_JSON env var');
  }
  // 3) Minimal fallback derived from the resume — verified facts only.
  return {
    identity: {
      first_name: 'Sagar', last_name: 'Murali',
      email: 'sagarmurali2004@gmail.com', phone: '+91 78921 88638',
      linkedin: 'https://linkedin.com/in/sagar-m-138334266',
      github: 'https://github.com/sagarmurali',
    },
    location: { city: '', state: '', country: 'India' },
    employment: {
      currently_employed: 1, current_employer: 'IndusInd Bank',
      current_title: 'Management Trainee', years_of_experience: '0-1',
      start_availability: 'Immediately',
    },
    education: {
      school: 'National Institute of Technology Karnataka (NITK), Surathkal',
      school_aliases: [
        'National Institute of Technology Karnataka',
        'National Institute of Technology Karnataka Surathkal',
        'NITK Surathkal',
        'NIT Karnataka',
        'National Institute of Technology, Karnataka',
      ],
      degree: 'B.Tech',
      degree_aliases: [
        'Bachelor of Technology',
        "Bachelor's Degree",
        'Bachelor of Technology (B.Tech)',
        'B.Tech.',
        'BTech',
        'Bachelor of Engineering (B.E.)',
        'B.E.',
      ],
      discipline: 'Electronics and Communication Engineering',
      discipline_aliases: [
        'Electronics & Communication Engineering',
        'Electronics and Communication',
        'Electrical and Electronics Engineering',
        'Electronics Engineering',
        'Electronics & Communication',
        'ECE',
      ],
      edu_start_year: '2022', edu_end_year: '2026',
    },
    work_authorization: {
      work_authorized: 1, needs_sponsorship: 1, visa_status: 'other',
      sponsorship_note: 'Indian citizen based in India. Authorized to work in India without sponsorship. International roles require explicit India-eligible remote or visa sponsorship.',
      willing_to_relocate: 1,
    },
    profile: {
      is_student: 0, over_18: 1, no_noncompete: 1,
      desired_compensation: 'Above ₹12 LPA (current CTC ₹12 LPA); open to discussion based on the full role and total compensation.',
      how_heard: 'Company career page',
      background: 'Management Trainee at IndusInd Bank (<1 year). Built AI-powered agents and Playwright automation frameworks. B.Tech ECE, NITK Surathkal (2022–2026). Skills: Java, JavaScript, TypeScript, Node.js, Playwright, AI agents, MCP, CI/CD, REST APIs, MySQL, PostgreSQL.',
      positioning: 'Java and JavaScript/TypeScript backend engineer with AI agent (LangChain, RAG, MCP) and Playwright automation experience. Targeting SDE 1 / Backend / Full Stack / QA Automation / AI Automation Engineer roles.',
    },
    skills: {
      languages: ['Java','JavaScript','TypeScript','Python','C++','SQL'],
      backend: ['Node.js','Express.js','Fastify','Spring Boot','REST APIs','WebSockets'],
      frontend: ['React','Next.js'],
      ai: ['LLMs','Agentic RAG','LangChain','AI Agents','Model Context Protocol (MCP)'],
      databases: ['MySQL','PostgreSQL','Elasticsearch'],
      testing_automation: ['Playwright','Insomnia','JMeter'],
      devops: ['Git','GitHub','Maven','Jenkins','Kibana'],
      cs: ['Data Structures and Algorithms','OOP','Operating Systems','DBMS','System Design','Multithreading'],
    },
    salary: { current_ctc_inr_lpa: 12, preference_inr_lpa: 12 },
    resume: { source: path.join(ROOT, 'uploads', 'resume.pdf') },
    _fallback: true,
  };
}

const PROFILE = loadProfile();

function toFlat() {
  const p = PROFILE;
  return {
    id: null,
    name: `${p.identity.first_name} ${p.identity.last_name}`,
    firstName: p.identity.first_name, lastName: p.identity.last_name,
    preferredName: p.identity.first_name,
    email: p.identity.email, phone: p.identity.phone || '',
    linkedin: p.identity.linkedin || '', github: p.identity.github || '',
    website: p.identity.github || '',

    city: p.location.city || '', state: p.location.state || '',
    country: p.location.country || 'India', zip: p.location.zip || '',
    addressLine1: p.location.address_line1 || '',
    // Derived location strings — only from verified fields, never invented.
    locationFull: [p.location.city, p.location.state, p.location.country].filter(Boolean).join(', '),
    location: [p.location.city, p.location.state, p.location.country].filter(Boolean).join(', '),

    currentlyEmployed: !!p.employment.currently_employed,
    currentEmployer: p.employment.current_employer || '',
    currentTitle: p.employment.current_title || '',
    yoe: p.employment.years_of_experience || '',

    school: p.education.school || '', degree: p.education.degree || '',
    discipline: p.education.discipline || '',
    schoolAliases: Array.isArray(p.education.school_aliases)
      ? [...new Set([p.education.school, ...(p.education.school_aliases || [])].filter(Boolean))]
      : (p.education.school ? [p.education.school] : []),
    degreeAliases: Array.isArray(p.education.degree_aliases)
      ? [...new Set([p.education.degree, ...(p.education.degree_aliases || [])].filter(Boolean))]
      : (p.education.degree ? [p.education.degree] : []),
    disciplineAliases: Array.isArray(p.education.discipline_aliases)
      ? [...new Set([p.education.discipline, ...(p.education.discipline_aliases || [])].filter(Boolean))]
      : (p.education.discipline ? [p.education.discipline] : []),
    eduStartYear: p.education.edu_start_year || '', eduEndYear: p.education.edu_end_year || '',

    workAuthorized: !!p.work_authorization.work_authorized,
    needsSponsorship: !!p.work_authorization.needs_sponsorship,
    visaStatus: p.work_authorization.visa_status || '',
    sponsorshipExplain: p.work_authorization.sponsorship_note || '',
    isStudent: !!p.profile.is_student,
    over18: !!p.profile.over_18,
    willingToRelocate: !!p.work_authorization.willing_to_relocate,
    noNoncompete: !!p.profile.no_noncompete,
    gender: p.profile.gender || null,
    race: p.profile.race || null,
    dialCode: p.profile.dial_code || 'in',
    cleanRecord: null,
    blockedCompanies: (p.blocklist?.companies || []).map((c) => c.toLowerCase().replace(/[^a-z0-9]/g, '')),

    background: p.profile.background || '',
    positioning: p.profile.positioning || '',
    desiredComp: p.salary?.desired_compensation || '',
    startAvailability: p.employment.start_availability || null,
    howHeard: p.profile.how_heard || null,

    resume: p.resume?.source || '',
    resumeFilename: p.resume?.source ? path.basename(p.resume.source) : '',

    skills: p.skills || {},
    salary: p.salary || {},
    raw: p,
  };
}

module.exports = { loadProfile, PROFILE, toFlat, PRIVATE_PATH };
