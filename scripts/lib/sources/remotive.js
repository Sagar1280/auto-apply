// Remotive public API: https://remotive.com/api/remote-jobs?category=...

'use strict';

const { fetchJson } = require('../fetch');

async function fetchRemotive(category) {
  const url = 'https://remotive.com/api/remote-jobs?category=' + encodeURIComponent(category);
  const r = await fetchJson(url, { timeoutMs: 25000 });
  if (!r.ok) return { source: 'remotive', category, jobs: [], error: r.error };
  const data = r.data || {};
  const jobs = (data.jobs || []).map((j) => ({
    company: j.company_name || '',
    role_title: j.title || '',
    role_url: j.job_url || '',
    ats: 'remotive',
    source: 'remotive',
    location: j.candidate_required_location || 'Worldwide',
    raw_location: j.candidate_required_location || '',
    description: j.description || '',
    salary: j.salary || '',
  }));
  return { source: 'remotive', category, jobs };
}

module.exports = { fetchRemotive };
