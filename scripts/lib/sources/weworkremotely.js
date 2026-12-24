// We Work Remotely RSS feed: https://weworkremotely.com/remote-jobs.rss

'use strict';

const { rateLimitedFetch } = require('../fetch');
const { XMLParser } = require('fast-xml-parser');

async function fetchWeWorkRemotely() {
  const url = 'https://weworkremotely.com/remote-jobs.rss';
  const r = await rateLimitedFetch(url, { timeoutMs: 25000 });
  if (!r.ok) return { source: 'weworkremotely', jobs: [], error: r.error };
  const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false });
  let data;
  try { data = parser.parse(r.text); } catch (e) {
    return { source: 'weworkremotely', jobs: [], error: 'invalid_rss: ' + e.message };
  }
  const items = data?.rss?.channel?.item || [];
  const list = Array.isArray(items) ? items : [items];
  const jobs = list.map((it) => {
    const title = it.title || '';
    const link = it.link || '';
    // WWR titles are often "Role at Company" or "Company: Role"; split best-effort.
    let company = '', role = title;
    const m = title.match(/^(.*?)\s+(?:at|@|:)\s+(.*)$/i);
    if (m) { company = m[1].trim(); role = m[2].trim(); }
    else {
      const m2 = title.match(/^([^|:]+)\s*[-:]\s*(.+)$/);
      if (m2) { company = m2[1].trim(); role = m2[2].trim(); }
    }
    return {
      company, role_title: role, role_url: link, ats: 'weworkremotely', source: 'weworkremotely',
      location: 'Worldwide', raw_location: 'Worldwide', description: it.description || '',
    };
  });
  return { source: 'weworkremotely', jobs };
}

module.exports = { fetchWeWorkRemotely };
