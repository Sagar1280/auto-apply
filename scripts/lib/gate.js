// Pre-submit validation gate shared by all ATS engines.
//
// Fail closed: if an application form contains an unanswered field, a failed
// resume upload, a skipped yes/no or radio question, or an unmapped legal /
// consent declaration, DO NOT click Submit. Surface the reasons so the daily
// orchestrator records the job as "Needs Review" for the human applicant.
//
// This is deliberately stricter than "only block required fields": the ATS
// engines cannot always tell whether an unmapped field is required, and a false
// stop costs one role while a false submit can assert an unverified fact or
// burn a per-company ATS cap permanently.

'use strict';

const BLOCKING_PATTERNS = [
  /^text_blank:/,
  /^number_blank:/,
  /^idless_blank/,
  /^radio_skipped:/,
  /^yesno_skipped:/,
  /^select_pick_failed:/,
  /^checkbox_override_miss:/,
  /^radio_override_miss:/,
  /^yesno_not_active:/,
  /^yesno_override_unparsed:/,
  /^number_not_committed:/,
  /^unmapped_required:/,
  /^legal_declaration_needs_review:/,
  /^still_empty_required:/,
  /^salary_numeric_needed:/,
  /^url_override_not_url:/,
  /^country_pick_failed/,
  /^location_pick_failed/,
  /^resume_upload_failed/,
  /^resume_input_not_found/,
  /^edu_.*_failed/,
  /^cover_letter_.*failed/,
  /^consent_/,
];

function gateReasons(result) {
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const reasons = warnings.filter((w) => BLOCKING_PATTERNS.some((re) => re.test(String(w))));
  if (Array.isArray(result?.missingFields) && result.missingFields.length) {
    reasons.push('missing_fields: ' + result.missingFields.join('; '));
  }
  return reasons;
}

/** Returns true when the form is safe to submit. */
function canSubmit(result) {
  return gateReasons(result).length === 0;
}

/** Mutates `result` to a needs_review outcome when blocked. Returns result. */
function applyGate(result) {
  const reasons = gateReasons(result);
  if (reasons.length) {
    result.status = 'needs_review';
    result.submitClicked = false;
    result.note = 'needs_review:unanswered_or_unverified_fields';
    result.gateReasons = reasons;
    console.log('PRE-SUBMIT GATE — NOT SUBMITTING:', JSON.stringify(reasons).slice(0, 600));
  }
  return result;
}

module.exports = { gateReasons, canSubmit, applyGate, BLOCKING_PATTERNS };
