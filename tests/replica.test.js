import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { StateStore, TunnelKitService, openStateDatabase, parseConnectors, replicaFiles } from '../dist/index.js';

const UUID = '6ec2b1f0-1111-4222-8333-444455556666';

test('replica files run the same tunnel with the same ingress on another machine', () => {
  const files = replicaFiles({ name: 'Asoka App', uuid: UUID, hostname: 'app.example.com', origin: 'http://127.0.0.1:8091', originOptions: { httpHostHeader: 'app.test' }, cloudflaredVersion: '2026.12.0' });
  assert.deepEqual(Object.keys(files), ['config.yml', 'compose.yaml', 'cloudflared-asoka-app.service', 'README.txt']);
  const config = files['config.yml'];
  assert.match(config, new RegExp(`tunnel: "${UUID}"`));
  assert.match(config, /credentials-file: "\/etc\/cloudflared\/asoka-app\/credentials\.json"/);
  assert.match(config, /- hostname: "app\.example\.com"\n {4}service: "http:\/\/127\.0\.0\.1:8091"/);
  assert.match(config, /httpHostHeader: "app\.test"/, 'origin options carry over');
  assert.match(config, /- service: http_status:404\nno-autoupdate: true\n$/);
  assert.match(files['compose.yaml'], /image: cloudflare\/cloudflared:2026\.12\.0/, 'same cloudflared as this computer');
  assert.match(files['compose.yaml'], /\.\/credentials\.json:\/etc\/cloudflared\/asoka-app\/credentials\.json:ro/);
  assert.match(files['cloudflared-asoka-app.service'], /ExecStart=\/usr\/bin\/env cloudflared tunnel --config \/etc\/cloudflared\/asoka-app\/config\.yml run/);
  assert.match(replicaFiles({ name: 'x', uuid: UUID, hostname: 'a.b', origin: 'http://h:1', cloudflaredVersion: 'DEV' })['compose.yaml'], /cloudflared:latest/);
});

test('connectors come from cloudflared tunnel info', () => {
  const connectors = parseConnectors(JSON.stringify({ id: UUID, conns: [
    { id: 'c1', version: '2026.12.0', arch: 'darwin_amd64', run_at: '2026-12-14T07:34:30Z', conns: [{ colo_name: 'sin13', origin_ip: '1.2.3.4' }, { colo_name: 'sin08', origin_ip: '1.2.3.4' }, { colo_name: 'sin13', origin_ip: '1.2.3.4' }] },
    { id: 'c2', arch: 'linux_arm64', conns: [] },
  ] }));
  assert.deepEqual(connectors, [
    { id: 'c1', version: '2026.12.0', arch: 'darwin_amd64', runAt: '2026-12-14T07:34:30Z', originIp: '1.2.3.4', connections: 3, colos: ['sin13', 'sin08'] },
    { id: 'c2', version: undefined, arch: 'linux_arm64', runAt: undefined, originIp: undefined, connections: 0, colos: [] },
  ]);
  assert.deepEqual(parseConnectors('{}'), []);
});

async function harness(overrides = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-replica-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const credentialsPath = path.join(root, `${UUID}.json`); await writeFile(credentialsPath, '{"TunnelSecret":"s"}', { mode: 0o600 });
  const project = store.saveProject({ displayName: 'Shop', path: path.join(root, 'p'), profile: 'custom' });
  store.saveTunnel({ projectId: project.id, kind: 'named', name: 'shop', uuid: UUID, hostname: 'shop.example.com', localUrl: 'http://127.0.0.1:3000', accountId: undefined, credentialsPath });
  const adapter = { version: async () => ({ ok: true, value: { version: '2026.12.0' } }), connectors: async () => ({ ok: true, value: [{ id: 'here-id', connections: 4, colos: [] }, { id: 'other-id', connections: 4, colos: [] }] }), ...overrides };
  const supervisor = { status: () => ({ state: 'stopped' }) };
  const service = new TunnelKitService({ store, supervisor, quickWorkflow: {}, namedWorkflow: { adapterFor: () => adapter }, cloudflare: {} });
  return { root, store, project, service, dispose: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('writeReplica writes the files with private credentials and refuses a used folder', async () => {
  const h = await harness();
  const out = path.join(h.root, 'replica');
  const result = await h.service.writeReplica(h.project.id, out);
  assert.deepEqual((await readdir(out)).sort(), ['README.txt', 'cloudflared-shop.service', 'compose.yaml', 'config.yml', 'credentials.json']);
  assert.equal((await stat(path.join(out, 'credentials.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(out)).mode & 0o777, 0o700);
  assert.equal(await readFile(path.join(out, 'credentials.json'), 'utf8'), '{"TunnelSecret":"s"}');
  assert.match(result.warnings[0], /never through chat or a git repository/);
  assert.match(result.warnings[1], /the app must run there too/);
  await assert.rejects(h.service.writeReplica(h.project.id, out), /is not empty/);
  const moved = await h.service.writeReplica(h.project.id, out, { origin: 'http://192.168.1.15:3000', force: true });
  assert.equal(moved.warnings.length, 1, 'no loopback warning for a LAN origin');
  assert.match(await readFile(path.join(out, 'config.yml'), 'utf8'), /service: "http:\/\/192\.168\.1\.15:3000"/);
  await assert.rejects(h.service.writeReplica(h.project.id, path.join(h.root, 'x'), { origin: 'ftp://h' }), /must start with/);
  await h.dispose();
});

test('connectors are listed; none is marked here when this computer does not run it', async () => {
  const h = await harness();
  const { connectors } = await h.service.connectors(h.project.id);
  assert.deepEqual(connectors.map(connector => [connector.id, connector.here]), [['here-id', false], ['other-id', false]]);
  await h.dispose();
});
