let origin = process.env.APP_ORIGIN ?? 'https://vivera.pages.dev';
if (!origin || !origin.startsWith('http')) {
  console.error('[smoke] Missing APP_ORIGIN in environment');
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

await check('Route-specific headers for sign-in, payment and gate camera', async () => {
  for (const [path, permission] of [
    ['/login', 'https://apis.google.com'],
    ['/checkout', 'https://checkout.razorpay.com'],
    ['/scan', 'camera=(self)'],
  ]) {
    const response = await fetch(origin + path);
    const header =
      response.headers.get(path === '/scan' ? 'permissions-policy' : 'content-security-policy') ??
      '';
    if (
      !response.ok ||
      !header.includes(permission) ||
      header.split('default-src').length > 2 ||
      header.includes('camera=()')
    )
      throw new Error('Invalid policy for ' + path);
    if (!response.headers.get('cache-control')?.includes('no-store'))
      throw new Error('Expected no-store for ' + path);
    await response.body?.cancel();
  }
});
await check('No local fixture controls in client bundles', async () => {
  for (const path of ['/login', '/checkout']) {
    const html = await (await fetch(origin + path)).text();
    const entries = [...html.matchAll(/<script[^>]+src="(\/_astro\/[^"]+\.js)"/g)];
    if (!entries.length) throw new Error('No client entry for ' + path);
    for (const [, src] of entries) {
      const response = await fetch(origin + src);
      if (
        !response.ok ||
        /__local\/(login|pay)|VIT Student A|Simulate captured/.test(await response.text())
      )
        throw new Error('Missing or non-production client bundle: ' + src);
    }
  }
});
await check('Concert poster, seat map link and calendar', async () => {
  const html = await (await fetch(origin)).text();
  if (!html.includes('class="checkerboard"') || !html.includes('href="/seats"'))
    throw new Error('Missing poster links');
  const response = await fetch(origin + '/vivera.ics');
  if (!response.ok || !(await response.text()).includes('BEGIN:VEVENT'))
    throw new Error('Missing calendar');
});

await check(
  'Offline scanner shell matches the Worker and contains only local public assets',
  async () => {
    const health = await (await fetch(origin + '/api/health')).json();
    const sw = await fetch(origin + '/scan-sw.js');
    if (!sw.ok || !sw.headers.get('content-type')?.includes('javascript'))
      throw new Error('Missing scanner service worker');
    const code = await sw.text();
    if (!code.includes("'vivera-scan-" + health.data.build + "'"))
      throw new Error('Worker and scanner build IDs differ');
    const list = JSON.parse(code.match(/const ALLOWLIST = (\[.*?\]);/)?.[1] ?? '[]');
    if (!list.includes('/scan') || !list.some((path) => path.includes('decoder.worker')))
      throw new Error('Missing scanner or camera decoder');
    await Promise.all(
      list.map(async (path) => {
        if (!/^\/(?:scan|favicon\.svg|(?:_astro|fonts)\/[a-zA-Z0-9._-]+)$/.test(path))
          throw new Error('Unexpected route in precache');
        const asset = await fetch(origin + path);
        if (
          !asset.ok ||
          asset.redirected ||
          (path !== '/scan' && asset.headers.get('content-type')?.includes('text/html'))
        )
          throw new Error('Missing scanner asset ' + path);
        await asset.arrayBuffer();
      }),
    );
  },
);

const failed = checks.filter((c) => !c.ok);
if (failed.length > 0) {
  console.error(`[smoke] ${failed.length} check(s) failed.`);
  process.exit(1);
}
console.log(`[smoke] All ${checks.length} GET-only smoke checks passed.`);
