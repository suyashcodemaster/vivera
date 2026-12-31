import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const action = process.argv[2];
if (action !== 'issue' && action !== 'revoke') {
  throw new Error('Usage: node scripts/review-link.mjs issue | revoke');
}
const root = path.resolve(import.meta.dirname, '..');
const file = '.secrets.review-link.txt';
const deadline = Date.parse('2027-02-21T00:00:00+05:30');
let binding = 'disabled';
let invitation = '';
if (action === 'issue') {
  if (Date.now() >= deadline) throw new Error('The event has ended.');
  execFileSync('git', ['check-ignore', '--quiet', file], { cwd: root });
  const token = randomBytes(32).toString('base64url');
  binding = String(deadline) + ':' + createHash('sha256').update(token).digest('hex');
  invitation = 'https://vivera.pages.dev/review#' + token + '\n';
}

// Wrangler receives only the deadline and digest on stdin. Never print a link to CI logs.
const cli = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
execFileSync(process.execPath, [cli, 'secret', 'put', 'REVIEW_ACCESS', '--name', 'vivera'], {
  cwd: root,
  input: binding,
  stdio: ['pipe', 'inherit', 'inherit'],
});
fs.writeFileSync(path.join(root, file), invitation, { mode: 0o600 });
console.log(invitation ? 'Share privately from ' + file : 'Reviewer access revoked.');
