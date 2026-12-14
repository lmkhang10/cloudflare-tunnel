import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AccountService, CloudflareEdgeClient, EdgeManager, LOGIN_LIMIT_DESCRIPTION, PROTECTION_DESCRIPTION, StateStore, createServer, deepChecks,
  QUOTA_WARNING_SHARE, loginLimitRule, normalizeCountries, ruleUsage, ruleWarnings, workersWarning, normalizeLoginPaths, normalizeLoginRequests, openStateDatabase, protectionExpression, scannerExpression,
} from '../dist/index.js';

const TOKEN = 'W'.repeat(40); const ACCOUNT_TAG = 'c'.repeat(32); const ZONE = 'y'.repeat(32);
const CUSTOM = 'http_request_firewall_custom'; const RATE = 'http_ratelimit'; const CACHE = 'http_request_cache_settings';

/** An in-memory Cloudflare with zone rulesets for custom rules and rate limiting, and the zone lookup. */
function fakeCloudflare({ custom = [], rate, fail } = {}) {
  const state = { phases: { [CUSTOM]: { id: 'rs-custom', rules: custom.map(rule => ({ ...rule })) }, [RATE]: rate ? { id: 'rs-rate', rules: [...rate] } : undefined }, calls: [] };
  let next = 1;
  const ok = result => new Response(JSON.stringify({ success: true, result }), { status: 200 });
  const error = (status, message, code = 0) => new Response(JSON.stringify({ success: false, errors: [{ code, message }] }), { status });
  const byId = id => Object.values(state.phases).find(ruleset => ruleset?.id === id);
  state.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url); const method = init.method ?? 'GET'; const api = pathname.replace('/client/v4', '');
    state.calls.push(`${method} ${api}`);
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return error(403, 'Authentication error', 10000);
    if (fail && method !== 'GET' && fail(method, api)) return error(400, fail(method, api));
    if (api === '/zones') return ok(searchParams.get('name') === 'example.com' ? [{ id: ZONE, name: 'example.com', plan: { legacy_id: 'free', name: 'Free Website' } }] : []);
    if (api === '/graphql') { const body = JSON.parse(init.body); state.graphql = body; return new Response(JSON.stringify({ data: { viewer: { accounts: [{ usage: [{ sum: { requests: 85000 }, dimensions: { scriptName: 'cftunnel-offline-app' } }, { sum: { requests: 1000 }, dimensions: { scriptName: 'other' } }] }] } } }), { status: 200 }); }
    const entry = api.match(new RegExp(`^/zones/${ZONE}/rulesets/phases/([a-z_]+)/entrypoint$`));
    if (entry) return state.phases[entry[1]] ? ok(state.phases[entry[1]]) : error(404, `could not find entrypoint ruleset in the ${entry[1]} phase`, 10003);
    if (api === `/zones/${ZONE}/rulesets` && method === 'POST') {
      const body = JSON.parse(init.body); assert.ok(!state.phases[body.phase], 'creates an entry point only when missing');
      state.phases[body.phase] = { id: `rs-${body.phase}`, rules: body.rules.map(rule => ({ id: `rule${next++}`, ...rule })) }; return ok(state.phases[body.phase]);
    }
    const add = api.match(new RegExp(`^/zones/${ZONE}/rulesets/([^/]+)/rules$`));
    if (add && method === 'POST') { const ruleset = byId(add[1]); ruleset.rules.push({ id: `rule${next++}`, ...JSON.parse(init.body) }); return ok(ruleset); }
    const one = api.match(new RegExp(`^/zones/${ZONE}/rulesets/([^/]+)/rules/([^/]+)$`));
    if (one && method === 'PATCH') { const ruleset = byId(one[1]); const index = ruleset.rules.findIndex(rule => rule.id === one[2]); ruleset.rules[index] = { id: one[2], ...JSON.parse(init.body) }; return ok(ruleset); }
    if (one && method === 'DELETE') { const ruleset = byId(one[1]); ruleset.rules = ruleset.rules.filter(rule => rule.id !== one[2]); return ok(ruleset); }
    return error(404, `unexpected ${method} ${api}`);
  };
  return state;
}

