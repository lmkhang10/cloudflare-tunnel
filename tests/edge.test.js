import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AccountService, CloudflareEdgeClient, EdgeManager, StateStore, TunnelKitService, coversHost, createServer, deepChecks, normalizeOfflineText,
  offlinePageHtml, offlineScriptName, offlineWorkerSource, openStateDatabase, summarizeTraffic,
} from '../dist/index.js';

const TOKEN = 'E'.repeat(40); const ACCOUNT_TAG = 'b'.repeat(32); const ZONE = 'z'.repeat(32);

/** An in-memory Cloudflare: zones, Worker scripts, Worker routes and the GraphQL endpoint. */
function fakeCloudflare({ routes = [], graphql, cacheRules, purge = true } = {}) {
  const state = { scripts: new Map(), routes: [...routes], calls: [], graphqlBodies: [], cache: cacheRules ? { id: 'rs1', rules: [...cacheRules] } : undefined, purged: [] };
  let nextRoute = 1; let nextRule = 1;
  const ok = result => new Response(JSON.stringify({ success: true, result }), { status: 200 });
  const fail = (status, message, code = 0) => new Response(JSON.stringify({ success: false, errors: [{ code, message }] }), { status });
  state.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url); const method = init.method ?? 'GET';
    state.calls.push(`${method} ${pathname}`);
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return fail(403, 'Authentication error', 10000);
    const api = pathname.replace('/client/v4', '');
    if (api === '/graphql') { const body = JSON.parse(init.body); state.graphqlBodies.push(body); return new Response(JSON.stringify(graphql ? graphql(body) : { data: { viewer: { zones: [{ totals: [], byStatus: [], byHour: [] }] } } }), { status: 200 }); }
    if (api === '/zones') return ok(searchParams.get('name') === 'example.com' ? [{ id: ZONE, name: 'example.com', account: { id: ACCOUNT_TAG } }] : []);
    if (api === `/accounts/${ACCOUNT_TAG}/workers/scripts` && method === 'GET') return ok([...state.scripts.keys()].map(id => ({ id })));
    const script = api.match(new RegExp(`^/accounts/${ACCOUNT_TAG}/workers/scripts/([^/]+)$`));
    if (script && method === 'PUT') {
      const form = init.body; const metadata = JSON.parse(await form.get('metadata').text()); const file = form.get('worker.js');
      state.scripts.set(decodeURIComponent(script[1]), { metadata, type: file.type, source: await file.text() });
      return ok({ id: script[1] });
    }
    if (script && method === 'DELETE') return state.scripts.delete(decodeURIComponent(script[1])) ? ok(null) : fail(404, 'not found');
    if (api === `/zones/${ZONE}/workers/routes` && method === 'GET') return ok(state.routes);
    if (api === `/zones/${ZONE}/workers/routes` && method === 'POST') { const body = JSON.parse(init.body); const route = { id: `r${nextRoute++}`, ...body }; state.routes.push(route); return ok(route); }
    const route = api.match(new RegExp(`^/zones/${ZONE}/workers/routes/([^/]+)$`));
    if (route && method === 'DELETE') { const before = state.routes.length; state.routes = state.routes.filter(item => item.id !== route[1]); return before === state.routes.length ? fail(404, 'not found') : ok({ id: route[1] }); }
    const entry = `/zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`;
    if (api === entry && method === 'GET') return state.cache ? ok(state.cache) : fail(404, 'Could not find entrypoint ruleset in the http_request_cache_settings phase');
    if (api === `/zones/${ZONE}/rulesets` && method === 'POST') {
      const body = JSON.parse(init.body); assert.equal(body.phase, 'http_request_cache_settings'); assert.ok(!state.cache, 'creates the entry point only when missing');
      state.cache = { id: 'rs-new', rules: body.rules.map(rule => ({ id: `rule${nextRule++}`, ...rule })) }; return ok(state.cache);
    }
    const ruleAdd = api.match(new RegExp(`^/zones/${ZONE}/rulesets/([^/]+)/rules$`));
    if (ruleAdd && method === 'POST') { state.cache.rules.push({ id: `rule${nextRule++}`, ...JSON.parse(init.body) }); return ok(state.cache); }
    const ruleOne = api.match(new RegExp(`^/zones/${ZONE}/rulesets/([^/]+)/rules/([^/]+)$`));
    if (ruleOne && method === 'DELETE') { const before = state.cache?.rules.length; if (state.cache) state.cache.rules = state.cache.rules.filter(rule => rule.id !== ruleOne[2]); return before === state.cache?.rules.length ? fail(404, 'not found') : ok(state.cache); }
    if (api === `/zones/${ZONE}/purge_cache` && method === 'POST') { if (!purge) return fail(403, 'Unauthorized to access requested resource', 10000); state.purged.push(JSON.parse(init.body)); return ok({ id: ZONE }); }
    return fail(404, `unexpected ${method} ${api}`);
  };
  return state;
}

