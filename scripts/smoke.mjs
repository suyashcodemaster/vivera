import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let origin = process.env.APP_ORIGIN ?? '';

if (!origin) {
  const secretsPath = path.join(ROOT, '.secrets.local.json');
  if (fs.existsSync(secretsPath)) {
    const s = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    origin = s.APP_ORIGIN ?? '';
  }
}

if (!origin || !origin.startsWith('http')) {
  console.error('[smoke] Missing APP_ORIGIN in environment or .secrets.local.json');
  process.exit(1);
}
origin = origin.replace(/\/$/, '');

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`[smoke] PASS: ${name}`);
  } catch (err) {
    checks.push({ name, ok: false, error: err.message });
    console.error(`[smoke] FAIL: ${name} -> ${err.message}`);
  }
}

await check('GET /api/health sanitized', async () => {
  const r = await fetch(`${origin}/api/health`);
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (!j.data?.ok || j.data?.testMode !== true) throw new Error('Unexpected health payload');
  if (r.headers.get('x-content-type-options') !== 'nosniff') throw new Error('Missing nosniff');
});

await check('GET /api/availability', async () => {
  const r = await fetch(`${origin}/api/availability`);
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (typeof j.data?.map !== 'string' || j.data.map.length !== 100) {
    throw new Error('Availability map must be 100 characters');
  }
});

await check('GET /api/does-not-exist returns JSON 404', async () => {
  const r = await fetch(`${origin}/api/does-not-exist`);
  if (r.status !== 404) throw new Error(`Expected 404, got ${r.status}`);
  const ct = r.headers.get('content-type') ?? '';
  if (!ct.includes('application/json')) throw new Error(`Expected JSON, got ${ct}`);
});

await check('GET /__local/invariants blocked in production', async () => {
  const r = await fetch(`${origin}/__local/invariants`);
  if (r.status !== 404 && r.status !== 403) throw new Error(`Expected 404/403, got ${r.status}`);
});

await check('Anonymous /api/me denied (401 no-store)', async () => {
  const r = await fetch(`${origin}/api/me`);
  if (r.status !== 401) throw new Error(`Expected 401, got ${r.status}`);
  if (!(r.headers.get('cache-control') ?? '').includes('no-store')) {
    throw new Error('Expected private, no-store on /api/me');
  }
});

await check('Anonymous /api/admin/overview denied (401)', async () => {
  const r = await fetch(`${origin}/api/admin/overview`);
  if (r.status !== 401) throw new Error(`Expected 401, got ${r.status}`);
});

for (const page of ['/', '/night', '/entry', '/help', '/seats']) {
  await check(`GET ${page} returns HTML 200 with security headers`, async () => {
    const r = await fetch(`${origin}${page}`);
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    if (!(r.headers.get('content-type') ?? '').includes('text/html')) {
      throw new Error('Expected text/html');
    }
    if (r.headers.get('referrer-policy') !== 'no-referrer') {
      throw new Error('Missing Referrer-Policy: no-referrer');
    }
  });
}

const failed = checks.filter((c) => !c.ok);
if (failed.length > 0) {
  console.error(`[smoke] ${failed.length} check(s) failed.`);
  process.exit(1);
}
console.log(`[smoke] All ${checks.length} GET-only smoke checks passed.`);
