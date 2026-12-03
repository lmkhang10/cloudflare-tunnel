import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDaemon, findDaemon, openStateDatabase, readDaemonInfo, remoteService, runDaemon, spawnDaemon, StateStore, writeDaemonInfo } from '../dist/index.js';

const fixture = fileURLToPath(new URL('./helpers/fake-cloudflared.js', import.meta.url));
const cli = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));

test('rejects immediately when the daemon process cannot be spawned', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-daemon-spawn-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await assert.rejects(spawnDaemon({ nodePath: path.join(dataDir, 'missing'), cliPath: cli, dataDir, timeoutMs: 250 }), { code: 'ENOENT' });
});

test('concurrent daemon launches have one owner, and a crash releases that ownership', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-daemon-owner-'));
  openStateDatabase(path.join(dataDir, 'state.db')).close();
  const env = { ...process.env, CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir };
  const children = [];
  const start = () => {
    const child = spawn(process.execPath, [cli, 'daemon', 'run', '--no-tray'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const entry = { child, closed: once(child, 'close'), stderr: '' };
    child.stderr.setEncoding('utf8').on('data', chunk => { entry.stderr += chunk; });
    children.push(entry);
    return entry;
  };
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(children.map(entry => entry.closed));
    await rm(dataDir, { recursive: true, force: true });
  });
  async function waitForOwner(previousPid) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const daemon = await findDaemon(dataDir);
      if (daemon && daemon.pid !== previousPid) return daemon;
      if (children.every(({ child }) => child.exitCode !== null || child.signalCode !== null)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`Expected a running daemon. ${children.map(entry => entry.stderr).filter(Boolean).join('\n')}`);
  }
  start(); start(); start();
  const daemon = await waitForOwner();
  const owner = children.find(({ child }) => child.pid === daemon.pid);
  const duplicates = children.filter(entry => entry !== owner);
  const results = await Promise.race([
    Promise.all(duplicates.map(entry => entry.closed)),
    new Promise(resolve => setTimeout(resolve, 2000, []).unref()),
  ]);
  assert.deepEqual(results, [[0, null], [0, null]]);
  owner.child.kill('SIGKILL');
  await owner.closed;
  start();
  assert.notEqual((await waitForOwner(daemon.pid)).pid, daemon.pid);
});

test('ignores a stale daemon record whose process is gone', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-lock-'));
  writeDaemonInfo(dataDir, { pid: 999_999, port: 1, token: 't', version: '0', startedAt: 'x', url: 'http://127.0.0.1:1' });
  assert.equal(readDaemonInfo(dataDir).pid, 999_999);
  assert.equal(await findDaemon(dataDir), undefined);
  await rm(dataDir, { recursive: true, force: true });
});

test('runs in the background, restores auto-start projects, closes stale sessions, and stops connectors on shutdown', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-daemon-'));
  const origin = httpServer((_req, res) => res.end('ok'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${origin.address().port}`;
  const wrapper = path.join(dataDir, 'cloudflared');
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`); await chmod(wrapper, 0o755);

  const db = openStateDatabase(path.join(dataDir, 'state.db'));
  const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'Shop', path: dataDir, profile: 'custom' });
  store.saveTunnel({ projectId: project.id, kind: 'quick', localUrl });
  store.setProjectAutoStart(project.id, true);
  const stale = store.saveProject({ displayName: 'Stale', path: path.join(dataDir, 'gone'), profile: 'custom' });
  store.saveSession({ projectId: stale.id, processKey: 'quick:stale', state: 'running' });
  store.saveSettings({ cloudflaredPath: wrapper });
  db.close();

  const previous = process.env.FAKE_CLOUDFLARED_SCENARIO; process.env.FAKE_CLOUDFLARED_SCENARIO = 'quick-running';
  const exited = runDaemon({ dataDir, version: '9.9.9', nodePath: process.execPath, cliPath: '/unused/main.js', port: 0, tray: false });
  try {
    let client;
    for (let attempt = 0; attempt < 100 && !client; attempt++) { client = await connectDaemon(dataDir); if (!client) await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.ok(client, 'daemon answered');
    assert.equal(client.info.version, '9.9.9');
    const service = remoteService(client);
    let projects;
    for (let attempt = 0; attempt < 100; attempt++) { projects = await service.listProjects(); if (projects.find(p => p.id === project.id)?.status === 'Running') break; await new Promise(resolve => setTimeout(resolve, 50)); }
    const restored = projects.find(p => p.id === project.id);
    assert.equal(restored.status, 'Running');
    assert.match(restored.publicUrl, /trycloudflare\.com/);
    const settings = await client.get('/api/settings');
    assert.equal(settings.values.cloudflaredPath, wrapper);
    assert.ok((await client.get('/api/events')).events.some(event => event.type === 'quick-url'));

    await client.post('/api/daemon/shutdown', { resume: true });
    assert.equal(await exited, 0);
    assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'resume.json'), 'utf8')).projectIds, [project.id], 'restart remembers running tunnels');
    assert.equal(existsSync(path.join(dataDir, 'daemon.json')), false);
    const reopened = openStateDatabase(path.join(dataDir, 'state.db'));
    const after = new StateStore(reopened);
    assert.equal(after.listOpenSessions().length, 0, 'every session is closed after shutdown');
    reopened.close();
    assert.match(await readFile(path.join(dataDir, 'logs', 'daemon.log'), 'utf8'), /Closed 1 connector session/);
  } finally {
    if (previous === undefined) delete process.env.FAKE_CLOUDFLARED_SCENARIO; else process.env.FAKE_CLOUDFLARED_SCENARIO = previous;
    origin.close(); await rm(dataDir, { recursive: true, force: true });
  }
});
