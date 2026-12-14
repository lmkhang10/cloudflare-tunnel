import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME, SWITCH_COMMANDS, TunnelKitService, installedPackage, packageNameCheck } from '../dist/index.js';

test('the installed package name comes from package.json, so updates keep the name they were installed under', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(installedPackage(), { name: manifest.name, version: manifest.version });
  assert.equal(manifest.name, PACKAGE_NAME);
});

test('installs under the old name are told how to switch; new installs are not', () => {
  assert.equal(packageNameCheck(PACKAGE_NAME), undefined);
  const check = packageNameCheck(LEGACY_PACKAGE_NAME);
  assert.equal(check.state, 'warning');
  assert.match(check.detail, /now Cloudflare Tool Kit/);
  assert.equal(check.fix, SWITCH_COMMANDS);
  assert.match(SWITCH_COMMANDS, /^npm uninstall --global cloudflare-tunnel-kit && npm install --global cloudflare-tool-kit && cftk daemon restart$/);
});

test('doctor lists the rename first for an install under the old name', async () => {
  const service = new TunnelKitService({ store: { listProjects: () => [], listTunnels: () => [], listAccounts: () => [] }, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: { version: async () => ({ ok: true, value: { version: '2026.12.0' } }) }, packageName: LEGACY_PACKAGE_NAME });
  assert.equal(service.packageName, LEGACY_PACKAGE_NAME);
  const report = await service.doctor();
  assert.deepEqual([report.checks[0].name, report.checks[0].state], ['Package name', 'warning']);
});
