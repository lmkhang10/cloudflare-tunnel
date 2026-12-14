import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CloudflareDnsClient, StateStore, deepChecks, openStateDatabase } from '../dist/index.js';

const UUID = '66666666-6666-4666-8666-666666666666';

async function setup({ access, alerts } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-doctor-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const account = store.saveAccount({ label: 'Work', accountTag: 'a'.repeat(32), certPath: path.join(root, 'cert.pem'), source: 'login', status: 'ok' });
  if (alerts) store.setAccountAlerts(account.id, { channel: 'telegram', destinationId: 'd1', policyId: 'p1', chatId: '1', createdAt: '2026-01-01' });
  const project = store.saveProject({ displayName: 'shop', path: root, profile: 'custom' });
  store.saveTunnel({ projectId: project.id, kind: 'named', name: 'shop', uuid: UUID, hostname: 'shop.example.com', localUrl: 'http://127.0.0.1:8000', accountId: account.id, ...(access ? { access } : {}) });
  return { root, db, store, account, project, close: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

function ports(h, overrides = {}) {
  return {
    store: h.store,
    listTunnels: async () => ({ ok: true, value: [{ uuid: UUID, connections: 2 }] }),
    listRoutes: async () => ({ ok: true, value: [] }),
    dnsRecord: async () => ({ state: 'ok', content: `CNAME ${UUID}.cfargotunnel.com` }),
    originCheck: async () => ({ reachable: true, status: 200 }),
    isRunning: () => true,
    tokenSource: () => 'file',
    accessToken: () => 'token-value',
    access: { checkToken: async () => undefined, remoteCheck: async () => ({ appFound: true, sameApp: true, managed: true, oneTimePin: true }), listClients: async () => ({ clients: [] }) },
    alerts: { checkToken: async () => undefined, status: async () => ({ remote: { policyFound: true, lastSuccess: '2026-12-01T00:00:00Z' } }) },
    now: () => new Date('2026-12-14T00:00:00Z'),
    ...overrides,
  };
}
const find = (checks, name) => checks.find(check => check.name === name);

test('a healthy setup passes every deep check', async () => {
  const h = await setup({ alerts: true, access: { appId: 'app1', hostname: 'shop.example.com', emails: ['a@example.com'], clients: [] } });
  const checks = await deepChecks(ports(h));
  assert.deepEqual(checks.map(check => [check.scope, check.name, check.state]), [
    ['Work', 'Certificate', 'passed'], ['Work', 'API token', 'passed'], ['Work', 'Telegram alerts', 'passed'],
    ['shop', 'Tunnel', 'passed'], ['shop', 'DNS', 'passed'], ['shop', 'Local service', 'passed'], ['shop', 'Access', 'passed'],
  ]);
  await h.close();
});

test('reports Cloudflare-side drift with a fix', async () => {
  const h = await setup({ alerts: true, access: { appId: 'app1', hostname: 'shop.example.com', emails: ['a@example.com'], clients: ['tok1', 'gone'] } });
  const checks = await deepChecks(ports(h, {
    listTunnels: async () => ({ ok: true, value: [] }),
    dnsRecord: async () => ({ state: 'other', content: 'A 1.2.3.4' }),
    originCheck: async () => ({ reachable: false, error: { code: 'ORIGIN_CONNECTION_REFUSED', reason: 'refused', fix: 'Start it.' } }),
    access: { checkToken: async () => undefined, remoteCheck: async () => ({ appFound: false, sameApp: false, managed: false }), listClients: async () => ({ clients: [{ id: 'tok1', name: 'ci', expiresAt: '2026-12-20T00:00:00Z', projects: [h.project.id] }] }) },
    alerts: { checkToken: async () => undefined, status: async () => ({ remote: { policyFound: false } }) },
  }));
  assert.equal(find(checks, 'Tunnel').state, 'failed'); assert.match(find(checks, 'Tunnel').fix, /cftunnel retry/);
  assert.equal(find(checks, 'DNS').state, 'failed'); assert.match(find(checks, 'DNS').fix, /--replace-dns/);
  assert.equal(find(checks, 'Local service').state, 'failed');
  assert.equal(find(checks, 'Access').state, 'failed'); assert.match(find(checks, 'Access').detail, /public/);
  assert.equal(find(checks, 'Telegram alerts').state, 'failed');
  assert.equal(find(checks, 'Service tokens').state, 'failed'); assert.match(find(checks, 'Service tokens').detail, /gone/);
  await h.close();
});

test('warns about stale connections, expiring tokens, OTP and Split Tunnels', async () => {
  const h = await setup({ access: { appId: 'app1', hostname: 'shop.example.com', emails: ['a@example.com'], clients: ['tok1'] } });
  const checks = await deepChecks(ports(h, {
    isRunning: () => false,
    listRoutes: async () => ({ ok: true, value: [{ id: 'r1', network: '192.168.1.0/24' }] }),
    access: { checkToken: async () => undefined, remoteCheck: async () => ({ appFound: true, sameApp: true, managed: true, oneTimePin: false }), listClients: async () => ({ clients: [{ id: 'tok1', name: 'ci', expiresAt: '2026-12-30T00:00:00Z', projects: ['x'] }] }) },
  }));
  assert.equal(find(checks, 'Tunnel').state, 'warning'); assert.match(find(checks, 'Tunnel').fix, /cleanup/);
  assert.equal(find(checks, 'Service tokens').state, 'warning');
  assert.equal(find(checks, 'Access').state, 'warning'); assert.match(find(checks, 'Access').detail, /One-time PIN/);
  assert.match(find(checks, 'Network routes').detail, /Split Tunnels/);
  await h.close();
});

test('a missing or weak API token fails only when a feature needs it', async () => {
  const plain = await setup();
  assert.equal(find(await deepChecks(ports(plain, { accessToken: () => undefined })), 'API token').state, 'skipped');
  await plain.close();
  const protectedSetup = await setup({ access: { appId: 'app1', hostname: 'shop.example.com', emails: ['a@example.com'], clients: [] } });
  const missing = find(await deepChecks(ports(protectedSetup, { accessToken: () => undefined })), 'API token');
  assert.equal(missing.state, 'failed'); assert.match(missing.fix, /account token set/);
  const weak = find(await deepChecks(ports(protectedSetup, { access: { ...ports(protectedSetup).access, checkToken: async () => 'needs Access: Apps and Policies Edit' } })), 'API token');
  assert.equal(weak.state, 'failed'); assert.match(weak.detail, /Apps and Policies/);
  await protectedSetup.close();
});

test('an unreadable account skips its project tunnel check instead of failing it', async () => {
  const h = await setup();
  const checks = await deepChecks(ports(h, { listTunnels: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', summary: 'Sign in again' } }) }));
  assert.equal(find(checks, 'Certificate').state, 'failed');
  assert.equal(find(checks, 'Tunnel').state, 'skipped');
  await h.close();
});

test('reads a DNS record and says whether it points at the tunnel', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-dns-'));
  const { writeFile } = await import('node:fs/promises');
  const token = Buffer.from(JSON.stringify({ zoneID: 'b'.repeat(32), accountID: 'c'.repeat(32), apiToken: 'secret' })).toString('base64');
  const cert = path.join(root, 'cert.pem'); await writeFile(cert, `-----BEGIN ARGO TUNNEL TOKEN-----\n${token}\n-----END ARGO TUNNEL TOKEN-----\n`);
  const reply = records => async url => ({ ok: true, json: async () => ({ success: true, result: String(url).includes('/dns_records') ? records : [] }) });
  const client = records => new CloudflareDnsClient({ certPath: cert, fetch: reply(records) });
  assert.equal((await client([{ name: 'shop.example.com', type: 'CNAME', content: `${UUID}.cfargotunnel.com`, proxied: true }]).checkTunnelRecord('shop.example.com', UUID)).state, 'ok');
  assert.equal((await client([{ name: 'shop.example.com', type: 'CNAME', content: `${UUID}.cfargotunnel.com`, proxied: false }]).checkTunnelRecord('shop.example.com', UUID)).state, 'unproxied');
  assert.equal((await client([{ name: 'shop.example.com', type: 'A', content: '1.2.3.4' }]).checkTunnelRecord('shop.example.com', UUID)).state, 'other');
  assert.equal((await client([]).checkTunnelRecord('shop.example.com', UUID)).state, 'missing');
  await rm(root, { recursive: true, force: true });
});

test('checks that can be repaired carry a one-click action, with a confirmation for risky ones', async () => {
  const h = await setup({ access: { appId: 'app1', hostname: 'shop.example.com', emails: ['a@example.com'], clients: [] } });
  let checks = await deepChecks(ports(h, {
    listTunnels: async () => ({ ok: true, value: [] }),
    dnsRecord: async () => ({ state: 'other', content: 'A 1.2.3.4' }),
    access: { checkToken: async () => undefined, remoteCheck: async () => ({ appFound: false, sameApp: false, managed: false }), listClients: async () => ({ clients: [] }) },
  }));
  assert.deepEqual(find(checks, 'Tunnel').action.kind, 'retry'); assert.match(find(checks, 'Tunnel').action.confirm, /Create tunnel shop again/);
  assert.equal(find(checks, 'DNS').action.kind, 'replace-dns'); assert.match(find(checks, 'DNS').action.confirm, /A 1\.2\.3\.4/);
  assert.deepEqual(find(checks, 'Access').action, { kind: 'access', projectId: h.project.id, label: 'Protect it again' });

  checks = await deepChecks(ports(h, { isRunning: () => false, listTunnels: async () => ({ ok: true, value: [{ uuid: UUID, connections: 3 }] }) }));
  assert.equal(find(checks, 'Tunnel').action.kind, 'cleanup'); assert.match(find(checks, 'Tunnel').action.confirm, /3 connections/);
  checks = await deepChecks(ports(h, { listTunnels: async () => ({ ok: true, value: [{ uuid: UUID, connections: 0 }] }) }));
  assert.equal(find(checks, 'Tunnel').action.kind, 'restart'); assert.equal(find(checks, 'Tunnel').action.confirm, undefined);

  checks = await deepChecks(ports(h));
  assert.ok(checks.every(check => !check.action), 'nothing to repair on a healthy setup');
  await h.close();
});
