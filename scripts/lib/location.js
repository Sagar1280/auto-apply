// Location & work-authorization classification.
//
// Classifies a discovered job into one of three buckets:
//   'india'        — role is in India (any city, hybrid/onsite/remote India)
//   'international'— role outside India that an India-based applicant may apply to:
//                    worldwide remote explicitly open to India, or a role in
//                    Europe/UK/UAE/Singapore/etc. with explicit India-eligible or
//                    visa-sponsorship language
//   'ineligible'   — requires work authorization / citizenship / residency the
//                    applicant does not have (e.g. US-only, "must be authorized
//                    to work in X without sponsorship", remote-US-only, etc.)
//
// Rule: never assume "remote" means open worldwide. A role is international-
// eligible only when the description/location explicitly signals India
// eligibility or worldwide-remote openness.

'use strict';

const INDIA_RE = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|navi mumbai|chennai|delhi|ncr|noida|gurugram|gurgaon|remote\s+india|india\s+remote|work.?from.?india|wfh.?india|india.?based|india.?based|indian.?location|kolkata|ahmedabad|kochi|coimbatore|trivandrum|thiruvananthapuram|vizag|visakhapatnam|vijayawada|indore|bhopal|jaipur|lucknow|kanpur|nagpur|nashik|prayagraj|coimbatore|mysore|mangalore|tirupati|guwahati|bhubaneswar|raipur|jammu|srinagar|chandigarh|amritsar|ludhiana|jalandhar|patna|ranchi|jamshedpur|dhanbad|asansol|durgapur|siliguri|jabalpur|gwalior|ujjain|sagar|raebareli|sultanpur|ghaziabad|gautam.?buddha.?nagar|greater.?noida|faridabad|panipat|sonipat|karnal|ambala|rohtak|hissar|panchkula|mohali|panipat|solan|shimla|dehradun|haridwar|haldwani|nainital|pantnagar|rudrapur|kashipur|rinpore|pithoragarh|almora|bageshwar|chamoli|rudraprayag|uttarkashi|tehri|pauri|champawat|udham.?singh.?nagar|bageshwar|chitradurga|hubli|dharawad|belgaum|mangalore|mysore|mangaluru|hubballi|davangere|shimoga|shivamogga|tumakuru|hassan|chikkamagaluru|kodagu|dakshina.?kannada|uttara.?kannada|haveri|gadag|koppal|ballari|vijayanagara|raichur|yadgir|kalaburagi|bidar|ramanagara|chamarajanagar|mandya|mysuru|kolar|chikkaballapura|kolar|bengaluru.?urban|bengaluru.?rural|ramanagara|tumakuru|chitradurga|davangere|shivamogga|haveri|uttara.?kannada|dakshina.?kannada|udupi|chikkamagaluru|hassan|kodagu|mysuru|chamarajanagar|mandya|ramanagara|kolar|chikkaballapura|bengaluru|bangluru)\b/i;

// Countries/regions the applicant may target internationally (explicitly
// eligible list from the spec). A role in one of these is still ineligible
// unless it signals India eligibility / worldwide remote / sponsorship.
const INTL_REGIONS = /\b(united kingdom|\buk\b|england|london|ireland|germany|berlin|munich|france|paris|netherlands|amsterdam|switzerland|zurich|uae|dubai|abudhabi|abu dhabi|singapore|europe|\bemea\b|\bapac\b|dubai)\b/i;

// Worldwide-remote / India-eligible signals.
const WORLDWIDE_RE = /\b(remote|worldwide|anywhere|open to (applicants|candidates) from|hiring in|based in india|india\b)/i;
const INDIA_ELIGIBLE_RE = /\b(open to|eligible for|applicants from|candidates from|welcome applicants|india|indian)\b/i;

// Work-authorization blockers (require status the applicant does not have).
const AUTH_BLOCK_RE = /\b(must be|legally authorized to work in|work authorization for|authorized to work in|citizen of|permanent resident of|green card|visa sponsorship not available|no sponsorship|without sponsorship|must already have|eligible to work in|right to work in|work permit for|residency in)\s+(the\s+)?(usa|united states|us|uk|united kingdom|germany|france|canada|australia|singapore|[a-z]{2,})\b/i;

// Generic "remote <Country>" (country-locked remote, not worldwide).
const REMOTE_COUNTRY_RE = /\bremote\s+(in\s+)?(usa|united states|us|uk|united kingdom|germany|france|canada|australia|dubai|uae|singapore)\b/i;

