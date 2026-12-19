import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { launcherMenu, mainMenu } from '../dist/cli/wizard.js';

test('terminal wizard presents the four primary English choices', () => {
  const output = mainMenu();
  assert.match(output, /Create a Quick Tunnel/);
  assert.match(output, /Set up a custom domain/);
  assert.match(output, /Open a saved project/);
  assert.match(output, /Check system requirements/);
});

test('bare cftk offers the app, the browser dashboard, and the terminal wizard', () => {
  const output = launcherMenu();
  assert.match(output, /1\. Open the app \(menu bar icon \+ window\)/);
  assert.match(output, /2\. Open the dashboard in your browser/);
  assert.match(output, /3\. Use the terminal wizard/);
});

test('non-interactive invocation does not hang when input is missing', async () => {
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, ['dist/cli/main.js'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => stdout += value);
    child.stderr.on('data', value => stderr += value);
    child.on('close', code => resolve({ code, output: stdout + stderr }));
  });
  assert.equal(result.code, 2);
  assert.match(result.output, /INTERACTIVE_INPUT_REQUIRED/);
  assert.match(result.output, /npx cf-tunnel ui/);
});

test('CLI help documents configurable loopback UI ports', async () => {
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, ['dist/cli/main.js', 'help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', value => output += value);
    child.stderr.on('data', value => output += value);
    child.on('close', code => resolve({ code, output }));
  });
  assert.equal(result.code, 0);
  assert.match(result.output, /--port PORT/);
  assert.match(result.output, /CLOUDFLARE_TOOL_KIT_UI_PORT/);
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, writeDaemonInfo } from '../dist/index.js';
import packageJson from '../package.json' with { type: 'json' };

function runCli(args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['dist/cli/main.js', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', value => output += value); child.stderr.on('data', value => output += value);
    child.on('close', code => resolve({ code, output }));
  });
}

test('prints the bare version for update verification', async () => {
  const result = await runCli(['--version']);
  assert.equal(result.output.trim(), packageJson.version);
});

