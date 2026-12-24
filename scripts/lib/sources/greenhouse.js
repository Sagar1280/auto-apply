// Greenhouse boards API source: https://boards-api.greenhouse.io/v1/boards/{token}/jobs

'use strict';

const { fetchJson } = require('../fetch');

async function fetchGreenhouse(token, companyName) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs`;
  const r = await fetchJson(url, { timeoutMs: 20000 });
  if (!r.ok) return { source: 'greenhouse', token, jobs: [], error: r.error };
  const data = r.data || {};
  const jobs = [];
  for (const j of data.jobs || []) {
    jobs.push({
      company: companyName || token,
      role_title: j.title || '',
      role_url: j.absolute_url || '',
      ats: 'greenhouse',
      source: 'greenhouse',
      location: j.location?.name || '',
      raw_location: j.location?.name || '',
      description: j.content || j.description || '',
    });
  }
  return { source: 'greenhouse', token, jobs };
}

module.exports = { fetchGreenhouse };
