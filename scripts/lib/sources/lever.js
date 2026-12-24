// Lever public postings API source: https://api.lever.co/v0/postings/{board}?mode=json

'use strict';

const { fetchJson } = require('../fetch');

async function fetchLever(board) {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(board)}?mode=json`;
  const r = await fetchJson(url, { timeoutMs: 20000 });
  if (!r.ok) return { source: 'lever', board, jobs: [], error: r.error };
  const data = r.data || [];
  const postings = Array.isArray(data) ? data : (data.postings || data.data || []);
  const jobs = [];
  for (const p of postings) {
    const text = p.text || '';
    const description = stripHtml(text);
    jobs.push({
      company: p.categories?.company || board,
      role_title: p.title || '',
      role_url: p.hostedUrl || p.applyUrl || '',
      ats: 'lever',
      source: 'lever',
      location: (p.location || {}).name || '',
      raw_location: (p.location || {}).name || '',
      description,
    });
  }
  return { source: 'lever', board, jobs };
}

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { fetchLever };