// Non-India onsite/hybrid in a target-intl country without India-eligible signal.
const INTL_ONSITE_RE = /\b(onsite|on-?site|hybrid|relocate|relocation)\b/i;

function fullText(job) {
  return [job.location, job.role_title, job.description, job.notes, job.company, job.raw_location].filter(Boolean).join(' ');
}

function isIndiaLocation(loc) {
  return INDIA_RE.test(loc || '');
}

function isIntlRegion(loc) {
  return INTL_REGIONS.test(loc || '');
}

function isWorldwideOrIndiaEligible(text) {
  return WORLDWIDE_RE.test(text) && INDIA_ELIGIBLE_RE.test(text);
}

function hasAuthBlock(text) {
  return AUTH_BLOCK_RE.test(text);
}

function isRemoteCountryLocked(text) {
  return REMOTE_COUNTRY_RE.test(text);
}

function hasIntlOnsite(text) {
  return INTL_ONSITE_RE.test(text);
}

/**
 * Classify a job.
 *
 * The bucket is decided by the job's LOCATION field (never by the word "India"
 * appearing only in a description such as "open to applicants from India").
 * Description text is used only for eligibility signals (worldwide-remote +
 * India-eligible, work-authorization blocks).
 *
 * Returns { bucket, eligible, location, reason }
 *   bucket: 'india' | 'international' | 'ineligible'
 *   eligible: boolean (should this job be considered for application)
 *   location: normalized location string
 *   reason: human-readable explanation
 */
function classifyLocation(job) {
  const text = fullText(job);
  const location = job.location || job.raw_location || '';

  // ── International (worldwide-remote or eligible-intl region) ─────────────
  // Worldwide-remote roles are checked before India so that "remote worldwide,
  // open to India" is not misbucketed as India just because India appears.
  if (/\b(remote\s*worldwide|worldwide|anywhere|remote\s*worldwide)\b/i.test(location) || isIntlRegion(location)) {
    // Country-locked remote (e.g. "Remote US") → ineligible.
    if (isRemoteCountryLocked(text)) {
      return { bucket: 'ineligible', eligible: false, location, reason: 'Remote role locked to a country the applicant is not authorized to work in' };
    }

    // Explicit worldwide-remote + India-eligible → international eligible.
    if (isWorldwideOrIndiaEligible(text)) {
      return {
        bucket: 'international', eligible: true, location,
        reason: 'Worldwide remote / explicitly open to applicants from India',
      };
    }

    // Onsite/hybrid in an eligible-intl region without an India-eligible or
    // sponsorship signal → ineligible (would need local work auth).
    if (isIntlRegion(location) && hasIntlOnsite(text) && !isWorldwideOrIndiaEligible(text)) {
      return { bucket: 'ineligible', eligible: false, location, reason: 'Onsite/hybrid international role with no India-eligible or sponsorship signal' };
    }

    // Eligible-intl region with no onsite signal but no India-eligible signal:
    // don't assume remote = worldwide → ineligible.
    if (isIntlRegion(location)) {
      return { bucket: 'ineligible', eligible: false, location, reason: 'International role with no explicit India-eligible or worldwide-remote signal' };
    }

    // Plain "remote"/"worldwide"/"anywhere" with no India-eligible signal →
    // ineligible (assume not worldwide).
    return { bucket: 'ineligible', eligible: false, location, reason: 'Remote role with no worldwide-remote or India-eligible signal' };
  }

  // ── India bucket: decided by the location field ──────────────────────────
  if (isIndiaLocation(location)) {
    // An India-located role that explicitly bars Indian work auth is ineligible
    // (defensive; unusual).
    if (hasAuthBlock(text)) {
      return { bucket: 'ineligible', eligible: false, location, reason: 'India role with unsupported work-authorization requirement' };
    }
    return { bucket: 'india', eligible: true, location, reason: 'India-based role (city / remote India)' };
  }

  // No recognizable location → ineligible by default (fail closed).
  return { bucket: 'ineligible', eligible: false, location, reason: 'No recognizable location; fail closed' };
}

module.exports = { classifyLocation, isIndiaLocation, isIntlRegion, isWorldwideOrIndiaEligible, hasAuthBlock, isRemoteCountryLocked };
