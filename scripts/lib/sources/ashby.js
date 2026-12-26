// Ashby posting API source: https://api.ashbyhq.com/posting-api/job-board/{slug}
//
// The job-board list endpoint already returns `descriptionPlain` and
// `descriptionHtml` for every posting, so no per-job detail call is needed.
// (The old /job/{id} detail endpoint returns HTTP 401 — it does not exist.)

'use strict';

const { fetchJson } = require('../fetch');

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&rsquo;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchAshby(slug) {
  const url = 'https://api.ashbyhq.com/posting-api/job-board/' + encodeURIComponent(slug);
  const r = await fetchJson(url, { timeoutMs: 20000 });
  if (!r.ok) return { source: 'ashby', slug, jobs: [], error: r.error };
  const data = r.data || {};
  const companyName = data?.jobs?.[0]?.organizationName || slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const jobs = [];

  // Pre-filter by location before we keep a job (saves evaluation work).
  const { isIndiaLocation, isIntlRegion } = require('../location');
  const allListed = (data.jobs || []).filter((j) => j.isListed !== false);
  const eligible = allListed.filter((j) => {
    const loc = j.location || '';
    return !loc || isIndiaLocation(loc) || isIntlRegion(loc) || /\bremote\b/i.test(loc);
  });

  console.log(`[ashby:${slug}] ${allListed.length} total → ${eligible.length} location-eligible`);
  for (const j of eligible) {
    const description = (j.descriptionPlain
      || stripHtml(j.descriptionHtml)
      || stripHtml(j.description)
      || '').replace(/\s+/g, ' ').trim();
    jobs.push({
      company: companyName,
      role_title: j.title || '',
      role_url: j.jobUrl || `https://jobs.ashbyhq.com/${slug}/${j.id}`,
      ats: 'ashby',
      source: 'ashby',
      location: j.location || '',
      raw_location: j.address?.postalAddress?.addressCountry || j.location || '',
      description,
    });
  }
  return { source: 'ashby', slug, jobs };
}

module.exports = { fetchAshby };
