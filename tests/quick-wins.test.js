import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openStateDatabase, StateStore, ProcessSupervisor, QuickTunnelWorkflow, NamedTunnelWorkflow, TunnelKitService, ActivityFeed,
  ConnectorHealthMonitor, normalizeOriginOptions, normalizeAllowedEmails, originRequestYaml, quickOriginFlags, applyTlsOptions,
  versionAtLeast, namedTunnelConfig, readReady, createServer, writeDaemonInfo,
} from '../dist/index.js';

const fixture = fileURLToPath(new URL('./helpers/fake-cloudflared.js', import.meta.url));
const metrics = async () => { const { freePort } = await import('../dist/providers/connector-metrics.js'); return `127.0.0.1:${await freePort()}`; };

async function tempStore(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const db = openStateDatabase(path.join(root, 'state.db'));
  return { root, db, store: new StateStore(db), done: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('validates origin options and email lists before they reach cloudflared', () => {
  assert.deepEqual(normalizeOriginOptions({ httpHostHeader: ' MyApp.test ', noTLSVerify: 'true', allowPrivateNetwork: false, originServerName: '' }).options, { httpHostHeader: 'myapp.test', noTLSVerify: true });
  assert.equal(normalizeOriginOptions({ httpHostHeader: 'http://evil/path' }).issues[0].field, 'httpHostHeader');
  assert.equal(normalizeOriginOptions('nope').issues[0].code, 'INPUT_INVALID_ORIGIN_OPTIONS');
  assert.deepEqual(normalizeAllowedEmails('Alice@Example.com, *@company.vn alice@example.com').emails, ['alice@example.com', '*@company.vn']);
  assert.equal(normalizeAllowedEmails('not-an-email').issues[0].code, 'INPUT_INVALID_ALLOWED_EMAILS');
  assert.deepEqual(normalizeAllowedEmails('').emails, []);
});

test('renders origin options as ingress originRequest and as Quick Tunnel flags', () => {
  const origin = { httpHostHeader: 'myapp.test', originServerName: 'myapp.test', noTLSVerify: true, allowPrivateNetwork: true };
  assert.equal(originRequestYaml(undefined), '');
  assert.match(originRequestYaml(origin), /originRequest:\n {6}httpHostHeader: "myapp.test"\n {6}originServerName: "myapp.test"\n {6}noTLSVerify: true\n/);
  assert.deepEqual(quickOriginFlags(origin), ['--http-host-header', 'myapp.test', '--origin-server-name', 'myapp.test', '--no-tls-verify']);
  const config = namedTunnelConfig({ uuid: 'u', credentialsPath: '/c.json', hostname: 'dev.example.com', localUrl: 'https://myapp.test', origin });
  assert.match(config, /service: "https:\/\/myapp.test"\n {4}originRequest:\n[\s\S]*noTLSVerify: true\n {2}- service: http_status:404\n$/);
  assert.doesNotMatch(config, /allowPrivateNetwork/);
});

test('treats an untrusted local certificate as a warning only when checks are off', () => {
  const tls = { reachable: false, error: { code: 'ORIGIN_TLS_INVALID', reason: 'x', fix: 'y' } };
  assert.equal(applyTlsOptions(tls, undefined).reachable, false);
  assert.equal(applyTlsOptions(tls, { noTLSVerify: true }).warning.code, 'ORIGIN_TLS_UNVERIFIED');
  assert.equal(versionAtLeast('2026.9.2', '2026.9.2'), true);
  assert.equal(versionAtLeast('2026.10.0', '2026.9.2'), true);
  assert.equal(versionAtLeast('2026.6.0', '2026.9.2'), false);
  assert.equal(versionAtLeast(undefined, '2026.9.2'), false);
});

test('starts a Quick Tunnel with an isolated config, its own metrics port, origin flags and allowed emails', async t => {
  const h = await tempStore('cf-quick-wins-');
  const record = path.join(h.root, 'argv.jsonl');
  const supervisor = new ProcessSupervisor();
  t.after(async () => { await supervisor.stopAll(); await h.done(); });
  const workflow = new QuickTunnelWorkflow({
    store: h.store, supervisor, executable: process.execPath, baseArgs: [fixture],
    env: { ...process.env, FAKE_CLOUDFLARED_SCENARIO: 'quick-metrics-only', FAKE_CLOUDFLARED_RECORD: record },
    originCheck: async () => ({ reachable: true, status: 200 }), metricsAddress: metrics,
    logFileFor: id => path.join(h.root, 'logs', `${id}.log`), isolatedConfig: path.join(h.root, 'projects', 'quick-tunnel.yml'),
  });
  const result = await workflow.run({ projectPath: h.root, profile: 'custom', localUrl: 'http://127.0.0.1:8000', origin: { httpHostHeader: 'myapp.test' }, allowedEmails: ['alice@example.com', '*@company.vn'] });
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  // The fake never prints the URL in this scenario, so it came from /quicktunnel.
  assert.equal(result.publicUrl, 'https://bulletin-tribe-catalog-pleasure.trycloudflare.com');
  const argv = JSON.parse(readFileSync(record, 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(argv.slice(argv.indexOf('--config'), argv.indexOf('--config') + 2), ['--config', path.join(h.root, 'projects', 'quick-tunnel.yml')]);
  assert.ok(argv.includes('--metrics'));
  assert.deepEqual(argv.slice(argv.indexOf('--http-host-header'), argv.indexOf('--http-host-header') + 2), ['--http-host-header', 'myapp.test']);
  assert.deepEqual(argv.filter((_, index) => argv[index - 1] === '--allowed-mail'), ['alice@example.com', '*@company.vn']);
  assert.match(readFileSync(path.join(h.root, 'projects', 'quick-tunnel.yml'), 'utf8'), /metrics-update-freq/);
  const saved = h.store.getTunnelForProject(result.projectId);
  assert.deepEqual(saved.origin, { httpHostHeader: 'myapp.test' });
  assert.deepEqual(saved.allowedEmails, ['alice@example.com', '*@company.vn']);
  assert.ok(supervisor.status(result.sessionKey).metricsAddress);
  // Restart keeps the saved options.
  await workflow.stop(result.projectId);
  const again = await workflow.restart(result.projectId);
  assert.equal(again.state, 'succeeded');
  assert.ok(JSON.parse(readFileSync(record, 'utf8').trim().split('\n').at(-1)).includes('--allowed-mail'));
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.match(readFileSync(path.join(h.root, 'logs', `${result.projectId}.log`), 'utf8'), /connector started[\s\S]*heartbeat/);
});

async function namedHarness() {
  const h = await tempStore('cf-named-fast-');
  const credentials = path.join(h.root, 'tunnel.json'); await writeFile(credentials, '{}');
  const calls = { list: 0, route: 0, create: 0, info: 0 };
  const cloudflare = {
    async version() { return { ok: true, value: { version: '2026.8.0' } }; },
    async listTunnels() { calls.list++; return { ok: true, value: [] }; },
    async createTunnel() { calls.create++; return { ok: true, value: { uuid: '11111111-1111-4111-8111-111111111111', credentialsFile: credentials } }; },
    async validateIngress() { return { ok: true, value: { valid: true } }; },
    async routeDns(_tunnel, hostname) { calls.route++; return { ok: true, value: { hostname } }; },
    async info() { calls.info++; return { ok: true, value: { connectorState: 'healthy' } }; },
  };
  const supervisor = new ProcessSupervisor();
  const workflow = new NamedTunnelWorkflow({
    store: h.store, cloudflare, supervisor, projectsDir: path.join(h.root, 'projects'), executable: process.execPath, baseArgs: [fixture],
    env: { ...process.env, FAKE_CLOUDFLARED_SCENARIO: 'connector-running' }, metricsAddress: metrics,
    originCheck: async () => ({ reachable: false, error: { code: 'ORIGIN_TLS_INVALID', reason: 'self-signed', fix: 'x' } }), publicCheck: async () => ({ reachable: true, status: 200 }),
  });
  return { ...h, calls, supervisor, workflow };
}

test('a saved custom domain starts without Cloudflare calls, and a changed hostname runs the full setup', async t => {
  const h = await namedHarness();
  t.after(async () => { await h.supervisor.stopAll(); await h.done(); });
  const input = { projectPath: path.join(h.root, 'app'), profile: 'custom', localUrl: 'https://myapp.test', tunnelName: 'app', hostname: 'app.example.com', origin: { noTLSVerify: true, allowPrivateNetwork: true, originServerName: 'myapp.test' } };
  const first = await h.workflow.run(input);
  assert.equal(first.state, 'succeeded', JSON.stringify(first));
  assert.match(await readFile(first.configPath, 'utf8'), /originServerName: "myapp.test"\n {6}noTLSVerify: true/);
  const tunnel = h.store.getTunnelForProject(first.projectId);
  assert.equal(tunnel.routedHostname, 'app.example.com');
  // Health came from the connector's metrics server, not from `cloudflared tunnel info`.
  assert.equal(h.calls.info, 0);
  assert.equal(h.store.getWorkflow(first.runId).steps.find(step => step.name === 'cloudflare-health').state, 'succeeded');

  await h.workflow.stop(first.projectId);
  const before = { ...h.calls };
  const fast = await h.workflow.start(first.projectId);
  assert.equal(fast.state, 'succeeded', JSON.stringify(fast));
  assert.deepEqual(h.calls, before);
  assert.deepEqual(h.store.getWorkflow(fast.runId).steps.map(step => step.name), ['origin', 'configuration', 'connector', 'cloudflare-health']);

  await h.workflow.stop(first.projectId);
  h.store.saveTunnel({ ...h.store.getTunnelForProject(first.projectId), hostname: 'new.example.com' });
  const moved = await h.workflow.start(first.projectId);
  assert.equal(moved.state, 'succeeded');
  assert.equal(h.calls.route, before.route + 1);
  assert.equal(h.store.getTunnelForProject(first.projectId).routedHostname, 'new.example.com');
});

test('reports a connector that exits right after starting instead of calling it running', async t => {
  const h = await namedHarness();
  t.after(async () => { await h.supervisor.stopAll(); await h.done(); });
  const crashing = new NamedTunnelWorkflow({
    store: h.store, cloudflare: { ...(await import('../dist/index.js')), version: async () => ({ ok: true, value: { version: '1' } }), listTunnels: async () => ({ ok: true, value: [] }), createTunnel: async () => ({ ok: true, value: { uuid: '22222222-2222-4222-8222-222222222222', credentialsFile: path.join(h.root, 'tunnel.json') } }), validateIngress: async () => ({ ok: true, value: {} }), routeDns: async (_t, hostname) => ({ ok: true, value: { hostname } }), info: async () => ({ ok: true, value: {} }) },
    supervisor: h.supervisor, projectsDir: path.join(h.root, 'projects'), executable: process.execPath, baseArgs: [fixture],
    env: { ...process.env, FAKE_CLOUDFLARED_SCENARIO: 'connector-crash' }, metricsAddress: metrics,
    originCheck: async () => ({ reachable: true, status: 200 }), publicCheck: async () => ({ reachable: true, status: 200 }),
  });
  const result = await crashing.run({ projectPath: path.join(h.root, 'crash'), profile: 'custom', localUrl: 'http://127.0.0.1:8000', tunnelName: 'crash', hostname: 'crash.example.com' });
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'CONNECTOR_EXITED');
});

test('keeps a bounded event history per project', async () => {
  const h = await tempStore('cf-events-');
  const project = h.store.saveProject({ displayName: 'Shop', path: h.root, profile: 'custom' });
  for (let index = 0; index < 5; index++) h.store.addEvent({ projectId: project.id, severity: 'info', type: 'project-started', title: `Started ${index}`, message: 'ok' }, 3);
  h.store.addEvent({ projectId: 'gone', severity: 'info', type: 'service', title: 'Orphan', message: 'kept without a project' });
  const events = h.store.listEvents({ projectId: project.id });
  assert.deepEqual(events.map(event => event.title), ['Started 4', 'Started 3', 'Started 2']);
  assert.equal(h.store.listEvents().some(event => event.title === 'Orphan' && event.projectId === undefined), true);
  const persisted = [];
  new ActivityFeed(10, event => persisted.push(event.title)).push({ type: 'service', title: 'Hello', message: 'x', notify: false });
  assert.deepEqual(persisted, ['Hello']);
  await h.done();
});

test('restarts a connector that stays disconnected, once per cooldown, and only reports it when restarts are off', async () => {
  let now = 0; const restarts = []; const feed = new ActivityFeed(); let autoRestart = true;
  const monitor = new ConnectorHealthMonitor({
    running: () => [{ projectId: 'p1', metricsAddress: '127.0.0.1:1' }, { projectId: 'p2' }],
    ready: async () => ({ state: 'connecting' }), restart: async id => { restarts.push(id); return { state: 'succeeded' }; },
    projectName: () => 'Shop', settings: () => ({ autoRestartOnCrash: autoRestart, notifyOnDisconnect: true }), feed, log: () => undefined, now: () => now,
  }, { unhealthyChecks: 3, cooldownMs: 1000 });
  await monitor.check(); await monitor.check(); assert.deepEqual(restarts, []);
  await monitor.check(); assert.deepEqual(restarts, ['p1']);
  for (let index = 0; index < 3; index++) await monitor.check();
  assert.deepEqual(restarts, ['p1']);
  now = 2000; autoRestart = false;
  for (let index = 0; index < 3; index++) await monitor.check();
  assert.deepEqual(restarts, ['p1']);
  assert.match(feed.list().events.at(-1).message, /Automatic restart is off/);
});

test('reads connector health from the metrics server', async t => {
  const server = httpServer((req, res) => { res.statusCode = req.url === '/ready' ? 200 : 404; res.end(JSON.stringify({ readyConnections: 2 })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = `127.0.0.1:${server.address().port}`;
  assert.deepEqual(await readReady(address), { state: 'connected', connections: 2 });
  assert.deepEqual(await readReady('127.0.0.1:1'), { state: 'unreachable', connections: 0 });
  const h = await tempStore('cf-health-');
  t.after(() => h.done());
  const project = h.store.saveProject({ displayName: 'Shop', path: h.root, profile: 'custom' });
  h.store.saveTunnel({ projectId: project.id, kind: 'quick', localUrl: 'http://127.0.0.1:8000' });
  h.store.saveSession({ projectId: project.id, processKey: 'quick:x', state: 'running', ephemeralUrl: 'https://a-b.trycloudflare.com' });
  const service = new TunnelKitService({ store: h.store, supervisor: { status: () => ({ state: 'running', logs: 'ok', metricsAddress: address }) }, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {} });
  const detail = await service.getProject(project.id);
  assert.equal(detail.health.cloudflareConnector, 'connected (2 connections)');
  const [row] = await service.listProjects();
  assert.equal(row.edge, 'connected');
  const qr = await service.publicUrlQr(project.id);
  assert.match(qr.svg, /^<svg/);
  assert.equal(qr.url, 'https://a-b.trycloudflare.com');
  assert.ok(qr.text.split('\n').length > 10);
});

test('finds projects by id, id prefix, name, or folder', async t => {
  const h = await tempStore('cf-resolve-');
  t.after(() => h.done());
  await mkdir(path.join(h.root, 'shop')); await mkdir(path.join(h.root, 'blog'));
  const shop = h.store.saveProject({ displayName: 'Shop', path: path.join(h.root, 'shop'), profile: 'custom' });
  const blog = h.store.saveProject({ displayName: 'Blog', path: path.join(h.root, 'blog'), profile: 'custom' });
  const service = new TunnelKitService({ store: h.store, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {} });
  assert.equal(service.resolveProjectId(shop.id), shop.id);
  assert.equal(service.resolveProjectId(blog.id.slice(0, 8)), blog.id);
  assert.equal(service.resolveProjectId('shop'), shop.id);
  assert.equal(service.resolveProjectId(path.join(h.root, 'blog')), blog.id);
  assert.throws(() => service.resolveProjectId('missing'), /No project matches/);
});

test('plans warn about public exposure, Quick Tunnel limits, deep hostnames, and refuse email protection on old cloudflared', async () => {
  const make = version => new TunnelKitService({ store: { getSettings: () => ({}) }, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: { version: async () => ({ ok: true, value: { version } }) } });
  const quick = await make('2026.6.0').prepareQuick({ projectPath: '/work/app', localUrl: 'http://127.0.0.1:3000' });
  assert.match(quick.warnings.join(' '), /Anyone who has the URL/);
  assert.match(quick.warnings.join(' '), /200 requests in flight/);
  await assert.rejects(make('2026.6.0').prepareQuick({ projectPath: '/work/app', localUrl: 'http://127.0.0.1:3000', allowedEmails: 'a@example.com' }), /cloudflared 2026\.9\.2 or newer/);
  const protectedPlan = await make('2026.9.2').prepareQuick({ projectPath: '/work/app', localUrl: 'http://127.0.0.1:3000', allowedEmails: 'a@example.com' });
  assert.deepEqual(protectedPlan.input.allowedEmails, ['a@example.com']);
  assert.doesNotMatch(protectedPlan.warnings.join(' '), /Anyone who has the URL/);
  const deep = await make('2026.9.2').prepareNamed({ projectPath: '/work/app', localUrl: 'http://127.0.0.1:3000', tunnelName: 'api', hostname: 'api.dev.example.com' });
  assert.match(deep.warnings.join(' '), /Universal SSL/);
  await assert.rejects(make('2026.9.2').prepareQuick({ projectPath: '/work/app', localUrl: 'http://myapp.test' }), /loopback/);
  const lan = await make('2026.9.2').prepareQuick({ projectPath: '/work/app', localUrl: 'http://myapp.test', origin: { allowPrivateNetwork: true, httpHostHeader: 'myapp.test' } });
  assert.match(lan.effects.join(' '), /Host: myapp.test/);
});

function runCli(args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['dist/cli/main.js', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', value => output += value); child.stderr.on('data', value => output += value);
    child.on('close', code => resolve({ code, output }));
  });
}

test('the CLI lists projects, prints a URL for scripts, and resolves projects by name', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-cli-quick-wins-'));
  const projects = [{ id: 'aaaaaaaa-1111', displayName: 'Shop', kind: 'quick', status: 'Running', edge: 'connected', publicUrl: 'https://shop.trycloudflare.com', localUrl: 'http://127.0.0.1:8000', path: '/work/shop' }];
  const service = {
    listProjects: async () => projects,
    resolveProjectId: ref => { if (ref === 'Shop' || ref === 'aaaaaaaa-1111') return 'aaaaaaaa-1111'; throw new Error(`No project matches "${ref}".`); },
    publicUrlQr: async () => ({ url: projects[0].publicUrl, svg: '<svg/>', text: '█▀█' }),
  };
  const server = createServer({ service, sessionToken: 'cli-token', version: 'test', daemon: { pid: process.pid, startedAt: 'now', shutdown: async () => ({}), installUpdate: async () => ({}) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  writeDaemonInfo(dataDir, { pid: process.pid, port: server.address().port, token: 'cli-token', version: 'test', startedAt: 'now', url: `http://127.0.0.1:${server.address().port}` });
  t.after(async () => { server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const env = { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: dataDir };
  const listed = await runCli(['list', '--json'], env);
  assert.equal(listed.code, 0, listed.output);
  assert.equal(JSON.parse(listed.output)[0].publicUrl, 'https://shop.trycloudflare.com');
  const table = await runCli(['list'], env);
  assert.match(table.output, /aaaaaaaa\s+Shop\s+quick\s+Running/);
  const url = await runCli(['url', 'Shop'], env);
  assert.equal(url.output.trim(), 'https://shop.trycloudflare.com');
  const qr = await runCli(['url', '--project', 'Shop', '--qr'], env);
  assert.match(qr.output, /█▀█\n\nhttps:\/\/shop\.trycloudflare\.com/);
  const missing = await runCli(['url', 'nothing'], env);
  assert.equal(missing.code, 1);
  assert.match(missing.output, /No project matches/);
});

test('the dashboard exposes origin options, plan warnings, QR codes and diagnostics', async () => {
  const { dashboardPage } = await import('../dist/ui/page.js');
  const html = dashboardPage('test', {});
  for (const marker of ['name="o_httpHostHeader"', 'name="o_noTLSVerify"', 'name="allowedEmails"', 'id="plan-warnings"', "data-action=\"diag\"", '/qr', 'cleanup-connections']) assert.ok(html.includes(marker), marker);
  assert.equal(existsSync(fileURLToPath(new URL('../node_modules/qrcode-generator/package.json', import.meta.url))), true);
});