async function harness({ cloudflare = fakeCloudflare(), localUrl = 'http://127.0.0.1:3000', token = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-edge-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const accounts = new AccountService({ store, accountsDir: path.join(root, 'accounts'), cloudflaredHome: path.join(root, 'home'), adapterFor: () => ({}) });
  const certPath = path.join(root, 'cert.pem'); await writeFile(certPath, 'cert');
  const account = store.saveAccount({ label: 'work', accountTag: ACCOUNT_TAG, certPath, source: 'import' });
  if (token) accounts.setAccessToken(account.id, TOKEN);
  const project = store.saveProject({ displayName: 'app', path: root, profile: 'custom' });
  store.saveTunnel({ projectId: project.id, kind: 'named', name: 'app', uuid: '55555555-5555-4555-8555-555555555555', hostname: 'app.example.com', localUrl, accountId: account.id });
  const edge = new EdgeManager({ store, accounts, now: () => new Date('2026-12-14T10:30:00Z'), clientFor: (t, tag) => new CloudflareEdgeClient({ token: t, accountTag: tag, fetch: cloudflare.fetch }) });
  return { root, db, store, accounts, account, project, edge, cloudflare, dispose: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

/** Loads the generated Worker as a module and calls it with a stubbed upstream fetch. */
async function runWorker(source, upstream, accept = 'text/html') {
  const worker = (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default;
  const original = globalThis.fetch; globalThis.fetch = upstream;
  try { return await worker.fetch(new Request('https://app.example.com/page', { headers: { accept } })); } finally { globalThis.fetch = original; }
}

test('the Worker passes responses through and shows the page only when the tunnel or app is down', async () => {
  const source = offlineWorkerSource({ title: 'Back <soon>', message: 'Deploying.\n\nTry again at 10:00.' });
  assert.ok(!source.includes('</'), 'no raw closing tags in the source');
  const up = await runWorker(source, async () => new Response('hello', { status: 200 }));
  assert.equal(await up.text(), 'hello');
  const notFound = await runWorker(source, async () => new Response('missing', { status: 404 }));
  assert.equal(notFound.status, 404, 'app errors other than 502/504/530 are untouched');
  for (const status of [502, 504, 530]) {
    const down = await runWorker(source, async () => new Response('err', { status }));
    assert.equal(down.status, 503); assert.equal(down.headers.get('retry-after'), '60');
    const html = await down.text();
    assert.match(html, /<title>Back &lt;soon&gt;<\/title>/); assert.match(html, /<p>Deploying\.<\/p><p>Try again at 10:00\.<\/p>/);
  }
  const api = await runWorker(source, async () => { throw new Error('network'); }, 'application/json');
  assert.equal(api.status, 503); assert.match(api.headers.get('content-type'), /text\/plain/); assert.match(await api.text(), /temporarily offline/);
});

test('page text is validated, escaped, and script names fit Cloudflare limits', () => {
  assert.deepEqual(normalizeOfflineText({}), { title: 'Back soon', message: 'This site is offline for a moment. Please try again shortly.' });
  assert.deepEqual(normalizeOfflineText({ message: '  ' }, { title: 'T', message: 'kept' }), { title: 'T', message: 'kept' });
  assert.equal(normalizeOfflineText({ title: 'a\u0000b\nc' }).title, 'ab c');
  assert.throws(() => normalizeOfflineText({ message: 'x'.repeat(501) }), /at most 500/);
  assert.throws(() => normalizeOfflineText({ title: 5 }), /must be text/);
  assert.match(offlinePageHtml({ title: '"x"', message: '<script>' }), /&quot;x&quot;.*&lt;script&gt;/s);
  assert.equal(offlineScriptName('App.Example.com'), 'cftunnel-offline-app-example-com');
  const long = offlineScriptName(`${'a'.repeat(60)}.example.com`);
  assert.ok(long.length <= 63 && /^cftunnel-offline-a+-[0-9a-f]{8}$/.test(long), long);
  assert.equal(coversHost('*.example.com/*', 'app.example.com'), true);
  assert.equal(coversHost('*example.com/*', 'app.example.com'), true);
  assert.equal(coversHost('app.example.com/api/*', 'app.example.com'), false);
  assert.equal(coversHost('other.example.com/*', 'app.example.com'), false);
});

test('turning the offline page on uploads a module Worker and routes the hostname to it', async () => {
  const h = await harness();
  const result = await h.edge.enableOffline(h.project.id, { title: 'Maintenance', message: 'Back at noon.' });
  assert.equal(result.enabled, true); assert.equal(result.title, 'Maintenance');
  assert.ok(result.warnings.some(item => /100,000 requests a day/.test(item)));
  const uploaded = h.cloudflare.scripts.get('cftunnel-offline-app-example-com');
  assert.equal(uploaded.metadata.main_module, 'worker.js'); assert.equal(uploaded.type, 'application/javascript+module');
  assert.match(uploaded.source, /Back at noon/);
  assert.deepEqual(h.cloudflare.routes.map(route => [route.pattern, route.script]), [['app.example.com/*', 'cftunnel-offline-app-example-com']]);
  const saved = h.store.getTunnelForProject(h.project.id).offline;
  assert.equal(saved.zoneId, ZONE); assert.equal(saved.routeId, 'r1');

  // Updating the text re-uploads without adding a second route or repeating the quota note.
  const again = await h.edge.enableOffline(h.project.id, { message: 'Back at one.' });
  assert.equal(again.title, 'Maintenance'); assert.deepEqual(again.warnings, []);
  assert.equal(h.cloudflare.routes.length, 1); assert.match(h.cloudflare.scripts.get('cftunnel-offline-app-example-com').source, /Back at one/);
  assert.deepEqual(await h.edge.remoteCheck(h.project.id), { routeFound: true, ownScript: true, script: 'cftunnel-offline-app-example-com' });

  // Workflows rewrite the tunnel row; the offline page must survive that.
  const tunnel = h.store.getTunnelForProject(h.project.id); const { id, offline, ...rest } = tunnel;
  h.store.saveTunnel(rest);
  assert.equal(h.store.getTunnelForProject(h.project.id).offline?.routeId, 'r1');

  const off = await h.edge.disableOffline(h.project.id);
  assert.equal(off.removed, true); assert.equal(off.enabled, false);
  assert.equal(h.cloudflare.routes.length, 0); assert.equal(h.cloudflare.scripts.size, 0);
  await h.dispose();
});

test('never takes over a route made by hand, and refuses TCP or tokenless projects', async () => {
  const h = await harness({ cloudflare: fakeCloudflare({ routes: [{ id: 'mine', pattern: 'app.example.com/*', script: 'my-worker' }] }) });
  await assert.rejects(h.edge.enableOffline(h.project.id), /already exists \(Worker "my-worker"\)/);
  assert.equal(h.cloudflare.scripts.size, 0, 'nothing uploaded');
  await h.dispose();

  const tcp = await harness({ localUrl: 'ssh://127.0.0.1:22' });
  assert.equal(tcp.edge.offlineStatus(tcp.project.id).available, false);
  await assert.rejects(tcp.edge.enableOffline(tcp.project.id), /SSH, RDP and TCP/);
  await tcp.dispose();

  const bare = await harness({ token: false });
  assert.match(bare.edge.offlineStatus(bare.project.id).reason, /Save an API token/);
  await assert.rejects(bare.edge.traffic(bare.project.id), /Analytics → Read/);
  await bare.dispose();
});

test('moves with the hostname and is removed when the project is deleted', async () => {
  const h = await harness();
  await h.edge.enableOffline(h.project.id, { title: 'Soon' });
  const tunnel = h.store.getTunnelForProject(h.project.id); const { id, ...rest } = tunnel;
  h.store.saveTunnel({ ...rest, hostname: 'shop.example.com' });
  assert.equal(await h.edge.followHostname(h.project.id), undefined);
  assert.deepEqual(h.cloudflare.routes.map(route => route.pattern), ['shop.example.com/*']);
  assert.deepEqual([...h.cloudflare.scripts.keys()], ['cftunnel-offline-shop-example-com']);
  assert.equal(h.store.getTunnelForProject(h.project.id).offline.title, 'Soon');
  assert.equal(await h.edge.removeForProject(h.project.id), undefined);
  assert.equal(h.cloudflare.routes.length, 0); assert.equal(h.cloudflare.scripts.size, 0);
  await h.dispose();
});

test('traffic asks GraphQL for one hostname over the window and summarizes it', async () => {
  const cloudflare = fakeCloudflare({ graphql: () => ({ data: { viewer: { zones: [{
    totals: [{ count: 1000, sum: { edgeResponseBytes: 5 * 1024 * 1024, visits: 120 } }],
    byStatus: [{ count: 900, dimensions: { edgeResponseStatus: 200 } }, { count: 60, dimensions: { edgeResponseStatus: 404 } }, { count: 40, dimensions: { edgeResponseStatus: 530 } }],
    byHour: [{ count: 400, dimensions: { datetimeHour: '2026-12-14T08:00:00Z' } }, { count: 600, dimensions: { datetimeHour: '2026-12-14T09:00:00Z' } }],
  }] } } }) });
  const h = await harness({ cloudflare });
  const stats = await h.edge.traffic(h.project.id, 3);
  const body = cloudflare.graphqlBodies[0];
  assert.deepEqual(body.variables, { zoneTag: ZONE, host: 'app.example.com', since: '2026-12-14T07:30:00.000Z', until: '2026-12-14T10:30:00.000Z' });
  assert.match(body.query, /httpRequestsAdaptiveGroups/); assert.match(body.query, /clientRequestHTTPHost: \$host/);
  assert.equal(stats.requests, 1000); assert.equal(stats.visits, 120); assert.equal(stats.bytes, 5 * 1024 * 1024);
  assert.deepEqual(stats.classes, { '2xx': 900, '3xx': 0, '4xx': 60, '5xx': 40, other: 0 });
  assert.equal(stats.serverErrorRate, 0.04); assert.deepEqual(stats.topErrors, [{ status: 404, count: 60 }, { status: 530, count: 40 }]);
  assert.deepEqual(stats.hourly.map(item => [item.hour.slice(11, 13), item.count]), [['07', 0], ['08', 400], ['09', 600], ['10', 0]]);
  await assert.rejects(h.edge.traffic(h.project.id, 48), /1 to 24/);
  await h.dispose();

  const denied = await harness({ cloudflare: fakeCloudflare({ graphql: () => ({ data: null, errors: [{ message: 'not authorized for that account' }] }) }) });
  await assert.rejects(denied.edge.traffic(denied.project.id), /Analytics → Read/);
  await denied.dispose();
});

test('traffic breaks errors down by path and names the path that causes most of them', async () => {
  const totals = { totals: [{ count: 1000, sum: { edgeResponseBytes: 0, visits: 50 } }],
    byStatus: [{ count: 700, dimensions: { edgeResponseStatus: 200 } }, { count: 200, dimensions: { edgeResponseStatus: 404 } }, { count: 60, dimensions: { edgeResponseStatus: 530 } }, { count: 40, dimensions: { edgeResponseStatus: 504 } }], byHour: [] };
  const details = {
    errorPaths: [{ count: 180, dimensions: { clientRequestPath: '/push-sw.js', edgeResponseStatus: 404 } }, { count: 30, dimensions: { clientRequestPath: '/push-sw.js', edgeResponseStatus: 530 } }, { count: 20, dimensions: { clientRequestPath: '/api', edgeResponseStatus: 504 } }],
    countries: [{ count: 900, dimensions: { clientCountryName: 'VN' } }, { count: 100, dimensions: { clientCountryName: 'US' } }],
    cache: [{ count: 30, dimensions: { cacheStatus: 'hit' } }, { count: 90, dimensions: { cacheStatus: 'miss' } }, { count: 880, dimensions: { cacheStatus: 'dynamic' } }],
    bots: [{ count: 300, dimensions: { verifiedBotCategory: 'Search Engine Crawler' } }],
    origin: [{ count: 500, quantiles: { originResponseDurationMsP50: 90, originResponseDurationMsP95: 2500 } }],
  };
  const cloudflare = fakeCloudflare({ graphql: body => ({ data: { viewer: { zones: [/TunnelTrafficDetails/.test(body.query) ? details : totals] } } }) });
  const h = await harness({ cloudflare });
  const stats = await h.edge.traffic(h.project.id, 24);
  const query = cloudflare.graphqlBodies.find(body => /TunnelTrafficDetails/.test(body.query)).query;
  assert.match(query, /edgeResponseStatus_geq: 400/); assert.match(query, /verifiedBotCategory_neq: ""/); assert.match(query, /originResponseDurationMs_gt: 0/);
  const d = stats.details;
  assert.deepEqual(d.errorPaths[0], { path: '/push-sw.js', status: 404, count: 180, share: 0.6 });
  assert.deepEqual(d.countries.map(c => [c.country, c.share]), [['VN', 0.9], ['US', 0.1]]);
  assert.equal(d.cacheHitRate, 0.25, 'dynamic requests are not cacheable, so they do not count');
  assert.equal(d.bots.total, 300); assert.deepEqual(d.origin, { p50: 90, p95: 2500 });
  assert.equal(d.findings.length, 5);
  assert.match(d.findings[0], /^\/push-sw\.js caused 70% of the errors \(404, 530\): something keeps asking for a file/);
  assert.match(d.findings[1], /^60 requests got 502 or 530/, 'counted from every status, not only the top paths');
  assert.match(d.findings[2], /^40 requests timed out \(504\)/);
  assert.match(d.findings[3], /30% of the requests come from verified bots/);
  assert.match(d.findings[4], /1 in 20 took 2\.5 s/);
  await h.dispose();

  // The breakdowns are extra: when Cloudflare refuses them, the totals still come back.
  const partial = fakeCloudflare({ graphql: body => /TunnelTrafficDetails/.test(body.query) ? { data: null, errors: [{ message: 'does not have access to the field' }] } : { data: { viewer: { zones: [totals] } } } });
  const p = await harness({ cloudflare: partial });
  const plain = await p.edge.traffic(p.project.id, 24);
  assert.equal(plain.requests, 1000); assert.equal(plain.details, undefined);
  await p.dispose();
});

test('summaries keep the larger total when grouped rows were cut off', () => {
  const summary = summarizeTraffic({ hostname: 'h', since: new Date('2026-01-01T00:00:00Z'), until: new Date('2026-01-01T02:00:00Z'), totals: { requests: 50, visits: 0, bytes: 0 }, byStatus: [{ count: 10, status: 200 }], byHour: [] });
  assert.equal(summary.requests, 50); assert.equal(summary.hourly.length, 2);
});

test('doctor reports a deleted or hijacked offline route', async () => {
  const h = await harness();
  await h.edge.enableOffline(h.project.id);
  const base = {
    store: h.store, listTunnels: async () => ({ ok: true, value: [{ uuid: '55555555-5555-4555-8555-555555555555', connections: 1 }] }), listRoutes: async () => ({ ok: true, value: [] }),
    dnsRecord: async () => ({ state: 'ok' }), originCheck: async () => ({ reachable: true }), isRunning: () => true, tokenSource: () => 'file', accessToken: () => TOKEN,
    offline: { checkToken: (a, t) => h.edge.checkToken(a, t), remoteCheck: id => h.edge.remoteCheck(id) },
  };
  let checks = await deepChecks(base);
  assert.equal(checks.find(check => check.name === 'Offline page').state, 'passed');
  assert.match(checks.find(check => check.name === 'API token').detail, /offline pages/);
  h.cloudflare.routes[0].script = 'someone-else';
  checks = await deepChecks(base);
  assert.equal(checks.find(check => check.name === 'Offline page').state, 'warning');
  h.cloudflare.routes.length = 0;
  checks = await deepChecks(base);
  const missing = checks.find(check => check.name === 'Offline page');
  assert.equal(missing.state, 'failed'); assert.match(missing.fix, /cftunnel offline on/);
  await h.dispose();
});

test('the dashboard routes offline and traffic calls, and text fields pass the secret filter', async () => {
  const h = await harness();
  const service = new TunnelKitService({ store: h.store, supervisor: { status: () => ({ state: 'stopped' }) }, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {}, accounts: h.accounts, edge: h.edge });
  service.record = () => undefined;
  const server = createServer({ service, sessionToken: 'tok' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-confirmation-token': 'tok' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  try {
    const on = await post(`/api/projects/${h.project.id}/offline`, { title: 'Soon', message: 'Hi' });
    assert.equal(on.status, 200); assert.equal(on.body.enabled, true);
    const status = await (await fetch(`${base}/api/projects/${h.project.id}/offline`)).json();
    assert.equal(status.title, 'Soon');
    const traffic = await (await fetch(`${base}/api/projects/${h.project.id}/traffic?hours=24`)).json();
    assert.equal(traffic.requests, 0); assert.equal(traffic.hostname, 'app.example.com');
    const off = await post(`/api/projects/${h.project.id}/offline/off`, {});
    assert.equal(off.body.removed, true);
  } finally { server.close(); await h.dispose(); }
});

const OTHER_RULE = { id: 'keep', description: 'cache images', expression: '(http.request.uri.path.extension eq "png")', action: 'set_cache_settings', action_parameters: { cache: true }, enabled: true };

test('no cache appends one bypass rule, purges the hostname, and leaves other rules alone', async () => {
  const h = await harness({ cloudflare: fakeCloudflare({ cacheRules: [OTHER_RULE] }) });
  assert.equal(h.edge.noCacheStatus(h.project.id).enabled, false);
  const on = await h.edge.enableNoCache(h.project.id);
  assert.equal(on.enabled, true);
  assert.deepEqual(h.cloudflare.cache.rules.map(rule => [rule.id, rule.expression, rule.action_parameters]), [
    ['keep', OTHER_RULE.expression, { cache: true }], ['rule1', '(http.host eq "app.example.com")', { cache: false }],
  ]);
  assert.equal(h.cloudflare.cache.rules[1].description, 'cftunnel: no cache for app.example.com');
  assert.deepEqual(h.cloudflare.purged, [{ hosts: ['app.example.com'] }]);
  assert.ok(!h.cloudflare.calls.some(call => call.startsWith('PUT ')), 'never replaces the whole rule list');
  assert.deepEqual(await h.edge.noCacheCheck(h.project.id), { ruleFound: true, bypass: true });

  // Running it again keeps the same rule.
  await h.edge.enableNoCache(h.project.id, { purge: false });
  assert.equal(h.cloudflare.cache.rules.length, 2); assert.equal(h.cloudflare.purged.length, 1);

  // Workflows rewrite the tunnel row; the rule must survive that.
  const { id, noCache, ...rest } = h.store.getTunnelForProject(h.project.id); h.store.saveTunnel(rest);
  assert.equal(h.store.getTunnelForProject(h.project.id).noCache?.ruleId, 'rule1');

  const off = await h.edge.disableNoCache(h.project.id);
  assert.equal(off.removed, true); assert.deepEqual(h.cloudflare.cache.rules.map(rule => rule.id), ['keep']);
  await h.dispose();
});

test('no cache creates the entry point when the zone has none, and survives a token without Cache Purge', async () => {
  const h = await harness({ cloudflare: fakeCloudflare({ purge: false }) });
  const on = await h.edge.enableNoCache(h.project.id);
  assert.equal(h.cloudflare.cache.id, 'rs-new'); assert.equal(h.cloudflare.cache.rules.length, 1);
  assert.ok(on.warnings.some(item => /Cache Purge/.test(item)));
  assert.equal(h.store.getTunnelForProject(h.project.id).noCache.rulesetId, 'rs-new');
  await h.dispose();
});

test('no cache repairs a rule edited in Cloudflare, follows the hostname and is removed with the project', async () => {
  const h = await harness({ cloudflare: fakeCloudflare({ cacheRules: [OTHER_RULE] }) });
  await h.edge.enableNoCache(h.project.id);
  h.cloudflare.cache.rules[1].action_parameters = { cache: true };
  assert.deepEqual(await h.edge.noCacheCheck(h.project.id), { ruleFound: true, bypass: false });
  await h.edge.enableNoCache(h.project.id);
  assert.deepEqual(h.cloudflare.cache.rules.map(rule => [rule.id, rule.action_parameters.cache]), [['keep', true], ['rule2', false]]);

  const { id, ...rest } = h.store.getTunnelForProject(h.project.id);
  h.store.saveTunnel({ ...rest, hostname: 'shop.example.com' });
  assert.equal(await h.edge.followHostname(h.project.id), undefined);
  assert.deepEqual(h.cloudflare.cache.rules.map(rule => rule.expression), [OTHER_RULE.expression, '(http.host eq "shop.example.com")']);
  assert.equal(await h.edge.removeForProject(h.project.id), undefined);
  assert.deepEqual(h.cloudflare.cache.rules.map(rule => rule.id), ['keep']);
  await h.dispose();
});

test('no cache explains the Free plan rule limit and refuses TCP projects', async () => {
  const full = Array.from({ length: 10 }, (_, i) => ({ ...OTHER_RULE, id: `r${i}` }));
  const cloudflare = fakeCloudflare({ cacheRules: full });
  const original = cloudflare.fetch;
  cloudflare.fetch = async (url, init = {}) => /\/rules$/.test(new URL(url).pathname) && init.method === 'POST'
    ? new Response(JSON.stringify({ success: false, errors: [{ code: 20217, message: 'exceeded maximum number of rules in the phase' }] }), { status: 400 })
    : original(url, init);
  const h = await harness({ cloudflare });
  await assert.rejects(h.edge.enableNoCache(h.project.id), /already has 10 Cache Rules; the Free plan allows 10/);
  assert.equal(h.store.getTunnelForProject(h.project.id).noCache, undefined);
  await h.dispose();

  const tcp = await harness({ localUrl: 'tcp://127.0.0.1:5432' });
  await assert.rejects(tcp.edge.enableNoCache(tcp.project.id), /No cache is for websites/);
  await tcp.dispose();
});

test('doctor and the dashboard API cover the no-cache rule', async () => {
  const h = await harness({ cloudflare: fakeCloudflare({ cacheRules: [OTHER_RULE] }) });
  await h.edge.enableNoCache(h.project.id);
  const base = {
    store: h.store, listTunnels: async () => ({ ok: true, value: [{ uuid: '55555555-5555-4555-8555-555555555555', connections: 1 }] }), listRoutes: async () => ({ ok: true, value: [] }),
    dnsRecord: async () => ({ state: 'ok' }), originCheck: async () => ({ reachable: true }), isRunning: () => true, tokenSource: () => 'file', accessToken: () => TOKEN,
    offline: { checkToken: async () => undefined, remoteCheck: id => h.edge.remoteCheck(id), noCacheCheck: id => h.edge.noCacheCheck(id) },
  };
  assert.equal((await deepChecks(base)).find(check => check.name === 'No cache').state, 'passed');
  h.cloudflare.cache.rules.pop();
  const missing = (await deepChecks(base)).find(check => check.name === 'No cache');
  assert.equal(missing.state, 'failed'); assert.match(missing.fix, /cftunnel cache on/);

  const service = new TunnelKitService({ store: h.store, supervisor: { status: () => ({ state: 'stopped' }) }, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {}, accounts: h.accounts, edge: h.edge });
  service.record = () => undefined;
  const server = createServer({ service, sessionToken: 'tok' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/projects/${h.project.id}/no-cache`;
  const post = (path, body) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-confirmation-token': 'tok' }, body: JSON.stringify(body) }).then(r => r.json());
  try {
    assert.equal((await post('', { purge: false })).enabled, true);
    assert.equal((await (await fetch(url)).json()).enabled, true);
    assert.equal((await post('/off', {})).removed, true);
    assert.deepEqual(h.cloudflare.cache.rules.map(rule => rule.id), ['keep']);
  } finally { server.close(); await h.dispose(); }
});

test('checkFeatures probes Workers, Cache Rules and Analytics, and reports each missing permission', async () => {
  const cloudflare = fakeCloudflare({ cacheRules: [OTHER_RULE] });
  const original = cloudflare.fetch;
  cloudflare.fetch = async (url, init = {}) => /\/rulesets\//.test(new URL(url).pathname)
    ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 })
    : original(url, init);
  const h = await harness({ cloudflare });
  const result = await h.edge.checkFeatures(h.account.id, TOKEN);
  assert.equal(result.workers, undefined); assert.equal(result.analytics, undefined);
  assert.match(result.cache, /Cache Rules → Edit/);
  assert.deepEqual(cloudflare.calls.filter(call => !call.startsWith('GET ') && !call.endsWith('/graphql')), [], 'read only');
  await h.dispose();
});

test('the dashboard offers doctor repairs and reads network routes', async () => {
  const { dashboardPage } = await import('../dist/ui/page.js');
  const page = dashboardPage('test');
  assert.match(page, /data-action="doctor-fix"/); assert.match(page, /'no-cache':'no-cache'/);
  const service = { listNetworkRoutes: async id => ({ routes: [{ id: 'r1', network: '192.168.1.0/24', comment: id }] }) };
  const server = createServer({ service, sessionToken: 'tok' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/projects/p1/network`)).json();
    assert.deepEqual(body.routes.map(route => [route.network, route.comment]), [['192.168.1.0/24', 'p1']]);
  } finally { server.close(); }
});
