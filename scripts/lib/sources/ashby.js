// Ashby posting API source: https://api.ashbyhq.com/posting-api/job-board/{slug}

'use strict';

const { fetchJson } = require('../fetch');

// Fetch full description for a single Ashby job posting.
async function fetchAshbyJobDetail(slug, jobId) {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}/job/${encodeURIComponent(jobId)}`;
  const r = await fetchJson(url, { timeoutMs: 15000 });
  if (!r.ok) return '';
  const j = r.data || {};
  // descriptionHtml → strip tags; description → plain text fallback
  if (j.descriptionHtml) return j.descriptionHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return j.description || '';
}

async function fetchAshby(slug) {
  const url = 'https://api.ashbyhq.com/posting-api/job-board/' + encodeURIComponent(slug);
  const r = await fetchJson(url, { timeoutMs: 20000 });
  if (!r.ok) return { source: 'ashby', slug, jobs: [], error: r.error };
  const data = r.data || {};
  const companyName = data?.jobs?.[0]?.organizationName || slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const jobs = [];

  // Pre-filter by location before fetching descriptions.
  const { isIndiaLocation, isIntlRegion } = require('../location');
  const allListed = (data.jobs || []).filter((j) => j.isListed);
  const eligible = allListed.filter((j) => {
    const loc = j.location || '';
    return !loc || isIndiaLocation(loc) || isIntlRegion(loc) || /\bremote\b/i.test(loc);
  });

  console.log(`[ashby:${slug}] ${allListed.length} total → ${eligible.length} location-eligible → fetching descriptions…`);
  let fetched = 0;
  for (const j of eligible) {
    // The job-board list endpoint returns empty descriptions; fetch each job detail.
    let description = j.description || '';
    if (!description && j.id) {
      description = await fetchAshbyJobDetail(slug, j.id);
    }
    fetched++;
    if (fetched % 10 === 0 || fetched === eligible.length) {
      console.log(`[ashby:${slug}] ${fetched}/${eligible.length} descriptions fetched`);
    }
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
