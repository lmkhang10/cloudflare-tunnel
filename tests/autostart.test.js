import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LaunchdAutostart, createAutostartBackend, programArguments, renderLaunchAgentPlist } from '../dist/index.js';

const spec = { nodePath: '/opt/node & co/bin/node', cliPath: '/lib/cftunnel/dist/cli/main.js', logDir: '/data/logs', pathEnv: '/opt/homebrew/bin:/usr/bin:/bin', env: { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: '/data' } };

test('renders a LaunchAgent with absolute paths, PATH, and restart-on-crash only', () => {
  const plist = renderLaunchAgentPlist(spec);
  assert.match(plist, /<string>vn\.cftunnel\.daemon<\/string>/);
  assert.deepEqual(programArguments(plist), [spec.nodePath, spec.cliPath, 'daemon', 'run']);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
  assert.match(plist, /<key>CFTUNNEL_LAUNCHD<\/key>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /node &amp; co/);
});

test('enables, reports stale paths, and disables through launchctl', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'cf-launchd-'));
  const calls = [];
  const run = async (executable, args) => { calls.push([executable, ...args]); return { exitCode: args[0] === 'print' ? 0 : 0, stdout: '', stderr: '' }; };
  const backend = new LaunchdAutostart({ home, uid: 501, run });
  const nodePath = path.join(home, 'node'); const cliPath = path.join(home, 'main.js');
  await writeFile(nodePath, ''); await writeFile(cliPath, '');
  const status = await backend.enable({ ...spec, nodePath, cliPath, logDir: path.join(home, 'logs') });
  assert.equal(status.enabled, true);
  assert.equal(status.stale, false);
  assert.deepEqual(calls.slice(0, 2), [['launchctl', 'bootout', 'gui/501/vn.cftunnel.daemon'], ['launchctl', 'bootstrap', 'gui/501', backend.file]]);
  assert.match(await readFile(backend.file, 'utf8'), /daemon<\/string>/);
  await rm(nodePath);
  const stale = await backend.status();
  assert.equal(stale.stale, true);
  assert.match(stale.detail, /missing node/);
  const disabled = await backend.disable();
  assert.equal(disabled.enabled, false);
  assert.equal(existsSync(backend.file), false);
  await rm(home, { recursive: true, force: true });
});

test('enabling an unchanged loaded LaunchAgent leaves it running', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cf-launchd-repeat-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const run = async (_command, args) => { calls.push(args[0]); return { exitCode: 0, stdout: '', stderr: '' }; };
  const backend = new LaunchdAutostart({ home, uid: 501, run });
  const installed = { ...spec, logDir: path.join(home, 'logs') };
  await backend.enable(installed);
  calls.length = 0;
  assert.equal((await backend.enable(installed)).loaded, true);
  assert.deepEqual(calls, ['print']);
});

test('uses the custom label in the file, plist, and launchctl job target', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cf-launchd-label-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const run = async (_command, args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; };
  const backend = new LaunchdAutostart({ home, uid: 501, label: 'vn.cftunnel.test', run });
  await backend.enable({ ...spec, logDir: path.join(home, 'logs') });
  assert.equal(path.basename(backend.file), 'vn.cftunnel.test.plist');
  assert.match(await readFile(backend.file, 'utf8'), /<key>Label<\/key>\s*<string>vn\.cftunnel\.test<\/string>/);
  assert.equal(await backend.kickstart(), true);
  await backend.disable();
  for (const [command, target] of calls) assert.equal(target, command === 'bootstrap' ? 'gui/501' : 'gui/501/vn.cftunnel.test');
});

test('keeps the saved plist when bootout fails and the job remains loaded', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cf-launchd-bootout-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let failBootout = false;
  const run = async (_command, args) => {
    const failed = failBootout && args[0] === 'bootout';
    return { exitCode: failed ? 1 : 0, stdout: '', stderr: failed ? 'Permission denied' : '' };
  };
  const backend = new LaunchdAutostart({ home, uid: 501, run });
  const installed = { ...spec, logDir: path.join(home, 'logs') };
  await backend.enable(installed);
  const saved = await readFile(backend.file, 'utf8');
  failBootout = true;
  await assert.rejects(backend.disable(), /Permission denied/);
  await assert.rejects(backend.enable({ ...installed, cliPath: '/new/bin/cli.js' }), /Permission denied/);
  assert.equal(await readFile(backend.file, 'utf8'), saved);
  assert.equal((await backend.status()).loaded, true);
});

test('surfaces launchctl failures and unsupported platforms clearly', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'cf-launchd-fail-'));
  const backend = new LaunchdAutostart({ home, uid: 501, run: async (_e, args) => ({ exitCode: args[0] === 'bootstrap' ? 5 : 0, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }) });
  await assert.rejects(backend.enable({ ...spec, logDir: path.join(home, 'logs') }), /Input\/output error/);
  const linux = createAutostartBackend({ platform: 'linux' });
  assert.equal((await linux.status()).supported, false);
  await assert.rejects(linux.enable(spec), /not supported on linux/);
  await rm(home, { recursive: true, force: true });
});
