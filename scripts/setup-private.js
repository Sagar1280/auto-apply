// One-time private setup (local dev only). Everything it creates is gitignored
// and never committed:
//
//   private/profile.json      — your verified candidate profile (fill it in)
//   uploads/resume.pdf        — your original resume (source of truth)
//   .env                      — local runtime config
//
// Usage: npm run setup:private

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function copyIfMissing(src, dst) {
  if (fs.existsSync(dst)) { console.log(`already exists: ${dst}`); return; }
  if (!fs.existsSync(src)) { console.log(`SKIP (source missing): ${src}`); return; }
  fs.copyFileSync(src, dst);
  console.log(`created: ${dst}`);
}

ensureDir(path.join(ROOT, 'private'));
ensureDir(path.join(ROOT, 'uploads'));
ensureDir(path.join(ROOT, 'uploads', 'tailored'));
ensureDir(path.join(ROOT, 'reports'));
ensureDir(path.join(ROOT, 'screenshots'));
ensureDir(path.join(ROOT, 'data'));

// 1) Profile template
copyIfMissing(
  path.join(ROOT, 'config', 'profile.example.json'),
  path.join(ROOT, 'private', 'profile.json')
);

// 2) Resume: pick the most likely source on the Desktop.
const resumeCandidates = [
  path.join(ROOT, '..', '..', 'Sagar_Murali_Resume.pdf'),
  path.join(ROOT, '..', '..', 'Sag_Res.pdf'),
  path.join(ROOT, '..', '..', 'CV.pdf'),
];
const resumeSource = resumeCandidates.find((c) => fs.existsSync(c));
if (resumeSource) {
  copyIfMissing(resumeSource, path.join(ROOT, 'uploads', 'resume.pdf'));
} else {
  console.log('No resume found on Desktop — place one at uploads/resume.pdf manually.');
}

// 3) .env
copyIfMissing(path.join(ROOT, '.env.example'), path.join(ROOT, '.env'));

console.log('\nSetup complete. Next steps:');
console.log('  1. Edit private/profile.json with your verified details (it is gitignored).');
console.log('  2. Set DEEPSEEK_API_KEY and (optionally) DATABASE_URL in .env / GitHub Secrets.');
console.log('  3. Review config/boards.json and config/sources.json.');
console.log('  4. Run a dry run: npm run daily -- --dry-run');
