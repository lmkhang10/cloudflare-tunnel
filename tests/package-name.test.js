import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME, SWITCH_COMMANDS, TunnelKitService, followRename, installedPackage, packageNameCheck } from '../dist/index.js';
import { legacyPackage } from '../scripts/legacy-package.mjs';

test('the last version under the old name only points to the new package', () => {
  const source = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { manifest, readme } = legacyPackage(source);
  assert.deepEqual([manifest.name, manifest.version], [LEGACY_PACKAGE_NAME, '0.5.3']);
  assert.deepEqual([manifest.bin, manifest.dependencies], [source.bin, source.dependencies], 'it keeps working until the user switches');
  assert.match(readme, /no longer gets updates/);
  for (const command of SWITCH_COMMANDS.split(' && ')) assert.ok(readme.includes(command), command);
  assert.throws(() => legacyPackage({ name: 'something-else' }), /Expected to pack cloudflare-tool-kit/);
});

test('the installed package name comes from package.json, so an install under the old name is recognized', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(installedPackage(), { name: manifest.name, version: manifest.version });
  assert.equal(manifest.name, PACKAGE_NAME);
});

test('installs under the old name are told how to switch; new installs are not', () => {
  assert.equal(packageNameCheck(PACKAGE_NAME), undefined);
  const check = packageNameCheck(LEGACY_PACKAGE_NAME);
  assert.equal(check.state, 'warning');
  assert.match(check.detail, /now Cloudflare Tool Kit.*no longer gets updates/);
  assert.equal(check.fix, SWITCH_COMMANDS);
  assert.match(SWITCH_COMMANDS, /^npm uninstall --global cloudflare-tunnel-kit && npm install --global cloudflare-tool-kit && cftk daemon restart$/);
});

test('doctor lists the rename first for an install under the old name', async () => {
  const service = new TunnelKitService({ store: { listProjects: () => [], listTunnels: () => [], listAccounts: () => [] }, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: { version: async () => ({ ok: true, value: { version: '2026.12.0' } }) }, packageName: LEGACY_PACKAGE_NAME });
  assert.equal(service.packageName, LEGACY_PACKAGE_NAME);
  const report = await service.doctor();
  assert.deepEqual([report.checks[0].name, report.checks[0].state], ['Package name', 'warning']);
});

test('a path into the removed old package leads to the new one beside it', () => {
  const old = '/lib/node_modules/cloudflare-tunnel-kit/dist/cli/main.js'; const current = '/lib/node_modules/cloudflare-tool-kit/dist/cli/main.js';
  assert.equal(followRename(old, file => file === current), current);
  assert.equal(followRename(old, () => true), old, 'the old package is still installed');
  assert.equal(followRename(old, () => false), old, 'nothing to follow to');
});
