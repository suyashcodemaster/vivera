import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), '--local'], {
  cwd: ROOT,
  stdio: 'inherit',
});

const wranglerBin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const child = spawn(
  process.execPath,
  [wranglerBin, 'dev', '--config', 'wrangler.local.jsonc', '--ip', '127.0.0.1', '--port', '8787'],
  { cwd: ROOT, stdio: 'inherit' },
);

const shutdown = () => {
  child.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
child.on('exit', (code) => process.exit(code ?? 0));
