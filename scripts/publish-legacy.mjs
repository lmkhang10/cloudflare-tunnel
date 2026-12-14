#!/usr/bin/env node
// Publishes this version a second time as cloudflare-tunnel-kit, the name from before 0.4.0, so installs made
// under that name keep receiving updates through their own update check. The code is identical; only the
// package name differs, and the README starts with how to switch to cloudflare-tool-kit.
//   node scripts/publish-legacy.mjs            pack and publish
//   node scripts/publish-legacy.mjs --dry-run  pack and show what would be published
//   node scripts/publish-legacy.mjs --otp=123456  pass a one-time password instead of the browser sign-in
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEGACY = 'cloudflare-tunnel-kit';
const dryRun = process.argv.includes('--dry-run');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A fresh folder of our own under the system temp folder; only it is removed at the end.
const work = mkdtempSync(path.join(tmpdir(), 'cftk-legacy-'));
const run = (command, args) => execFileSync(command, args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const tarball = run('npm', ['pack', root, '--pack-destination', work]).trim().split('\n').at(-1);
  run('tar', ['-xzf', path.join(work, tarball), '-C', work]);
  const dir = path.join(work, 'package');
  const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (manifest.name !== 'cloudflare-tool-kit') throw new Error(`Expected to pack cloudflare-tool-kit, got ${manifest.name}.`);
  manifest.name = LEGACY;
  manifest.description = `Renamed to cloudflare-tool-kit. ${manifest.description}`;
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const readme = readFileSync(path.join(dir, 'README.md'), 'utf8');
  const notice = [
    '> **Renamed: this package is now [cloudflare-tool-kit](https://www.npmjs.com/package/cloudflare-tool-kit).** Installs under this name still get updates for now. Switch with:',
    '>',
    '> ```bash',
    `> npm uninstall --global ${LEGACY} && npm install --global cloudflare-tool-kit && cftk daemon restart`,
    '> ```',
    '',
  ].join('\n');
  writeFileSync(path.join(dir, 'README.md'), `${notice}\n${readme}`);
  console.log(`Publishing ${LEGACY}@${manifest.version}${dryRun ? ' (dry run)' : ''}`);
  // npm asks for a one-time password or a browser sign-in here, so it gets this terminal, not a pipe.
  const otp = process.argv.find(arg => arg.startsWith('--otp='));
  execFileSync('npm', ['publish', dir, '--access', 'public', ...(dryRun ? ['--dry-run'] : []), ...(otp ? [otp] : [])], { cwd: work, stdio: 'inherit' });
} finally {
  if (path.basename(work).startsWith('cftk-legacy-')) rmSync(work, { recursive: true, force: true });
}
