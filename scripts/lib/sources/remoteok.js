// Remote OK public API: https://remoteok.com/api (requires a real User-Agent)

'use strict';

const { fetchJson } = require('../fetch');

async function fetchRemoteOK() {
  const url = 'https://remoteok.com/api';
  const r = await fetchJson(url, { timeoutMs: 25000 });
  if (!r.ok) return { source: 'remoteok', jobs: [], error: r.error };
  const data = r.data || [];
  // First element is metadata.
  const jobs = (Array.isArray(data) ? data.slice(1) : []).map((j) => ({
    company: j.company || '',
    role_title: j.position || '',
    role_url: j.url || '',
    ats: 'remoteok',
    source: 'remoteok',
    location: j.location || 'Worldwide',
    raw_location: j.location || '',
    description: j.description || '',
    salary: j.salary || '',
  }));
  return { source: 'remoteok', jobs };
}

module.exports = { fetchRemoteOK };
