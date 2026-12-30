import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const port = Number(getArg('--port', '8788'));
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error(`Invalid port: ${port}`);
}

const skipBuild = process.argv.includes('--no-build');
if (!skipBuild || !fs.existsSync(path.join(ROOT, 'dist-local', 'index.html'))) {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), '--local'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
} else {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

const persistDir = path.join(ROOT, '.wrangler', `local-${port}-${process.pid}`);
fs.mkdirSync(persistDir, { recursive: true });

const wranglerBin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const protocol = process.argv.includes('--https') ? 'https' : 'http';
const origin = `${protocol}://127.0.0.1:${port}`;
const child = spawn(
  process.execPath,
  [
    wranglerBin,
    'dev',
    '--config',
    'wrangler.local.jsonc',
    '--local-protocol',
    protocol,
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--persist-to',
    persistDir,
    '--var',
    `APP_ORIGIN:${origin}`,
  ],
  { cwd: ROOT, stdio: 'inherit' },
);

const cleanup = () => {
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  try {
    fs.rmSync(persistDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
};

process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
child.on('exit', (code) => {
  try {
    fs.rmSync(persistDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  process.exit(code ?? 0);
});
