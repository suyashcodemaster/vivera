import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preview = process.argv.includes('--preview');
const secretsPath = path.join(ROOT, '.secrets.local.json');

if (!fs.existsSync(secretsPath)) {
  console.error('[release] Missing .secrets.local.json. Run npm run prepare:app first.');
  process.exit(1);
}

const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));

if (!preview) {
  const required = [
    'APP_ORIGIN',
    'FIREBASE_PROJECT_ID',
    'FIREBASE_API_KEY',
    'ADMIN_UID',
    'RAZORPAY_KEY_ID',
    'RAZORPAY_KEY_SECRET',
    'RAZORPAY_WEBHOOK_SECRET',
    'PASS_KEY',
  ];
  const missing = required.filter((k) => !secrets[k] || String(secrets[k]).trim() === '');
  if (missing.length > 0) {
    console.error(`[release] Missing required keys in .secrets.local.json: ${missing.join(', ')}`);
    process.exit(1);
  }
  if (
    !String(secrets.APP_ORIGIN).startsWith('https://') ||
    String(secrets.APP_ORIGIN).endsWith('/')
  ) {
    console.error('[release] APP_ORIGIN must be an exact https:// origin with no trailing slash.');
    process.exit(1);
  }
  if (!String(secrets.RAZORPAY_KEY_ID).startsWith('rzp_test_')) {
    console.error(
      '[release] REFUSED: RAZORPAY_KEY_ID must begin with rzp_test_. Live keys are forbidden.',
    );
    process.exit(1);
  }
  if (secrets.PASS_KEY.length < 32 || secrets.RAZORPAY_WEBHOOK_SECRET.length < 32) {
    console.error(
      '[release] PASS_KEY and RAZORPAY_WEBHOOK_SECRET must be 32-byte random base64url strings.',
    );
    process.exit(1);
  }
}

// Check git status for accidental tracked secret files
const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split(/\r?\n/);
for (const file of tracked) {
  if (/^\.(secrets|env(?!\.example)|dev\.vars(?!\.example))/.test(file)) {
    console.error(`[release] REFUSED: sensitive file is tracked by git: ${file}`);
    process.exit(1);
  }
}

// Load optional .env.production.local for Astro build-time PUBLIC_* Firebase config
const prodEnvPath = path.join(ROOT, '.env.production.local');
const buildEnv = { ...process.env };
if (fs.existsSync(prodEnvPath)) {
  for (const line of fs.readFileSync(prodEnvPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k.startsWith('PUBLIC_')) buildEnv[k] = v;
  }
}
if (!preview) {
  for (const key of [
    'PUBLIC_FIREBASE_API_KEY',
    'PUBLIC_FIREBASE_PROJECT_ID',
    'PUBLIC_FIREBASE_APP_ID',
    'PUBLIC_FIREBASE_AUTH_DOMAIN',
  ]) {
    if (!buildEnv[key]?.trim()) throw new Error('Missing production sign-in configuration: ' + key);
  }
  if (buildEnv.PUBLIC_FIREBASE_PROJECT_ID !== secrets.FIREBASE_PROJECT_ID) {
    console.error(
      '[release] PUBLIC_FIREBASE_PROJECT_ID in .env.production.local does not match FIREBASE_PROJECT_ID in .secrets.local.json.',
    );
    process.exit(1);
  }
}

execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
  env: buildEnv,
});

execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'assert-budget.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
});

const wranglerBin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const args = [
  wranglerBin,
  'deploy',
  '--var',
  'BUILD_ID:' + JSON.parse(fs.readFileSync(path.join(ROOT, 'bundle-report.json'), 'utf8')).buildId,
];
if (
  !process.argv.includes('--preserve-secrets') &&
  (!preview || (secrets.FIREBASE_PROJECT_ID && secrets.FIREBASE_API_KEY))
) {
  args.push('--secrets-file', secretsPath);
}
execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
console.log(`[release] Deployed ${preview ? 'locked preview' : 'production Test Mode build'}.`);
