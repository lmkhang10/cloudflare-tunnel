import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { AccountService, CloudflareEdgeClient, EdgeManager, StateStore, openStateDatabase, hostnameRouteWarnings, isRouteHostname, normalizeRouteHostname } from '../dist/index.js';

const TOKEN = 'W'.repeat(40); const ACCOUNT_TAG = 'c'.repeat(32); const TUNNEL = '55555550-5555-4555-8555-555555555555';
const DEFAULT_PROFILE = { fallback: ['home', 'local', 'lan', 'internal'].map(suffix => ({ suffix })), exclude: ['10.0.0.0/8', '100.64.0.0/10', '192.168.0.0/16'].map(address => ({ address })), include: null };

function fakeCloudflare(profile = DEFAULT_PROFILE) {
  const state = { routes: [{ id: 'other-route', hostname: 'chatai.localhost', tunnel_id: 'other-tunnel', comment: 'theirs' }], calls: [] };
  let next = 1;
  const ok = result => new Response(JSON.stringify({ success: true, result }), { status: 200 });
  state.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url); const method = init.method ?? 'GET'; const api = pathname.replace('/client/v4', '');
    state.calls.push(`${method} ${api}`);
    const base = `/accounts/${ACCOUNT_TAG}`;
    if (api === `${base}/zerotrust/routes/hostname` && method === 'GET') return ok(state.routes.filter(route => !searchParams.get('tunnel_id') || route.tunnel_id === searchParams.get('tunnel_id')));
    if (api === `${base}/zerotrust/routes/hostname` && method === 'POST') { const body = JSON.parse(init.body); const route = { id: `route-${next++}`, ...body, tunnel_name: 'app0' }; state.routes.push(route); return ok(route); }
    const one = api.match(new RegExp(`^${base}/zerotrust/routes/hostname/(.+)$`));
    if (one && method === 'DELETE') { state.routes = state.routes.filter(route => route.id !== one[1]); return ok({ id: one[1] }); }
    if (api === `${base}/devices/policy/fallback_domains`) return ok(profile.fallback);
    if (api === `${base}/devices/policy/exclude`) return ok(profile.exclude);
    if (api === `${base}/devices/policy/include`) return ok(profile.include);
    if (api === `${base}/zerotrust/subnets/initial_resolved_ip/v4`) return profile.initial ? ok(profile.initial) : new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 });
    return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${api}` }] }), { status: 404 });
  };
  return state;
}

async function harness(cloudflare, resolves = async () => true) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-hostroute-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const accounts = new AccountService({ store, accountsDir: path.join(root, 'accounts'), cloudflaredHome: path.join(root, 'home'), adapterFor: () => ({}) });
  const certPath = path.join(root, 'cert.pem'); await writeFile(certPath, 'cert');
  const account = store.saveAccount({ label: 'work', accountTag: ACCOUNT_TAG, certPath, source: 'import' });
  accounts.setAccessToken(account.id, TOKEN);
  const project = store.saveProject({ displayName: 'NAS', path: path.join(root, 'p'), profile: 'custom' });
  store.saveTunnel({ projectId: project.id, kind: 'named', name: 'app0', uuid: TUNNEL, hostname: 'app.example.com', localUrl: 'http://127.0.0.1:3000', accountId: account.id });
  const edge = new EdgeManager({ store, accounts, resolves, clientFor: (t, tag) => new CloudflareEdgeClient({ token: t, accountTag: tag, fetch: cloudflare.fetch }) });
  return { store, project, edge, dispose: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('route targets tell hostnames from ranges and route ids', () => {
  assert.equal(isRouteHostname('nas.office.internal'), true);
  assert.equal(isRouteHostname('192.168.1.0/24'), false);
  assert.equal(isRouteHostname('10.0.0.5'), false);
  assert.equal(isRouteHostname('fd00::/8'), false);
  assert.equal(isRouteHostname('5d3a1f2e-1111-4222-8333-444455556666'), false, 'a route id is not a hostname');
  assert.equal(normalizeRouteHostname(' NAS.Office.Example. '), 'nas.office.example');
  assert.throws(() => normalizeRouteHostname('*.office.example'), /wildcards/);
  assert.throws(() => normalizeRouteHostname('nas'), /not a hostname/);
});

test('warnings name the WARP settings that keep a hostname route from working', () => {
  const warnings = hostnameRouteWarnings('nas.home', { fallbackDomains: ['home'], exclude: ['100.64.0.0/10'] });
  assert.equal(warnings.length, 1, 'the default range goes through WARP whatever Split Tunnels says');
  assert.match(warnings[0], /"\.home" is in Local Domain Fallback/);
  assert.deepEqual(hostnameRouteWarnings('nas.office.example', { fallbackDomains: [], include: ['10.0.0.0/8'], initialIps: { v4: '172.64.128.0/20', custom: false } }), []);
  // A custom range has to be routed through WARP by Split Tunnels.
  const custom = { v4: '100.80.0.0/16', custom: true };
  assert.match(hostnameRouteWarnings('nas.office.example', { fallbackDomains: [], exclude: ['100.64.0.0/10'], initialIps: custom })[0], /leaves 100\.64\.0\.0\/10 out of WARP, which covers 100\.80\.0\.0\/16, the account's custom range/);
  assert.match(hostnameRouteWarnings('nas.office.example', { fallbackDomains: [], include: ['10.0.0.0/8'], initialIps: custom })[0], /Include mode without 100\.80\.0\.0\/16/);
  assert.deepEqual(hostnameRouteWarnings('nas.office.example', { fallbackDomains: [], include: ['100.64.0.0/10'], initialIps: custom }), []);
});

test('adds, lists and removes hostname routes of the project tunnel only', async () => {
  const cloudflare = fakeCloudflare();
  const h = await harness(cloudflare, async hostname => hostname !== 'nas.home');
  const added = await h.edge.addHostnameRoute(h.project.id, 'NAS.home');
  assert.deepEqual([added.route.hostname, added.route.tunnelId, added.route.comment], ['nas.home', TUNNEL, 'cftunnel: NAS']);
  assert.match(added.warnings[0], /Local Domain Fallback/);
  assert.match(added.warnings[1], /does not resolve on this computer/, 'no Split Tunnels warning: the subnet cannot be read, so the default range is assumed');
  await assert.rejects(h.edge.addHostnameRoute(h.project.id, 'nas.home'), /already goes through this tunnel/);
  await h.edge.addHostnameRoute(h.project.id, 'wiki.office.example');
  assert.deepEqual((await h.edge.hostnameRoutes(h.project.id)).map(route => route.hostname), ['nas.home', 'wiki.office.example'], 'another tunnel\'s routes are left out');
  const removed = await h.edge.removeHostnameRoute(h.project.id, 'NAS.home.');
  assert.equal(removed.hostname, 'nas.home');
  await assert.rejects(h.edge.removeHostnameRoute(h.project.id, 'chatai.localhost'), /has no hostname route/, 'never removes another tunnel\'s route');
  // Deleting the project deletes its remaining routes and nothing else.
  assert.equal(await h.edge.removeForProject(h.project.id), undefined);
  assert.deepEqual(cloudflare.routes.map(route => route.hostname), ['chatai.localhost']);
  await h.dispose();
});

test('a profile that cannot be read becomes a warning, not a failure', async () => {
  const cloudflare = fakeCloudflare();
  const inner = cloudflare.fetch;
  cloudflare.fetch = async (url, init) => url.includes('/devices/') ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 }) : inner(url, init);
  const h = await harness(cloudflare);
  const added = await h.edge.addHostnameRoute(h.project.id, 'wiki.office.example');
  assert.match(added.warnings[0], /Could not read the WARP device profile/);
  assert.equal(added.warnings.length, 2);
  await h.dispose();
});

test('a custom initial resolved range read from the account is checked against Split Tunnels', async () => {
  const cloudflare = fakeCloudflare({ ...DEFAULT_PROFILE, fallback: [], initial: { network: '100.80.0.0/16', is_default_network: false } });
  const h = await harness(cloudflare);
  const added = await h.edge.addHostnameRoute(h.project.id, 'wiki.office.example');
  assert.match(added.warnings[0], /covers 100\.80\.0\.0\/16, the account's custom range/);
  await h.dispose();
});

test('route changes on an old cloudflared point to the update', async () => {
  const { routesNeedNewerCloudflared } = await import('../dist/app/service.js');
  assert.equal(routesNeedNewerCloudflared('2026.9.2'), true);
  assert.equal(routesNeedNewerCloudflared('2025.12.0'), true);
  assert.equal(routesNeedNewerCloudflared('2026.10.0'), false);
  assert.equal(routesNeedNewerCloudflared('2027.1.0'), false);
  assert.equal(routesNeedNewerCloudflared('DEV'), false);
});
