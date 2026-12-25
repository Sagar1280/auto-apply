'use strict';

const fs = require('fs');
const path = require('path');

function ensureResume(profile, { dryRun, root = path.join(__dirname, '..', '..') } = {}) {
  const resumeDir = path.join(root, 'uploads');
  const resumePath = path.join(resumeDir, 'resume.pdf');
  fs.mkdirSync(resumeDir, { recursive: true });
  const configured = profile.resume && fs.existsSync(profile.resume) ? profile.resume
    : (fs.existsSync(resumePath) ? resumePath : null);
  if (!configured) {
    const candidates = [
      path.join(root, '..', '..', 'Desktop', 'Sagar_Murali_Resume.pdf'),
      path.join(root, '..', '..', 'Desktop', 'Sag_Res.pdf'),
      path.join(root, '..', '..', 'Desktop', 'CV.pdf'),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (found) {
      fs.copyFileSync(found, resumePath);
      return resumePath;
    }
    if (dryRun) return null;
    throw new Error('No resume found. Place your resume at uploads/resume.pdf or set resume.source in private/profile.json.');
  }
  if (configured !== resumePath) fs.copyFileSync(configured, resumePath);
  return resumePath;
}

module.exports = { ensureResume };
