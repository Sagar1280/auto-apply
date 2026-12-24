// Jobicy public API: https://jobicy.com/v2/remote-jobs?search=...

'use strict';

const { fetchJson } = require('../fetch');

async function fetchJobicy(keyword) {
  const url = 'https://jobicy.com/v2/remote-jobs?search=' + encodeURIComponent(keyword);
  const r = await fetchJson(url, { timeoutMs: 25000 });
  if (!r.ok) return { source: 'jobicy', keyword, jobs: [], error: r.error };
  const data = r.data || {};
  const jobs = (data.jobs || []).map((j) => ({
    company: j.company_name || '',
    role_title: j.job_title || '',
    role_url: j.job_apply_url || j.url || '',
    ats: 'jobicy',
    source: 'jobicy',
    location: j.job_location || 'Worldwide',
    raw_location: j.job_location || '',
    description: j.job_description || '',
    salary: j.job_salary || '',
  }));
  return { source: 'jobicy', keyword, jobs };
}

module.exports = { fetchJobicy };
