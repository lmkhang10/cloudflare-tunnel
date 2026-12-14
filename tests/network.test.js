import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CloudflaredAdapter, StateStore, TunnelKitService, normalizeRouteCidr, openStateDatabase, parseRoutes, warpExcludeOverlaps } from '../dist/index.js';

test('normalizes private CIDRs and refuses unsafe ones', () => {
  assert.equal(normalizeRouteCidr('192.168.1.7/24'), '192.168.1.0/24');
  assert.equal(normalizeRouteCidr(' 10.0.0.5/32 '), '10.0.0.5/32');
  assert.equal(normalizeRouteCidr('100.64.3.0/24'), '100.64.3.0/24');
  assert.equal(normalizeRouteCidr('fd12:3456::1/64'), 'fd12:3456::/64');
  assert.throws(() => normalizeRouteCidr('192.168.1.0'), /CIDR form/);
  assert.throws(() => normalizeRouteCidr('192.168.1.0/33'), /CIDR form/);
  assert.throws(() => normalizeRouteCidr('300.1.1.1/24'), /CIDR form/);
  assert.throws(() => normalizeRouteCidr('127.0.0.0/8'), /loopback/);
  assert.throws(() => normalizeRouteCidr('169.254.1.0/24'), /link-local/);
  assert.throws(() => normalizeRouteCidr('0.0.0.0/0'), /loopback|too wide/);
  assert.throws(() => normalizeRouteCidr('10.0.0.0/7'), /too wide|private/);
  assert.throws(() => normalizeRouteCidr('8.8.8.0/24'), /not a private range/);
  assert.equal(normalizeRouteCidr('8.8.8.0/24', { allowPublic: true }), '8.8.8.0/24');
});

test('names the default WARP excludes a route falls into', () => {
  assert.deepEqual(warpExcludeOverlaps('192.168.1.0/24'), ['192.168.0.0/16']);
  assert.deepEqual(warpExcludeOverlaps('fd00:1::/64'), ['fd00::/8']);
  assert.deepEqual(warpExcludeOverlaps('8.8.8.0/24'), []);
});

test('reads route listings from cloudflared json', () => {
  const routes = parseRoutes(JSON.stringify([{ id: 'r1', network: '10.1.0.0/16', tunnel_id: 't1', virtual_network_id: 'v1', comment: 'x' }, { id: '', network: 'bad' }]));
  assert.deepEqual(routes, [{ id: 'r1', network: '10.1.0.0/16', tunnelId: 't1', vnetId: 'v1', comment: 'x', createdAt: undefined }]);
  assert.deepEqual(parseRoutes(''), []);
});

test('adapter builds route commands with the account certificate', async () => {
  const calls = [];
  const adapter = new CloudflaredAdapter({ originCert: '/c/cert.pem' });
  adapter.command = async args => { calls.push(args); return { exitCode: 0, stdout: '[]', stderr: '' }; };
  await adapter.addRoute('10.0.0.0/24', 'uuid', { vnet: 'home', comment: 'cftunnel: box' });
  await adapter.listRoutes('uuid');
  await adapter.deleteRoute('route-1');
  assert.deepEqual(calls, [
    ['tunnel', '--origincert', '/c/cert.pem', 'route', 'ip', 'add', '--vnet', 'home', '10.0.0.0/24', 'uuid', 'cftunnel: box'],
    ['tunnel', '--origincert', '/c/cert.pem', 'route', 'ip', 'show', '--filter-tunnel-id', 'uuid', '--output', 'json'],
    ['tunnel', '--origincert', '/c/cert.pem', 'route', 'ip', 'delete', 'route-1'],
  ]);
});

async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-net-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'box', path: root, profile: 'custom' });
  const uuid = '55555555-5555-4555-8555-555555555555';
  store.saveTunnel({ projectId: project.id, kind: 'named', name: 'box', uuid, hostname: 'box.example.com', localUrl: 'http://127.0.0.1:8000' });
  const routes = []; let next = 1;
  const adapter = {
    addRoute: async (network, tunnel, options) => { routes.push({ id: `r${next++}`, network, tunnelId: tunnel, vnetId: options.vnet }); return { ok: true, value: { network } }; },
    listRoutes: async tunnel => ({ ok: true, value: routes.filter(route => route.tunnelId === tunnel) }),
    deleteRoute: async id => { const index = routes.findIndex(route => route.id === id); routes.splice(index, 1); return { ok: true, value: { deleted: true } }; },
  };
  const namedWorkflow = { adapterFor: () => adapter, removeResources: async () => ({ state: 'succeeded', tunnelDeleted: true }) };
  const service = new TunnelKitService({ store, supervisor: { status: () => ({ state: 'stopped', logs: '' }) }, quickWorkflow: {}, namedWorkflow, cloudflare: {} });
  return { service, store, project, routes, uuid, close: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('adds, lists and removes routes for a custom-domain project', async () => {
  const h = await harness();
  const added = await h.service.addNetworkRoute(h.project.id, '192.168.1.20/24', { vnet: 'home' });
  assert.equal(added.network, '192.168.1.0/24');
  assert.ok(added.warnings.some(text => /Split Tunnels/.test(text)));
  assert.ok(added.warnings.some(text => /not running/.test(text)));
  assert.deepEqual((await h.service.listNetworkRoutes(h.project.id)).routes.map(route => route.network), ['192.168.1.0/24']);
  await assert.rejects(h.service.addNetworkRoute(h.project.id, '192.168.1.0/24', { vnet: 'bad;name' }), /--vnet/);
  await assert.rejects(h.service.removeNetworkRoute(h.project.id, '10.9.0.0/16'), /no route/);
  assert.equal((await h.service.removeNetworkRoute(h.project.id, '192.168.1.5/24')).removed.network, '192.168.1.0/24');
  assert.equal(h.routes.length, 0);
  await h.close();
});

test('deleting a project removes its routes first', async () => {
  const h = await harness();
  await h.service.addNetworkRoute(h.project.id, '10.20.0.0/16');
  await h.service.deleteProject(h.project.id);
  assert.equal(h.routes.length, 0);
  await h.close();
});

test('refuses routes on Quick Tunnel projects', async () => {
  const h = await harness();
  h.store.saveTunnel({ projectId: h.project.id, kind: 'quick', localUrl: 'http://127.0.0.1:8000' });
  await assert.rejects(h.service.addNetworkRoute(h.project.id, '10.0.0.0/24'), /custom-domain project/);
  await h.close();
});
