// Greenhouse boards API source: https://boards-api.greenhouse.io/v1/boards/{token}/jobs

'use strict';

const { fetchJson } = require('../fetch');

// Fetch full description for a single Greenhouse job.
async function fetchGreenhouseJobDetail(token, jobId) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs/${encodeURIComponent(jobId)}`;
  const r = await fetchJson(url, { timeoutMs: 15000 });
  if (!r.ok) return '';
  const j = r.data || {};
  // content is HTML — strip tags for plain text
  if (j.content) return j.content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return j.description || '';
}

async function fetchGreenhouse(token, companyName) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs`;
  const r = await fetchJson(url, { timeoutMs: 20000 });
  if (!r.ok) return { source: 'greenhouse', token, jobs: [], error: r.error };
  const data = r.data || {};
  const jobs = [];
  for (const j of data.jobs || []) {
    // The jobs list endpoint omits description; fetch each job detail.
    let description = j.content || j.description || '';
    if (!description && j.id) {
      description = await fetchGreenhouseJobDetail(token, j.id);
    }
    jobs.push({
      company: companyName || token,
      role_title: j.title || '',
      role_url: j.absolute_url || '',
      ats: 'greenhouse',
      source: 'greenhouse',
      location: j.location?.name || '',
      raw_location: j.location?.name || '',
      description,
    });
  }
  return { source: 'greenhouse', token, jobs };
}

module.exports = { fetchGreenhouse };
