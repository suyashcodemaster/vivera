import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hosting = path.join(root, 'hosting');
const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const cli = (args, options = {}) =>
  execFileSync(process.execPath, [wrangler, ...args], {
    cwd: hosting,
    stdio: 'inherit',
    ...options,
  });
const { name } = JSON.parse(fs.readFileSync(path.join(hosting, 'wrangler.jsonc'), 'utf8'));
const projects = JSON.parse(
  cli(['pages', 'project', 'list', '--json'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
  }),
);
if (
  !projects.some(
    (p) => p['Project Name'] === name && p['Project Domains']?.includes('vivera.pages.dev'),
  )
) {
  throw new Error(
    'Expected existing Pages project and reserved production domain. Refusing to create a new project during release.',
  );
}
const report = JSON.parse(fs.readFileSync(path.join(root, 'bundle-report.json'), 'utf8'));
const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();
if (report.buildId !== head)
  throw new Error('Stale production build. Run the Worker release from this commit first.');
execFileSync(process.execPath, [path.join(root, 'scripts', 'assert-budget.mjs')], {
  cwd: root,
  stdio: 'inherit',
});
// In the pinned Wrangler version, --force keeps the upload on Pages instead of
// delegating to a Worker when an agent runs the CLI. The project must already exist.
cli(['pages', 'deploy', '../dist', '--project-name', name, '--branch', 'main', '--force']);
