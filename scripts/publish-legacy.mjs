#!/usr/bin/env node
// Publishes the last version of cloudflare-tunnel-kit, the name from before 0.4.0. The code is identical, but under
// the old name it tells users to switch to cloudflare-tool-kit instead of updating itself, and so does its README.
// Run it once, then `make deprecate-legacy`; releases no longer go out under the old name.
//   node scripts/publish-legacy.mjs            pack and publish
//   node scripts/publish-legacy.mjs --dry-run  pack and show what would be published
//   node scripts/publish-legacy.mjs --otp=123456  pass a one-time password instead of the browser sign-in
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyPackage } from './legacy-package.mjs';

const dryRun = process.argv.includes('--dry-run');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A fresh folder of our own under the system temp folder; only it is removed at the end.
const work = mkdtempSync(path.join(tmpdir(), 'cftk-legacy-'));
const run = (command, args) => execFileSync(command, args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const tarball = run('npm', ['pack', root, '--pack-destination', work]).trim().split('\n').at(-1);
  run('tar', ['-xzf', path.join(work, tarball), '-C', work]);
  const dir = path.join(work, 'package');
  const { manifest, readme } = legacyPackage(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')));
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(dir, 'README.md'), readme);
  console.log(`Publishing ${manifest.name}@${manifest.version}${dryRun ? ' (dry run)' : ''}`);
  // npm asks for a one-time password or a browser sign-in here, so it gets this terminal, not a pipe.
  const otp = process.argv.find(arg => arg.startsWith('--otp='));
  execFileSync('npm', ['publish', dir, '--access', 'public', ...(dryRun ? ['--dry-run'] : []), ...(otp ? [otp] : [])], { cwd: work, stdio: 'inherit' });
} finally {
  if (path.basename(work).startsWith('cftk-legacy-')) rmSync(work, { recursive: true, force: true });
}