test('routes lifecycle and DNS commands to the running background service', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-cli-daemon-'));
  const calls = [];
  const service = {
    getProject: async id => { calls.push(['status', id]); return { id, via: 'daemon' }; },
    stop: async id => { calls.push(['stop', id]); },
    start: async id => { calls.push(['start', id]); return { state: 'failed', error: { code: 'ORIGIN_DOWN' } }; },
    prepareQuick: async input => { calls.push(['prepare', input.projectPath]); return { id: 'plan', confirmations: [] }; },
    execute: async () => ({ state: 'succeeded' }),
    flushDnsCache: async () => { calls.push(['flush-dns']); return { flushed: true }; },
    startAll: async filter => { calls.push(['start-all', filter.folder]); return []; },
    stopAll: async filter => { calls.push(['stop-all', filter.folder]); },
  };
  const server = createServer({ service, sessionToken: 'cli-token', version: 'test', daemon: { pid: process.pid, startedAt: 'now', shutdown: async () => ({}), installUpdate: async () => ({}) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  writeDaemonInfo(dataDir, { pid: process.pid, port, token: 'cli-token', version: 'test', startedAt: 'now', url: `http://127.0.0.1:${port}` });
  try {
    const status = await runCli(['status', '--project', 'p1'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, /"via": "daemon"/);
    await runCli(['stop', '--project', 'p1'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    const started = await runCli(['start', '--project', 'p1', '--json'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(started.code, 1, started.output);
    assert.equal(JSON.parse(started.output).error.code, 'ORIGIN_DOWN');
    const flush = await runCli(['dns', 'flush', '--json'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(flush.code, 0, flush.output);
    assert.deepEqual(JSON.parse(flush.output), { flushed: true });
    const quick = await runCli(['quick', '--url', 'http://127.0.0.1:8000', '--path', 'src', '--yes', '--json'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(quick.code, 0, quick.output);
    assert.equal(JSON.parse(quick.output).state, 'succeeded');
    assert.equal((await runCli(['start', '--all', '--folder', 'Work'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir })).code, 0);
    assert.equal((await runCli(['stop', '--all', '--folder', ''], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir })).code, 0);
    assert.deepEqual(calls, [['status', 'p1'], ['stop', 'p1'], ['start', 'p1'], ['flush-dns'], ['prepare', path.resolve('src')], ['start-all', 'Work'], ['stop-all', '']]);
  } finally { server.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test('the terminal wizard can select a saved project and display its status', async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runWizard } from './dist/cli/wizard.js';
    await runWizard({
      listProjects: async () => [{ id: 'p1', displayName: 'Shop', status: 'Stopped' }],
      getProject: async id => ({ id, status: 'Stopped' }),
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  const prompts = [['Choose [1-4]:', '3\n'], ['Choose a project:', '1\n'], ['Action [start/stop/retry/status]', '\n']];
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
    if (prompts[0] && output.includes(prompts[0][0])) child.stdin.write(prompts.shift()[1]);
  });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, output);
  assert.match(output, /"id": "p1"/);
});

test('validates settings from the command line', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-cli-settings-'));
  try {
    const missing = await runCli(['settings', 'get', 'doesNotExist'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(missing.code, 1);
    assert.match(missing.output, /Unknown setting/);
    const bad = await runCli(['settings', 'set', 'protocol', 'udp'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(bad.code, 1); assert.match(bad.output, /auto, quic, http2/);
    const good = await runCli(['settings', 'set', 'protocol', 'http2'], { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir });
    assert.equal(good.code, 0); assert.match(good.output, /"protocol": "http2"/);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('rejects invalid create flags during preview without trying to launch the wizard', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-cli-preview-'));
  try {
    const env = { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir };
    const profile = await runCli(['quick', '--url', 'http://127.0.0.1:8000', '--profile', 'laravle', '--dry-run'], env);
    assert.equal(profile.code, 1, profile.output);
    assert.match(profile.output, /custom or laravel/);
    const missing = await runCli(['create', '--url', 'http://127.0.0.1:8000', '--dry-run'], env);
    assert.equal(missing.code, 1, missing.output);
    assert.match(missing.output, /--name.*--hostname/);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('sets and clears folder and tags, and filters CLI lists by normalized tag', async t => {
  const { openStateDatabase, StateStore } = await import('../dist/index.js');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-cli-grouping-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const db = openStateDatabase(path.join(dataDir, 'state.db'));
  const store = new StateStore(db);
  const shop = store.saveProject({ displayName: 'Shop', path: dataDir, profile: 'custom' });
  const docs = store.saveProject({ displayName: 'Docs', path: dataDir, profile: 'custom', tags: ['Work'] });
  db.close();
  const cli = async (...args) => {
    const result = await runCli(args, { CLOUDFLARE_TOOL_KIT_DATA_DIR: dataDir });
    assert.equal(result.code, 0, result.output);
    return JSON.parse(result.output);
  };
  await cli('folder', shop.id.slice(0, 8), 'My sites');
  await cli('tag', 'Shop', 'add', 'Work', ' work ', 'Blue');
  const filtered = await cli('list', '--folder', 'My sites', '--tag', 'WORK', '--json');
  assert.deepEqual(filtered.map(p => [p.id, p.folder, p.tags]), [[shop.id, 'My sites', ['Work', 'Blue']]]);
  assert.deepEqual((await cli('list', '--folder', '', '--json')).map(p => p.id), [docs.id]);
  await cli('tag', 'Shop', 'remove', 'WORK');
  assert.deepEqual((await cli('list', '--folder', 'My sites', '--json'))[0].tags, ['Blue']);
  await Promise.all([cli('tag', 'Shop', 'add', 'One'), cli('tag', 'Shop', 'add', 'Two')]);
  assert.deepEqual(new Set((await cli('list', '--folder', 'My sites', '--json'))[0].tags), new Set(['Blue', 'One', 'Two']));
  await cli('tag', 'Shop', '--clear');
  await cli('folder', 'Shop', '--clear');
  const saved = (await cli('list', '--folder', '', '--json')).find(p => p.id === shop.id);
  assert.equal(saved.folder, undefined);
  assert.deepEqual(saved.tags, []);
});
