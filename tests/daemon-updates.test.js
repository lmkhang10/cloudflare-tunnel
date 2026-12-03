import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { UpdateService } from '../dist/app/updates.js';
import { connectDaemon, openStateDatabase, runDaemon, StateStore } from '../dist/index.js';

const HOUR = 3_600_000;
const STARTUP_DELAY = 30_000;
const cli = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));

async function startDaemon(t, settings) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-daemon-updates-'));
  const database = openStateDatabase(path.join(dataDir, 'state.db'));
  try { new StateStore(database).saveSettings(settings); }
  finally { database.close(); }
  const options = { dataDir, version: '0.1.0', nodePath: process.execPath, cliPath: '/unused/main.js', tray: false };
  let exited;
  const start = async () => {
    exited = runDaemon(options);
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      const client = await connectDaemon(dataDir);
      if (client) return client;
      await nextTurn();
    }
    assert.fail('The test daemon did not start');
  };
  t.after(async () => {
    t.mock.timers.reset();
    try { await (await connectDaemon(dataDir))?.post('/api/daemon/shutdown'); }
    finally {
      await exited;
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  return { client: await start(), dataDir, start, exit: () => exited };
}

test('automatic updates use the interval saved by the CLI before the prior interval expires', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const check = t.mock.method(UpdateService.prototype, 'check', async () => ({ available: false }));
  const { dataDir } = await startDaemon(t, { updateCheckIntervalHours: 24 });

  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 1);
  await promisify(execFile)(process.execPath, [cli, 'settings', 'set', 'updateCheckIntervalHours', '1'], {
    env: { ...process.env, CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir },
  });
  t.mock.timers.tick(HOUR);
  await nextTurn();
  assert.equal(check.mock.callCount(), 2);
});

test('turning on automatic checks through the API schedules a check promptly', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const check = t.mock.method(UpdateService.prototype, 'check', async () => ({ available: false }));
  const { client } = await startDaemon(t, { checkForUpdates: false });

  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 0);
  await client.post('/api/settings', { checkForUpdates: true });
  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 1);
});

test('the longest supported update interval does not trigger another check immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const check = t.mock.method(UpdateService.prototype, 'check', async () => ({ available: false }));
  await startDaemon(t, { updateCheckIntervalHours: 720 });

  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 1);
  now += 719 * HOUR;
  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 1);
  now += HOUR;
  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 2);
});

test('turning off automatic installs during a check prevents the pending install', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  let finishCheck;
  const pending = new Promise(resolve => { finishCheck = resolve; });
  const check = t.mock.method(UpdateService.prototype, 'check', () => pending);
  const install = t.mock.method(UpdateService.prototype, 'install', async () => { throw new Error('Unexpected install'); });
  const { client } = await startDaemon(t, { autoInstallUpdates: true });

  t.mock.timers.tick(STARTUP_DELAY);
  await nextTurn();
  assert.equal(check.mock.callCount(), 1);
  await client.post('/api/settings', { autoInstallUpdates: false });
  finishCheck({ available: true, latest: '0.2.0', installKind: 'global' });
  await nextTurn();
  assert.equal(install.mock.callCount(), 0);
});

test('the replacement daemon keeps the browser address after an update on an automatic port', async t => {
  const previousLaunchd = process.env.CFTUNNEL_LAUNCHD;
  process.env.CFTUNNEL_LAUNCHD = '1';
  t.after(() => {
    if (previousLaunchd === undefined) delete process.env.CFTUNNEL_LAUNCHD;
    else process.env.CFTUNNEL_LAUNCHD = previousLaunchd;
  });
  t.mock.method(UpdateService.prototype, 'install', async () => ({ version: '0.2.0' }));
  const daemon = await startDaemon(t, { uiPort: 0, checkForUpdates: false });
  const { client } = daemon;

  assert.equal((await client.post('/api/updates/install')).restarting, true);
  assert.equal(await daemon.exit(), 75);
  const replacement = await daemon.start();
  assert.equal(replacement.info.url, client.info.url);
  assert.equal((await replacement.get('/api/settings')).values.uiPort, 0);
});