async function harness({ cloudflare = fakeCloudflare(), hosts = ['app.example.com'], localUrl = 'http://127.0.0.1:3000' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-waf-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const accounts = new AccountService({ store, accountsDir: path.join(root, 'accounts'), cloudflaredHome: path.join(root, 'home'), adapterFor: () => ({}) });
  const certPath = path.join(root, 'cert.pem'); await writeFile(certPath, 'cert');
  const account = store.saveAccount({ label: 'work', accountTag: ACCOUNT_TAG, certPath, source: 'import' });
  accounts.setAccessToken(account.id, TOKEN);
  const projects = hosts.map((hostname, index) => {
    const project = store.saveProject({ displayName: `app${index}`, path: path.join(root, `p${index}`), profile: 'custom' });
    store.saveTunnel({ projectId: project.id, kind: 'named', name: `app${index}`, uuid: `5555555${index}-5555-4555-8555-555555555555`, hostname, localUrl, accountId: account.id });
    return project;
  });
  const edge = new EdgeManager({ store, accounts, now: () => new Date('2026-12-14T10:30:00Z'), clientFor: (t, tag) => new CloudflareEdgeClient({ token: t, accountTag: tag, fetch: cloudflare.fetch }) });
  return { store, account, projects, project: projects[0], edge, cloudflare, dispose: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

const theirs = [{ id: 'mine1', description: 'ThienKhach', action: 'block', expression: '(ip.src.country ne "VN")', enabled: true }];
const ours = (state, phase, description) => state.phases[phase]?.rules.filter(rule => rule.description === description) ?? [];

test('expressions use only Free plan features and keep each hostname apart', () => {
  const scanners = scannerExpression();
  assert.doesNotMatch(scanners, /matches|~/, 'Free plans have no regular expressions');
  assert.match(scanners, /starts_with\(lower\(http\.request\.uri\.path\), "\/wp-"\)/); assert.match(scanners, /"\/\.env"/); assert.doesNotMatch(scanners, /well-known/);
  const expression = protectionExpression([{ hostname: 'B.example.com', blockScanners: false, countries: ['VN'] }, { hostname: 'a.example.com', blockScanners: true, countries: ['VN', 'SG'] }, { hostname: 'c.example.com', blockScanners: false }]);
  assert.ok(expression.startsWith('(http.host eq "a.example.com" and ('), 'sorted by hostname, lower case');
  assert.match(expression, /\(http\.host eq "b\.example\.com" and \(not ip\.src\.country in \{"VN"\} and not cf\.client\.bot\)\)$/);
  assert.doesNotMatch(expression, /c\.example\.com/, 'a hostname with nothing on adds nothing');
  assert.equal(protectionExpression([{ hostname: 'a', blockScanners: false }]), undefined);
  assert.deepEqual(loginLimitRule([{ hostname: 'a', paths: ['/login'], requests: 20 }, { hostname: 'b', paths: ['/admin/login', '/login'], requests: 8 }]), { expression: '(http.request.uri.path in {"/admin/login" "/login"})', requests: 8, paths: ['/admin/login', '/login'] });
  assert.deepEqual(normalizeCountries('vn, sg  VN'), ['VN', 'SG']);
  assert.throws(() => normalizeCountries('Vietnam'), /two-letter/);
  assert.throws(() => normalizeLoginPaths('/admin/*'), /wildcards/); assert.throws(() => normalizeLoginPaths('login'), /start with \//);
  assert.equal(normalizeLoginRequests(undefined), 10); assert.throws(() => normalizeLoginRequests(1), /2 to 1000/);
});

test('turning presets on adds one shared rule per phase and never touches other rules', async () => {
  const cloudflare = fakeCloudflare({ custom: theirs });
  const h = await harness({ cloudflare, hosts: ['app.example.com', 'shop.example.com'] });
  const [app, shop] = h.projects;
  let status = await h.edge.setWaf(app.id, { blockScanners: true, loginLimit: { paths: '/login', requests: 12 } });
  assert.equal(status.blockScanners, true); assert.deepEqual(status.loginLimit, { paths: ['/login'], requests: 12 });
  assert.deepEqual(status.loginLimitAlsoCovers, ['shop.example.com']); assert.match(status.warnings[0], /also applies to \/login on shop\.example\.com/);
  assert.deepEqual(cloudflare.phases[CUSTOM].rules[0], theirs[0], 'the existing rule is untouched and stays first');
  const [protection] = ours(cloudflare, CUSTOM, PROTECTION_DESCRIPTION);
  assert.equal(protection.action, 'block'); assert.match(protection.expression, /^\(http\.host eq "app\.example\.com" and \(starts_with/);
  const [limit] = ours(cloudflare, RATE, LOGIN_LIMIT_DESCRIPTION);
  assert.deepEqual(limit.ratelimit, { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 12, mitigation_timeout: 10 });
  assert.equal(limit.expression, '(http.request.uri.path in {"/login"})');

  // A second project in the zone joins the same rule; it is updated in place, not duplicated.
  status = await h.edge.setWaf(shop.id, { countries: 'vn' });
  assert.equal(ours(cloudflare, CUSTOM, PROTECTION_DESCRIPTION).length, 1);
  assert.match(ours(cloudflare, CUSTOM, PROTECTION_DESCRIPTION)[0].expression, /app\.example\.com.* or \(http\.host eq "shop\.example\.com" and \(not ip\.src\.country in \{"VN"\}/);
  assert.equal(ours(cloudflare, CUSTOM, PROTECTION_DESCRIPTION)[0].id, protection.id, 'same rule, same position');

  // Fields left out keep their value; turning one preset off keeps the others.
  status = await h.edge.setWaf(app.id, { loginLimit: null });
  assert.equal(status.blockScanners, true); assert.equal(status.loginLimit, undefined);
  assert.equal(ours(cloudflare, RATE, LOGIN_LIMIT_DESCRIPTION).length, 0, 'no project needs the rate limit any more');

  await h.edge.disableWaf(app.id);
  assert.doesNotMatch(ours(cloudflare, CUSTOM, PROTECTION_DESCRIPTION)[0].expression, /app\.example\.com/);
  await h.edge.removeForProject(shop.id);
  assert.deepEqual(cloudflare.phases[CUSTOM].rules, theirs, 'only the user\'s own rule is left');
  assert.equal(h.store.getTunnelForProject(shop.id).waf, undefined);
  await h.dispose();
});

test('a refused change puts the saved settings back and explains the Free limit', async () => {
  const cloudflare = fakeCloudflare({ custom: theirs, fail: method => method === 'POST' ? 'exceeded maximum number of rules in the phase http_request_firewall_custom' : undefined });
  const h = await harness({ cloudflare });
  await assert.rejects(h.edge.setWaf(h.project.id, { blockScanners: true }), /Free zones allow 5 custom rules and 1 rate limiting rule/);
  assert.equal(h.store.getTunnelForProject(h.project.id).waf, undefined, 'nothing saved when Cloudflare refused');
  await assert.rejects(h.edge.setWaf(h.project.id, { countries: 'Vietnam' }), /two-letter/);
  await h.dispose();
});

test('doctor notices a deleted or edited rule and repair puts it back', async () => {
  const cloudflare = fakeCloudflare();
  const h = await harness({ cloudflare });
  await h.edge.setWaf(h.project.id, { blockScanners: true, loginLimit: {} });
  assert.deepEqual(await h.edge.wafCheck(h.project.id), { protection: 'ok', loginLimit: 'ok' });
  const uuid = h.store.getTunnelForProject(h.project.id).uuid;
  const ports = {
    store: h.store, isRunning: () => true, tokenSource: () => 'file', accessToken: () => TOKEN, now: () => new Date('2026-12-14T00:00:00Z'),
    listTunnels: async () => ({ ok: true, value: [{ uuid, connections: 2 }] }), listRoutes: async () => ({ ok: true, value: [] }),
    dnsRecord: async () => ({ state: 'ok', content: `CNAME ${uuid}.cfargotunnel.com` }), originCheck: async () => ({ reachable: true, status: 200 }),
    offline: { checkToken: async () => undefined, remoteCheck: async () => ({ routeFound: true, ownScript: true }), wafCheck: id => h.edge.wafCheck(id) },
  };
  const wafCheck = async () => (await deepChecks(ports)).find(item => item.name === 'WAF');
  assert.equal((await wafCheck()).state, 'passed');
  assert.match((await wafCheck()).detail, /^Cloudflare blocks scanners; limits \/login and \/admin\/login to 10 requests per 10 s per IP\.$/);
  cloudflare.phases[CUSTOM].rules = [];
  cloudflare.phases[RATE].rules[0].ratelimit.requests_per_period = 100;
  assert.deepEqual(await h.edge.wafCheck(h.project.id), { protection: 'missing', loginLimit: 'changed' });
  const broken = await wafCheck();
  assert.equal(broken.state, 'failed'); assert.match(broken.detail, /The blocking rule for app\.example\.com was deleted/);
  assert.deepEqual(broken.action, { kind: 'waf', projectId: h.project.id, label: 'Add the rules again' });
  await h.edge.repairWaf(h.project.id);
  assert.deepEqual(await h.edge.wafCheck(h.project.id), { protection: 'ok', loginLimit: 'ok' });
  await h.dispose();
});

test('the dashboard reads and changes WAF presets', async () => {
  const cloudflare = fakeCloudflare();
  const h = await harness({ cloudflare });
  const service = { wafStatus: id => h.edge.wafStatus(id), setWaf: (id, input) => h.edge.setWaf(id, input), disableWaf: id => h.edge.disableWaf(id), repairWaf: id => h.edge.repairWaf(id) };
  const server = createServer({ service, sessionToken: 'tok' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${h.project.id}`;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-confirmation-token': 'tok' }, body: JSON.stringify(body) }).then(r => r.json());
  try {
    assert.equal((await (await fetch(`${base}/waf`)).json()).enabled, false);
    const set = await post(`${base}/waf`, { blockScanners: true, countries: ['VN'], loginLimit: { paths: ['/login'], requests: 5 } });
    assert.equal(set.blockScanners, true, JSON.stringify(set)); assert.deepEqual(set.countries, ['VN']); assert.deepEqual(set.loginLimit, { paths: ['/login'], requests: 5 });
    assert.equal((await post(`${base}/waf`, { loginLimit: null })).loginLimit, undefined);
    assert.equal((await post(`${base}/waf/off`, {})).removed, true);
  } finally { server.close(); await h.dispose(); }
});

test('quota counts rules per zone, tells cftunnel rules apart and warns before limits', async () => {
  const cloudflare = fakeCloudflare({ custom: [...theirs, { id: 'm2', description: 'a' }, { id: 'm3', description: 'b' }, { id: 'm4', description: 'c' }] });
  cloudflare.phases[CACHE] = { id: 'rs-cache', rules: [{ id: 'c1', description: 'cftunnel: no cache for app.example.com', action: 'set_cache_settings' }] };
  const h = await harness({ cloudflare, hosts: ['app.example.com', 'shop.example.com', 'app.other.test'] });
  h.store.setTunnelWaf(h.store.getTunnelForProject(h.project.id).id, { zoneId: ZONE, hostname: 'app.example.com', blockScanners: true, updatedAt: 'x' });
  const report = await h.edge.quota();
  const [account] = report.accounts;
  assert.equal(account.label, 'work');
  assert.deepEqual(account.workers, { requests: 86000, limit: 100000, resetsAt: '2026-12-15T00:00:00.000Z', scripts: [{ name: 'cftunnel-offline-app', requests: 85000 }, { name: 'other', requests: 1000 }] });
  assert.equal(cloudflare.graphql.variables.since, '2026-12-14', 'counted from midnight UTC');
  const [zone] = account.zones;
  assert.equal(zone.name, 'example.com'); assert.equal(zone.plan, 'free');
  assert.deepEqual(zone.customRules, { used: 4, ours: 0, limit: 5 }); assert.deepEqual(zone.rateLimitRules, { used: 0, ours: 0, limit: 1 }); assert.deepEqual(zone.cacheRules, { used: 1, ours: 1, limit: 10 });
  assert.deepEqual(zone.projects.map(project => [project.hostname, project.waf]), [['app.example.com', true], ['shop.example.com', false]]);
  assert.deepEqual(zone.warnings, ['example.com uses 4 of 5 WAF custom rules.']);
  assert.deepEqual(account.projects.map(project => project.hostname), ['app.other.test'], 'a hostname without a zone is still listed');
  assert.match(account.warnings.join(' '), /No zone in this account holds app\.other\.test/);
  assert.match(account.warnings.join(' '), /86% of today's free requests/);
  assert.equal(cloudflare.calls.filter(call => !call.startsWith('GET ') && call !== 'POST /graphql').length, 0, 'read only');
  await h.dispose();
});

test('quota warnings say which feature a full rule list blocks', () => {
  assert.deepEqual(ruleUsage([{ description: 'cftunnel: protection' }, { description: 'mine' }], 5), { used: 2, ours: 1, limit: 5 });
  const full = ruleWarnings('z.com', { customRules: { used: 5, ours: 0, limit: 5 }, rateLimitRules: { used: 1, ours: 1, limit: 1 }, cacheRules: { used: 2, ours: 0 } });
  assert.match(full[0], /uses all 5 WAF custom rules, so WAF presets \(block scanners, countries\) cannot be turned on/);
  assert.match(full[1], /cftunnel's own rule is one of them and keeps working/);
  assert.equal(full.length, 2, 'no limit known, no warning');
  assert.equal(workersWarning(100000 * QUOTA_WARNING_SHARE - 1), undefined);
  assert.match(workersWarning(100000), /error 1027 until midnight UTC/);
});
