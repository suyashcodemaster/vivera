import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const reportPath = path.join(ROOT, 'bundle-report.json');

if (!fs.existsSync(reportPath)) {
  throw new Error('bundle-report.json missing. Run npm run build first.');
}

const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const failures = [];

function check(cond, msg) {
  if (!cond) failures.push(msg);
}

const home = report.routes['index.html'];
const seats = report.routes['seats.html'];

check(Boolean(home), 'Missing index.html in bundle report');
check(Boolean(seats), 'Missing seats.html in bundle report');

if (home) {
  const maxHomeTotal = 110 * 1024;
  const maxHomeJs = 8 * 1024;
  console.log(
    `[budget] / total=${home.totalFirstPartyGz}B (limit ${maxHomeTotal}B), js=${home.jsGz}B (limit ${maxHomeJs}B)`,
  );
  check(
    home.totalFirstPartyGz <= maxHomeTotal,
    `/ total compressed ${home.totalFirstPartyGz}B exceeds ${maxHomeTotal}B`,
  );
  check(home.jsGz <= maxHomeJs, `/ js compressed ${home.jsGz}B exceeds ${maxHomeJs}B`);
  for (const f of home.jsFiles) {
    const code = fs.readFileSync(path.join(DIST, f.replace(/^\//, '')), 'utf8');
    for (const forbidden of [
      'firebaseapp',
      'checkout.razorpay',
      'jsQR',
      'QRCode',
      'BarcodeDetector',
    ]) {
      check(!code.includes(forbidden), `Forbidden dependency "${forbidden}" leaked into / (${f})`);
    }
  }
}

if (seats) {
  const maxSeatsJs = 55 * 1024;
  console.log(`[budget] /seats js=${seats.jsGz}B (limit ${maxSeatsJs}B)`);
  check(seats.jsGz <= maxSeatsJs, `/seats js compressed ${seats.jsGz}B exceeds ${maxSeatsJs}B`);
  for (const f of seats.jsFiles) {
    const code = fs.readFileSync(path.join(DIST, f.replace(/^\//, '')), 'utf8');
    for (const forbidden of ['checkout.razorpay', 'jsQR', 'BarcodeDetector']) {
      check(
        !code.includes(forbidden),
        `Forbidden dependency "${forbidden}" leaked into /seats (${f})`,
      );
    }
  }
}

// Ensure production worker/ and src/ never import from tests/
function scanDirForTestsImport(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) scanDirForTestsImport(full);
    else if (/\.(ts|tsx|js|mjs|astro)$/.test(entry.name)) {
      const text = fs.readFileSync(full, 'utf8');
      if (/from\s+['"][^'"]*tests\//.test(text)) {
        failures.push(`Production file imports from tests/: ${path.relative(ROOT, full)}`);
      }
    }
  }
}

scanDirForTestsImport(path.join(ROOT, 'worker'));
scanDirForTestsImport(path.join(ROOT, 'src'));

if (failures.length > 0) {
  console.error('[budget] FAILED:\n - ' + failures.join('\n - '));
  process.exit(1);
}
console.log('[budget] All route size and isolation budgets passed.');
