import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localFlag = process.argv.includes('--local');
const DIST = path.join(ROOT, localFlag ? 'dist-local' : 'dist');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function hashFile8(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

function runPrepare() {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

function runAstroBuild() {
  const buildId = hashBuildVersion();
  const env = {
    ...process.env,
    PUBLIC_VIVERA_BUILD: buildId,
    PUBLIC_VIVERA_LOCAL: localFlag ? 'true' : 'false',
  };
  const astroBin = path.join(ROOT, 'node_modules', 'astro', 'bin', 'astro.mjs');
  execFileSync(process.execPath, [astroBin, 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
  return buildId;
}

function hashBuildVersion() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'local';
  }
}

function hashAndRewriteFonts() {
  const fontsDir = path.join(DIST, 'fonts');
  const rewrites = new Map();
  for (const name of ['anton-latin.woff2', 'dm-sans-latin.woff2']) {
    const full = path.join(fontsDir, name);
    if (!fs.existsSync(full)) continue;
    const h = hashFile8(full);
    const ext = path.extname(name);
    const base = path.basename(name, ext);
    const hashed = `${base}.${h}${ext}`;
    fs.renameSync(full, path.join(fontsDir, hashed));
    rewrites.set(`/fonts/${name}`, `/fonts/${hashed}`);
  }

  for (const file of walkFiles(DIST)) {
    if (!file.endsWith('.html') && !file.endsWith('.css') && !file.endsWith('.js')) continue;
    let content = fs.readFileSync(file, 'utf8');
    let changed = false;
    for (const [from, to] of rewrites.entries()) {
      if (content.includes(from)) {
        content = content.split(from).join(to);
        changed = true;
      }
    }
    if (changed) fs.writeFileSync(file, content, 'utf8');
  }
  console.log('[build] Content-hashed fonts:', Object.fromEntries(rewrites));
}

function writeHeaders() {
  const baseCsp =
    "default-src 'self'; img-src 'self' data: blob:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const loginCsp =
    "default-src 'self'; img-src 'self' data: blob: https://*.googleusercontent.com; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' https://apis.google.com https://*.firebaseapp.com; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://*.googleapis.com https://*.firebaseapp.com; frame-src 'self' https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const authApiCsp =
    "default-src 'self'; img-src 'self' data: blob:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' https://apis.google.com; connect-src 'self' ws: wss: https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://*.googleapis.com; frame-src 'self' https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const checkoutCsp =
    "default-src 'self'; img-src 'self' data: blob: https://cdn.razorpay.com; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' https://checkout.razorpay.com https://apis.google.com; connect-src 'self' ws: wss: https://api.razorpay.com https://lumberjack.razorpay.com https://checkout.razorpay.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://*.googleapis.com; frame-src https://api.razorpay.com https://checkout.razorpay.com https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const scanCsp =
    "default-src 'self'; img-src 'self' data: blob:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' https://apis.google.com; worker-src 'self'; connect-src 'self' ws: wss: https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://*.googleapis.com; media-src 'self' blob:; frame-src 'self' https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

  const headers = [
    '/*',
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: no-referrer',
    '  Cross-Origin-Opener-Policy: same-origin-allow-popups',
    '  X-Frame-Options: DENY',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
    `  Content-Security-Policy: ${baseCsp}`,
    '  Cache-Control: public, max-age=0, must-revalidate',
    '',
    '/_astro/*',
    '  ! Cache-Control',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '/fonts/*',
    '  ! Cache-Control',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '/vivera.ics',
    '  Content-Type: text/calendar; charset=utf-8',
    '  Content-Disposition: attachment; filename="vivera.ics"',
    '',
    ...Object.entries({
      '/review': baseCsp,
      '/review/login': loginCsp,
      '/review/seats': authApiCsp,
      '/review/checkout': checkoutCsp,
      '/review/ticket': authApiCsp,
      '/review/ops': authApiCsp,
      '/review/scan': scanCsp,
    }).flatMap(([route, csp]) => [
      route,
      ...(route === '/review/scan'
        ? [
            '  ! Permissions-Policy',
            '  Permissions-Policy: camera=(self), microphone=(), geolocation=()',
          ]
        : []),
      '  ! Content-Security-Policy',
      `  Content-Security-Policy: ${csp}`,
      '  ! Cache-Control',
      '  Cache-Control: private, no-store',
      '  X-Robots-Tag: noindex, nofollow',
      '',
    ]),
    '/login',
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${loginCsp}`,
    '  ! Cache-Control',
    '  Cache-Control: private, no-store',
    '',
    '/seats',
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${authApiCsp}`,
    '',
    '/checkout',
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${checkoutCsp}`,
    '  ! Cache-Control',
    '  Cache-Control: private, no-store',
    '',
    '/ticket',
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${authApiCsp}`,
    '  ! Cache-Control',
    '  Cache-Control: private, no-store',
    '',
    '/ops',
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${authApiCsp}`,
    '  ! Cache-Control',
    '  Cache-Control: private, no-store',
    '',
    '/scan',
    '  ! Permissions-Policy',
    '  Permissions-Policy: camera=(self), microphone=(), geolocation=()',
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${scanCsp}`,
    '  ! Cache-Control',
    '  Cache-Control: private, no-store',
    '',
    '/scan-sw.js',
    '  ! Cache-Control',
    '  Cache-Control: public, max-age=0, must-revalidate',
    '',
  ].join('\n');

  // Advertise the two render-blocking stylesheets before parsing the poster.
  // Keep release-specific asset hashes out of the reusable public template.
  const styles = collectAssetsForHtml('index.html').css;
  const hints = styles.map((href) => '<' + href + '>; rel=preload; as=style').join(', ');
  const output = hints ? headers + '\n/\n  Link: ' + hints + '\n' : headers;
  fs.writeFileSync(path.join(DIST, '_headers'), output, 'utf8');
  if (!localFlag) fs.writeFileSync(path.join(ROOT, 'public', '_headers'), headers, 'utf8');
  console.log('[build] Wrote route headers for', path.basename(DIST));
}

function collectAssetsForHtml(htmlRel) {
  const full = path.join(DIST, htmlRel);
  if (!fs.existsSync(full)) return { html: [], css: [], js: [] };
  const visited = new Set();
  const css = new Set();
  const js = new Set();
  const html = [htmlRel];

  function scanJs(assetUrl) {
    if (visited.has(assetUrl)) return;
    visited.add(assetUrl);
    const local = path.join(DIST, assetUrl.replace(/^\//, ''));
    if (!fs.existsSync(local)) return;
    js.add(assetUrl);
    const code = fs.readFileSync(local, 'utf8');
    // Match static ES module imports (relative ./chunk.js or /_astro/chunk.js)
    const dirUrl = path.posix.dirname(assetUrl);
    const importRe = /(?:from|import)\s*["']((?:\.\.?\/|\/_astro\/)[^"']+\.js)["']/g;
    let m;
    while ((m = importRe.exec(code)) !== null) {
      const resolved = m[1].startsWith('/')
        ? m[1]
        : path.posix.normalize(path.posix.join(dirUrl, m[1]));
      scanJs(resolved);
    }
  }

  const htmlText = fs.readFileSync(full, 'utf8');
  const scriptRe = /<script[^>]+src=["'](\/[^"']+\.js)["']/g;
  const cssRe = /<link[^>]+rel=["']stylesheet["'][^>]+href=["'](\/[^"']+\.css)["']/g;
  let m;
  while ((m = cssRe.exec(htmlText)) !== null) css.add(m[1]);
  while ((m = scriptRe.exec(htmlText)) !== null) scanJs(m[1]);

  // Also grab any stylesheet referenced inside JS chunks (e.g. dynamic CSS)
  return { html, css: [...css], js: [...js] };
}

function writeScannerSw(buildId) {
  const scanAssets = collectAssetsForHtml('scan.html');
  const fonts = walkFiles(path.join(DIST, 'fonts'))
    .filter((f) => f.endsWith('.woff2'))
    .map((f) => `/fonts/${path.basename(f)}`);
  // Gate custody is statically imported by the scanner. The decoder is a
  // module worker, so it isn't reachable via ES import statements.
  const decoders = walkFiles(path.join(DIST, '_astro'))
    .filter((f) => /decoder\.worker[-.].*\.js$/.test(f))
    .map((f) => '/_astro/' + path.basename(f));
  if (!decoders.length) throw new Error('Missing offline camera decoder');
  const allowlist = [
    ...new Set([
      '/scan',
      '/favicon.svg',
      ...scanAssets.css,
      ...scanAssets.js,
      ...decoders,
      ...fonts,
    ]),
  ];
  const swCode = `/* Vivera dedicated scanner service worker — version ${buildId} */
const CACHE = 'vivera-scan-${buildId}';
const ALLOWLIST = ${JSON.stringify(allowlist)};

// Do not replace a scanner version while this browser holds a gate, even if
// every tab is closed. A rejected installation leaves the old worker active.
async function hasAssignment(){
  const db = await new Promise((resolve,reject)=>{
    const req=indexedDB.open('vivera-custody-v1');
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>resolve(req.result);
  });
  try {
    for(const name of ['setup','meta']){
      if(!db.objectStoreNames.contains(name))continue;
      const count=await new Promise((resolve,reject)=>{
        const r=db.transaction(name).objectStore(name).count();
        r.onerror=()=>reject(r.error);r.onsuccess=()=>resolve(r.result);
      });
      if(count)return true;
    }
    return false;
  } finally {db.close();}
}

self.addEventListener('install', (event) => {
 event.waitUntil((async()=>{
   if(await hasAssignment())throw new Error('Gate assignment is active');
   const cache=await caches.open(CACHE);
   await cache.addAll(ALLOWLIST);
 })());
});
self.addEventListener('activate',(event)=>{
 event.waitUntil((async()=>{
   if(!await hasAssignment()){
     for(const name of await caches.keys()){
       if(name.startsWith('vivera-scan-')&&name!==CACHE)await caches.delete(name);
     }
   }
   await self.clients.claim();
 })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__local/')) {
    return; // Never cache API responses
  }
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/scan' || ALLOWLIST.includes(url.pathname)) {
    event.respondWith(
      (async()=>{
        if(url.pathname==='/scan' && !await hasAssignment())return fetch(event.request);
        const cache=await caches.open(CACHE);
        return (await cache.match(url.pathname)) || fetch(event.request);
      })()
    );
  }
});
`;
  fs.writeFileSync(path.join(DIST, 'scan-sw.js'), swCode, 'utf8');
  console.log(`[build] Wrote dist/scan-sw.js (${allowlist.length} precached entries)`);
}

function gzipSize(filePath) {
  const buf = fs.readFileSync(filePath);
  return zlib.gzipSync(buf, { level: 9 }).byteLength;
}

function writeBundleReport(buildId) {
  const pages = [
    'index.html',
    'night.html',
    'entry.html',
    'help.html',
    'review.html',
    'review/login.html',
    'review/seats.html',
    'review/checkout.html',
    'review/ticket.html',
    'review/ops.html',
    'review/scan.html',
    'login.html',
    'seats.html',
    'checkout.html',
    'ticket.html',
    'ops.html',
    'scan.html',
  ];
  const report = { buildId, local: localFlag, generatedAt: new Date().toISOString(), routes: {} };

  for (const page of pages) {
    const assets = collectAssetsForHtml(page);
    const htmlPath = path.join(DIST, page);
    if (!fs.existsSync(htmlPath)) continue;
    const htmlGz = gzipSize(htmlPath);
    const cssGz = assets.css.reduce(
      (acc, rel) => acc + gzipSize(path.join(DIST, rel.replace(/^\//, ''))),
      0,
    );
    const jsGz = assets.js.reduce(
      (acc, rel) => acc + gzipSize(path.join(DIST, rel.replace(/^\//, ''))),
      0,
    );
    report.routes[page] = {
      htmlGz,
      cssGz,
      jsGz,
      totalFirstPartyGz: htmlGz + cssGz + jsGz,
      cssFiles: assets.css,
      jsFiles: assets.js,
    };
  }
  fs.writeFileSync(
    path.join(ROOT, 'bundle-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  console.log('[build] Wrote bundle-report.json');
}

runPrepare();
const buildId = runAstroBuild();
hashAndRewriteFonts();
writeHeaders();
writeScannerSw(buildId);
if (!localFlag) writeBundleReport(buildId);
