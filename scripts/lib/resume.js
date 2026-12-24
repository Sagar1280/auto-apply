// Resume source-of-truth handling and factual tailoring.
//
// The ORIGINAL resume is never modified. Tailoring only REORDERS existing,
// verbatim sections and bullets to emphasize what's relevant to a role — nothing
// is invented, reworded, or embellished. Each tailored variant is saved as a
// separate PDF in gitignored uploads/tailored/ and associated with one
// application.

'use strict';

const fs = require('fs');
const path = require('path');
const pdf = require('pdf-parse');
const { PDFDocument, rgb, StandardFonts } = require('pdfkit');

const ROOT = path.join(__dirname, '..', '..');
const TAILOR_DIR = path.join(ROOT, 'uploads', 'tailored');
fs.mkdirSync(TAILOR_DIR, { recursive: true });

/** Extract plain text from a PDF file. */
async function extractText(pdfPath) {
  const dataBuffer = fs.readFileSync(pdfPath);
  const data = await pdf(dataBuffer);
  return data.text || '';
}

/** Split resume text into sections by detecting common headers. */
const SECTION_HEADERS = [
  'education', 'experience', 'projects', 'technical skills', 'skills',
  'certifications', 'achievements', 'leadership', 'extracurricular',
  'summary', 'objective', 'publications',
];

function parseSections(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const sections = [];
  let current = { title: 'header', lines: [] };

  for (const line of lines) {
    const lower = line.toLowerCase();
    const isHeader = SECTION_HEADERS.some((h) => lower === h || lower.startsWith(h + ' ') || lower.startsWith(h + '|'));
    if (isHeader && line.length < 60 && current.lines.length > 0) {
      sections.push(current);
      current = { title: line, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.length > 0 || sections.length === 0) sections.push(current);
  return sections;
}

function sectionScore(section, jobText) {
  const t = jobText.toLowerCase();
  let score = 0;
  const joined = section.lines.join(' ').toLowerCase();
  // Keyword overlap with the JD.
  const keywords = ['java','javascript','typescript','node','react','playwright','automation','backend','full stack',
    'ai','ml','langchain','mcp','rest','api','mysql','postgresql','sql','spring','aws','ci/cd','devops','qa','sdet'];
  for (const k of keywords) {
    if (joined.includes(k) && t.includes(k)) score += 1;
  }
  return score;
}

/**
 * Produce a factually-tailored resume: reorder sections/bullets to emphasize
 * relevance to the job, keep every word verbatim, write a new PDF.
 * Returns { tailoredPath, sourcePath, changes: string[] }.
 */
async function tailorResume(sourcePath, job, outputPath) {
  const jobText = [
    job.role_title || job.title || '',
    job.company || '',
    job.description || job.notes || '',
  ].join(' ');

  const text = await extractText(sourcePath);
  const sections = parseSections(text);

  const changes = [];
  // Identify the skills section to reorder keywords within it (verbatim list,
  // reordered by relevance).
  let skillsSectionIdx = sections.findIndex((s) => /technical skills|^skills$/i.test(s.title));
  if (skillsSectionIdx !== -1) {
    const skills = sections[skillsSectionIdx].lines.join(' ');
    const reordered = reorderSkills(skills, jobText);
    if (reordered !== skills) {
      sections[skillsSectionIdx].lines = [reordered];
      changes.push('Reordered technical skills to emphasize role-relevant skills first');
    }
  }

  // Reorder experience bullets: most relevant first (verbatim, no rewording).
  for (const section of sections) {
    if (/experience|projects/i.test(section.title)) {
      const ordered = reorderBullets(section.lines, jobText);
      if (ordered.join('\n') !== section.lines.join('\n')) {
        section.lines = ordered;
        changes.push(`Reordered ${section.title} bullets by relevance to the role`);
      }
    }
  }

  // Reorder sections: put most relevant sections first, but keep identity at top.
  const header = sections[0];
  const body = sections.slice(1);
  body.sort((a, b) => sectionScore(b, jobText) - sectionScore(a, jobText));
  const orderedSections = [header, ...body];
  if (body.length > 1) changes.push('Reordered sections to highlight the most relevant experience first');

  const tailoredText = renderSections(orderedSections);

  const out = outputPath || path.join(TAILOR_DIR, `tailored_${sanitize(job.company)}_${sanitize(job.role_title || job.title || 'role')}_${Date.now()}.pdf`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await writePdf(out, tailoredText);

  return { tailoredPath: out, sourcePath, changes };
}

function reorderSkills(skills, jobText) {
  const t = jobText.toLowerCase();
  const parts = skills.split(/[,•/|]/).map((s) => s.trim()).filter(Boolean);
  const ranked = [...parts].sort((a, b) => {
    const al = a.toLowerCase(), bl = b.toLowerCase();
    const ah = keywordHits(al, t), bh = keywordHits(bl, t);
    if (bh !== ah) return bh - ah;
    return a.localeCompare(b);
  });
  return ranked.join(', ');
}

function keywordHits(skill, text) {
  let n = 0;
  const s = skill.toLowerCase();
  for (const k of ['java','javascript','typescript','node','react','playwright','automation','backend','full stack',
    'ai','ml','langchain','mcp','rest','api','mysql','postgresql','sql','spring','aws','ci/cd','devops','qa','sdet']) {
    if (s.includes(k) && text.includes(k)) n += 1;
  }
  return n;
}

function reorderBullets(lines, jobText) {
  const bullets = lines.filter((l) => l.startsWith('•') || l.startsWith('-') || /^\d+\./.test(l));
  const nonBullets = lines.filter((l) => !(l.startsWith('•') || l.startsWith('-') || /^\d+\./.test(l)));
  if (bullets.length <= 1) return lines;
  const ordered = [...bullets].sort((a, b) => keywordRelevance(b, jobText) - keywordRelevance(a, jobText));
  return [...nonBullets, ...ordered];
}

function keywordRelevance(line, jobText) {
  const t = jobText.toLowerCase();
  const l = line.toLowerCase();
  let n = 0;
  for (const k of ['java','javascript','typescript','node','react','playwright','automation','backend','full stack',
    'ai','ml','langchain','mcp','rest','api','mysql','postgresql','sql','spring','ci/cd','devops','qa','sdet','elasticsearch']) {
    if (l.includes(k) && t.includes(k)) n += 1;
  }
  return n;
}

function renderSections(sections) {
  const out = [];
  for (const section of sections) {
    out.push(section.title);
    for (const line of section.lines) out.push(line);
    out.push('');
  }
  return out.join('\n');
}

function sanitize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
}

/** Write plain text into a simple PDF (factual, no fabrication). */
function writePdf(outPath, text) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 50, left: 60, right: 60, bottom: 50 } });
    const stream = fs.createWriteStream(outPath);
    stream.on('finish', resolve);
    stream.on('error', reject);
    doc.pipe(stream);

    doc.font('Helvetica').fontSize(11);
    const lines = text.split(/\r?\n/);
    let y = doc.y;
    for (const line of lines) {
      if (y > 740) { doc.addPage(); y = 50; }
      const isHeader = /^(education|experience|projects|technical skills|skills|certifications|achievements|leadership|summary|objective)$/i.test(line.trim()) && line.trim().length < 60;
      doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(isHeader ? 12 : 10);
      doc.text(line, { continued: false });
      y = doc.y;
    }
    doc.end();
  });
}

module.exports = { extractText, parseSections, tailorResume };
