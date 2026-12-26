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
  // 3) Fail closed. The verified profile is private (gitignored / secret) and
  // must never be hardcoded here — a committed fallback would leak personal
  // contact details and could submit applications with stale facts.
  throw new Error(
    'private-profile: no verified profile found. Create private/profile.json (local, gitignored) or set PROFILE_JSON (base64, CI secret). ' +
    'Run `npm run setup:private` for a template.'
  );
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
