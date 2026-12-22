import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LEGACY_PACKAGE_NAME, SWITCH_COMMANDS, TunnelKitService, UpdateService, compareVersions, cloudflaredUpgradeHint } from '../dist/index.js';

test('compares dotted versions including pre-releases', () => {
  assert.equal(compareVersions('0.1.13', '0.1.12'), 1);
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1);
  assert.equal(compareVersions('v2026.9.1', '2026.9.1'), 0);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
});

test('suggests brew for Homebrew cloudflared and a download link otherwise', () => {
  assert.equal(cloudflaredUpgradeHint('/opt/homebrew/Cellar/cloudflared/2026.6.0/bin/cloudflared'), 'brew upgrade cloudflared');
  assert.match(cloudflaredUpgradeHint('/usr/local/bin/cloudflared-unmanaged'), /github\.com\/cloudflare\/cloudflared/);
});

async function harness({ latest = '0.2.0', verifyVersion = latest, global = true, failInstall = false, packageName = 'cloudflare-tool-kit' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-updates-'));
  const npmRoot = path.join(root, 'lib', 'node_modules'); const cliPath = path.join(global ? npmRoot : root, 'cloudflare-tool-kit', 'main.js');
  await mkdir(path.dirname(cliPath), { recursive: true }); await writeFile(cliPath, '');
  const calls = [];
  const run = async (executable, args) => {
    calls.push([path.basename(executable), ...args]);
    if (args[0] === 'root') return { exitCode: 0, stdout: `${npmRoot}\n`, stderr: '' };
    if (args[0] === 'install') return { exitCode: failInstall ? 1 : 0, stdout: '', stderr: failInstall ? 'EACCES: permission denied' : '' };
    if (args[1] === '--version') return { exitCode: 0, stdout: `${verifyVersion}\n`, stderr: '' };
    return { exitCode: 1, stdout: '', stderr: '' };
  };
  const requested = [];
  const fetchImpl = async url => (requested.push(url), { ok: true, json: async () => url.includes('registry.npmjs.org') ? { version: latest } : { tag_name: '2026.9.0' } });
  const service = new UpdateService({ packageName, currentVersion: '0.1.12', nodePath: path.join(root, 'bin', 'node'), cliPath, fetchImpl, run, cloudflared: async () => ({ version: '2026.6.0', path: '/opt/homebrew/Cellar/cloudflared/bin/cloudflared' }) });
  return { root, service, calls, requested, dispose: () => rm(root, { recursive: true, force: true }) };
}

test('detects a newer release for a global install and a newer cloudflared', async () => {
  const h = await harness();
  const state = await h.service.check();
  assert.equal(state.available, true);
  assert.equal(state.latest, '0.2.0');
  assert.equal(state.installKind, 'global');
  assert.equal(state.cloudflared.available, true);
  assert.equal(state.cloudflared.hint, 'brew upgrade cloudflared');
  await h.dispose();
});

test('installs globally and verifies the new CLI before reporting success', async () => {
  const h = await harness();
  await h.service.check();
  assert.deepEqual(await h.service.install(), { version: '0.2.0' });
  assert.deepEqual(h.calls.find(call => call[1] === 'install'), ['npm', 'install', '--global', '--no-audit', '--no-fund', 'cloudflare-tool-kit@0.2.0']);
  await h.dispose();
});

test('allows only one install when requests arrive together', async t => {
  const h = await harness();
  t.after(h.dispose);
  await h.service.check();
  const [first, second] = await Promise.allSettled([h.service.install(), h.service.install()]);
  assert.deepEqual(first, { status: 'fulfilled', value: { version: '0.2.0' } });
  assert.equal(second.status, 'rejected');
  assert.match(second.reason.message, /already being installed/);
  assert.equal(h.calls.filter(call => call[1] === 'install').length, 1);
});
test('refuses local installs and reports install or verification failures', async () => {
  const local = await harness({ global: false });
  await local.service.check();
  await assert.rejects(local.service.install(), /not a global npm install/);
  await local.dispose();
  const broken = await harness({ verifyVersion: '0.1.12' });
  await broken.service.check();
  await assert.rejects(broken.service.install(), /left unchanged/);
  await broken.dispose();
  const denied = await harness({ failInstall: true });
  await denied.service.check();
  await assert.rejects(denied.service.install(), /EACCES/);
  await denied.dispose();
});

test('keeps working offline', async () => {
  const service = new UpdateService({ packageName: 'x', currentVersion: '1.0.0', nodePath: '/nope/node', cliPath: '/nope/cli.js', fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); }, run: async () => ({ exitCode: 1, stdout: '', stderr: '' }) });
  const state = await service.check();
  assert.equal(state.available, false);
  assert.match(state.error, /ENOTFOUND/);
});

test('a package not on npm yet counts as up to date, not as a network error', async () => {
  const fetchImpl = async url => url.includes('registry.npmjs.org') ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, json: async () => ({ tag_name: '2026.12.0' }) };
  const service = new UpdateService({ packageName: 'cloudflare-tool-kit', currentVersion: '0.4.0', nodePath: 'node', cliPath: '/nowhere/main.js', fetchImpl, run: async () => ({ exitCode: 1, stdout: '', stderr: '' }), cloudflared: async () => ({ version: '2026.12.0' }) });
  const state = await service.check();
  assert.equal(state.error, undefined);
  assert.equal(state.available, false);
  assert.equal(state.latest, '0.4.0');
  const down = new UpdateService({ packageName: 'cloudflare-tool-kit', currentVersion: '0.4.0', nodePath: 'node', cliPath: '/nowhere/main.js', fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }), run: async () => ({ exitCode: 1, stdout: '', stderr: '' }), cloudflared: async () => ({}) });
  assert.match((await down.check()).error, /Could not reach the npm registry: HTTP 503/);
});

test('the old package name points to the new one instead of updating itself', async t => {
  // The same version on both names: the switch is offered even though nothing is numerically newer.
  const h = await harness({ packageName: LEGACY_PACKAGE_NAME, latest: '0.1.12' });
  t.after(h.dispose);
  const state = await h.service.check();
  assert.ok(h.requested.includes('https://registry.npmjs.org/cloudflare-tool-kit/latest'));
  assert.ok(!h.requested.some(url => url.includes(LEGACY_PACKAGE_NAME)));
  assert.deepEqual([state.available, state.latest, state.installCommand], [true, '0.1.12', SWITCH_COMMANDS]);
  assert.notEqual(state.installKind, 'global', 'neither the UI nor automatic updates may install it in place');
  await assert.rejects(h.service.install(), /now Cloudflare Tool Kit.*npm uninstall --global cloudflare-tunnel-kit/);
  assert.ok(!h.calls.some(call => call[1] === 'install'));
});

test('an install under the old name gets one notification with the switch commands', async t => {
  const h = await harness({ packageName: LEGACY_PACKAGE_NAME });
  t.after(h.dispose);
  const service = new TunnelKitService({ store: {}, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {}, updates: h.service, packageName: LEGACY_PACKAGE_NAME });
  await service.checkForUpdates();
  await service.checkForUpdates();
  const events = service.feed.list().events;
  assert.equal(events.length, 1);
  assert.match(events[0].title, /now Cloudflare Tool Kit/);
  assert.ok(events[0].message.includes(SWITCH_COMMANDS));
  assert.equal(events[0].notify, true);
});
