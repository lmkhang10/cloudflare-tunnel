import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AccessManager, AccountService, CloudflareAccessClient, StateStore, TunnelKitService, accessPolicies, createServer, openStateDatabase } from '../dist/index.js';

const ACCOUNT_TAG = 'a'.repeat(32);
const TOKEN = 'T'.repeat(40);
const CLIENT_A = '11111111-1111-4111-8111-111111111111';
const CLIENT_B = '22222222-2222-4222-8222-222222222222';

/** A fake Cloudflare API that records requests and keeps apps and service tokens in memory. */
function fakeCloudflare(options = {}) {
  const requests = []; const apps = new Map(options.apps ?? []); const clients = new Map(options.clients ?? []); let next = 1;
  const reply = (result, status = 200, extra = {}) => new Response(JSON.stringify(status < 300 ? { success: true, result, ...extra } : { success: false, errors: [{ code: result.code, message: result.message }] }), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url); const method = init.method ?? 'GET'; const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method, pathname, search: searchParams.toString(), body, auth: init.headers?.Authorization });
    if (options.forbidden) return reply({ code: 10000, message: 'Authentication error' }, 403);
    const base = `/client/v4/accounts/${ACCOUNT_TAG}`;
    const route = pathname.slice(base.length);
    if (route === '/access/apps' && method === 'GET') {
      const all = [...apps.values()]; const page = Number(searchParams.get('page') ?? 1);
      const size = options.pageSize ?? 100; return reply(all.slice((page - 1) * size, page * size), 200, { result_info: { total_pages: Math.max(1, Math.ceil(all.length / size)) } });
    }
    if (route === '/access/apps' && method === 'POST') { const app = { ...body, id: `app-${next++}` }; apps.set(app.id, app); return reply(app); }
    const app = route.match(/^\/access\/apps\/(.+)$/);
    if (app && method === 'PUT') { if (!apps.has(app[1])) return reply({ code: 404, message: 'not found' }, 404); apps.set(app[1], { ...body, id: app[1] }); return reply(apps.get(app[1])); }
    if (app && method === 'DELETE') { if (!apps.delete(app[1])) return reply({ code: 404, message: 'not found' }, 404); return reply({ id: app[1] }); }
    if (route === '/access/identity_providers') return reply(options.otp === false ? [] : [{ type: 'onetimepin' }]);
    if (route === '/access/service_tokens' && method === 'GET') return reply([...clients.values()]);
    if (route === '/access/service_tokens' && method === 'POST') { const id = `33333333-3333-4333-8333-33333333333${next++}`; const item = { id, name: body.name, client_id: 'cid.access', client_secret: 'very-secret-value' }; clients.set(id, { id, name: body.name, client_id: 'cid.access' }); return reply(item); }
    const token = route.match(/^\/access\/service_tokens\/([^/]+)(\/rotate)?$/);
    if (token && token[2]) return reply({ ...clients.get(token[1]), client_secret: 'rotated-secret' });
    if (token && method === 'DELETE') { clients.delete(token[1]); return reply({ id: token[1] }); }
    return reply({ code: 404, message: `unexpected ${method} ${route}` }, 404);
  };
  return { fetch, requests, apps, clients };
}

async function harness(cloudflare = fakeCloudflare()) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-access-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const accounts = new AccountService({ store, accountsDir: path.join(root, 'accounts'), cloudflaredHome: path.join(root, 'home'), adapterFor: () => ({}) });
  const certPath = path.join(root, 'cert.pem'); await writeFile(certPath, 'cert');
  const account = store.saveAccount({ label: 'work', accountTag: ACCOUNT_TAG, certPath, source: 'import' });
  const project = store.saveProject({ displayName: 'app', path: root, profile: 'custom' });
  const tunnel = store.saveTunnel({ projectId: project.id, kind: 'named', name: 'app', uuid: '44444444-4444-4444-8444-444444444444', hostname: 'app.example.com', localUrl: 'http://127.0.0.1:3000', accountId: account.id });
  const access = new AccessManager({ store, accounts, clientFor: (token, tag) => new CloudflareAccessClient({ token, accountTag: tag, fetch: cloudflare.fetch }) });
  return { root, db, store, accounts, account, project, tunnel, access, cloudflare, dispose: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('builds inline policies: service tokens first, then people by email or domain', () => {
  assert.deepEqual(accessPolicies({ emails: ['a@x.com', '*@corp.com'], clients: [CLIENT_A] }), [
    { name: 'cftunnel: service tokens', decision: 'non_identity', include: [{ service_token: { token_id: CLIENT_A } }], precedence: 1 },
    { name: 'cftunnel: allowed people', decision: 'allow', include: [{ email: { email: 'a@x.com' } }, { email_domain: { domain: 'corp.com' } }], precedence: 2 },
  ]);
  assert.deepEqual(accessPolicies({ emails: ['a@x.com'], clients: [] }).map(policy => policy.precedence), [1]);
});

test('reports a missing Access permission with the scopes to add', async () => {
  const cloudflare = fakeCloudflare({ forbidden: true });
  const client = new CloudflareAccessClient({ token: TOKEN, accountTag: ACCOUNT_TAG, fetch: cloudflare.fetch });
  await assert.rejects(client.verify(), error => error.forbidden && /Access: Apps and Policies Edit/.test(error.message));
  assert.equal(cloudflare.requests[0].auth, `Bearer ${TOKEN}`);
});

test('finds an application on a later page and tells managed apps from hand-made ones', async () => {
  const cloudflare = fakeCloudflare({ pageSize: 1, apps: [['x', { id: 'x', name: 'Other', domain: 'other.example.com' }], ['y', { id: 'y', name: 'Admin', domain: 'app.example.com' }]] });
  const client = new CloudflareAccessClient({ token: TOKEN, accountTag: ACCOUNT_TAG, fetch: cloudflare.fetch });
  assert.deepEqual(await client.findApp('APP.example.com'), { id: 'y', name: 'Admin', domain: 'app.example.com', managed: false });
  assert.equal(await client.findApp('missing.example.com'), undefined);
});

test('stores the Access API token in a 0600 file and lets the environment override it', async () => {
  const h = await harness();
  assert.equal(h.accounts.hasAccessToken(h.account.id), false);
  assert.throws(() => h.accounts.setAccessToken(h.account.id, 'short'), /does not look like a Cloudflare API token/);
  h.accounts.setAccessToken(h.account.id, `  ${TOKEN}\n`);
  const file = path.join(h.root, 'accounts', h.account.id, 'access-api-token');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), TOKEN);
  assert.equal(h.accounts.accessTokenSource(h.account.id), 'file');
  assert.equal(h.accounts.list()[0].accessReady, true);
  process.env.CLOUDFLARE_API_TOKEN = 'E'.repeat(40);
  try { assert.equal(h.accounts.accessToken(h.account.id), 'E'.repeat(40)); assert.equal(h.accounts.accessTokenSource(h.account.id), 'env'); }
  finally { delete process.env.CLOUDFLARE_API_TOKEN; }
  assert.equal(h.accounts.clearAccessToken(h.account.id), true);
  assert.equal(h.accounts.hasAccessToken(h.account.id), false);
  await h.dispose();
});

test('reports when a token cannot manage Access', async () => {
  const h = await harness(fakeCloudflare({ forbidden: true }));
  assert.match(await h.access.checkToken(h.account.id, TOKEN), /Access: Apps and Policies Edit/);
  await h.dispose();
});

test('protects a custom domain, updates the same application, and removes it', async () => {
  const h = await harness(fakeCloudflare({ clients: [[CLIENT_A, { id: CLIENT_A, name: 'ci' }]] }));
  assert.match(h.access.status(h.project.id).reason, /cftunnel account token set/);
  await assert.rejects(h.access.protect(h.project.id, { emails: 'a@x.com' }), /cftunnel account token set/);
  h.accounts.setAccessToken(h.account.id, TOKEN);

  await assert.rejects(h.access.protect(h.project.id, {}), /at least one email or service token/);
  const first = await h.access.protect(h.project.id, { emails: 'A@x.com, *@corp.com', clients: [CLIENT_A] });
  assert.equal(first.protected, true); assert.deepEqual(first.emails, ['a@x.com', '*@corp.com']); assert.deepEqual(first.warnings, []);
  const created = [...h.cloudflare.apps.values()][0];
  assert.equal(created.domain, 'app.example.com'); assert.equal(created.type, 'self_hosted'); assert.equal(created.name, 'cftunnel: app.example.com');
  assert.equal(created.policies.length, 2);

  // Keeps the stored rules it is not told to change, and edits the same application.
  const second = await h.access.protect(h.project.id, { emails: 'b@x.com' });
  assert.deepEqual(second.clients, [CLIENT_A]);
  assert.equal(h.cloudflare.apps.size, 1);
  assert.ok(h.cloudflare.requests.some(request => request.method === 'PUT' && request.pathname.endsWith(`/access/apps/${first.appId}`)));

  await assert.rejects(h.access.protect(h.project.id, { clients: [CLIENT_B] }), /does not exist/);
  await assert.rejects(h.access.protect(h.project.id, { clients: ['not-an-id'] }), /not a service token id/);

  const off = await h.access.unprotect(h.project.id);
  assert.equal(off.removed, true); assert.equal(off.protected, false); assert.equal(h.cloudflare.apps.size, 0);
  assert.equal(h.store.getTunnelForProject(h.project.id).access, undefined);
  await h.dispose();
});

test('never takes over an Access application someone made by hand', async () => {
  const h = await harness(fakeCloudflare({ apps: [['manual', { id: 'manual', name: 'Admin panel', domain: 'app.example.com' }]] }));
  h.accounts.setAccessToken(h.account.id, TOKEN);
  await assert.rejects(h.access.protect(h.project.id, { emails: 'a@x.com' }), /"Admin panel" already protects app\.example\.com/);
  assert.equal(h.cloudflare.apps.get('manual').name, 'Admin panel');
  await h.dispose();
});

test('warns when no one-time PIN login is set up', async () => {
  const h = await harness(fakeCloudflare({ otp: false }));
  h.accounts.setAccessToken(h.account.id, TOKEN);
  const result = await h.access.protect(h.project.id, { emails: 'a@x.com' });
  assert.match(result.warnings.join(' '), /One-time PIN/);
  await h.dispose();
});

test('moves protection when the hostname changes and keeps it when workflows rewrite the tunnel row', async () => {
  const h = await harness();
  h.accounts.setAccessToken(h.account.id, TOKEN);
  const first = await h.access.protect(h.project.id, { emails: 'a@x.com' });
  const tunnel = h.store.getTunnelForProject(h.project.id);
  h.store.saveTunnel({ projectId: h.project.id, kind: 'named', name: tunnel.name, uuid: tunnel.uuid, hostname: 'new.example.com', localUrl: tunnel.localUrl, accountId: tunnel.accountId });
  assert.equal(h.store.getTunnelForProject(h.project.id).access.appId, first.appId, 'a row rewrite without access keeps it');
  assert.equal(await h.access.followHostname(h.project.id), undefined);
  assert.deepEqual([...h.cloudflare.apps.values()].map(app => app.domain), ['new.example.com']);
  assert.equal(h.store.getTunnelForProject(h.project.id).access.hostname, 'new.example.com');
  await h.dispose();
});

test('creates, rotates, and revokes service tokens, updating projects that allow them', async () => {
  const h = await harness();
  h.accounts.setAccessToken(h.account.id, TOKEN);
  await assert.rejects(h.access.createClient(undefined, ''), /name of 1 to 100/);
  await assert.rejects(h.access.createClient(undefined, 'ci', '3 days'), /Duration/);
  const created = await h.access.createClient(undefined, 'ci');
  assert.equal(created.clientSecret, 'very-secret-value'); assert.equal(created.accountId, h.account.id);
  assert.equal((await h.access.rotateClient(undefined, created.id)).clientSecret, 'rotated-secret');

  await h.access.protect(h.project.id, { clients: [created.id] });
  assert.deepEqual((await h.access.listClients()).clients.map(item => [item.name, item.projects]), [['ci', [h.project.id]]]);
  await assert.rejects(h.access.revokeClient(undefined, created.id), /only rule protecting/);

  await h.access.protect(h.project.id, { emails: 'a@x.com', clients: [created.id] });
  const revoked = await h.access.revokeClient(undefined, created.id);
  assert.deepEqual(revoked.updatedProjects, [h.project.id]);
  assert.deepEqual(h.store.getTunnelForProject(h.project.id).access.clients, []);
  assert.equal(h.cloudflare.clients.size, 0);
  // No secret reaches the database.
  assert.doesNotMatch(JSON.stringify(h.db.prepare('SELECT * FROM tunnels').all()), /secret/);
  await h.dispose();
});

test('Quick Tunnels are not protected with Access', async () => {
  const h = await harness();
  const quick = h.store.saveProject({ displayName: 'quick', path: path.join(h.root, 'q'), profile: 'custom' });
  h.store.saveTunnel({ projectId: quick.id, kind: 'quick', localUrl: 'http://127.0.0.1:4000' });
  assert.equal(h.access.status(quick.id).available, false);
  await assert.rejects(h.access.protect(quick.id, { emails: 'a@x.com' }), /--allow-email/);
  await h.dispose();
});

test('the local UI routes Access changes but never creates or rotates service tokens', async () => {
  const calls = [];
  const service = {
    listProjects: async () => [],
    accessStatus: id => ({ id, protected: false }),
    protectProject: async (id, input) => { calls.push(['protect', id, input]); return { protected: true }; },
    unprotectProject: async id => { calls.push(['off', id]); return { removed: true }; },
    listAccessClients: async id => ({ accountId: id, clients: [] }),
    revokeAccessClient: async (account, id) => { calls.push(['revoke', account, id]); return { revoked: true }; },
    createAccessClient: async () => { calls.push(['create']); return { clientSecret: 'leak' }; },
  };
  const server = createServer({ service, sessionToken: 'test-session-token' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-confirmation-token': 'test-session-token' }, body: JSON.stringify(body) });
  try {
    assert.deepEqual(await (await fetch(`${base}/api/projects/p1/access`)).json(), { id: 'p1', protected: false });
    assert.equal((await post('/api/projects/p1/access', { emails: 'a@x.com', clients: [CLIENT_A] })).status, 200);
    assert.equal((await post('/api/projects/p1/access/off', {})).status, 200);
    assert.equal((await post('/api/accounts/acc/access-clients/revoke', { id: CLIENT_A })).status, 200);
    assert.equal((await post('/api/accounts/acc/access-clients/create', { name: 'ci' })).status, 404);
    assert.deepEqual(calls, [['protect', 'p1', { emails: 'a@x.com', clients: [CLIENT_A] }], ['off', 'p1'], ['revoke', 'acc', CLIENT_A]]);
  } finally { server.close(); }
});

test('the service records Access changes and lists the project as protected', async () => {
  const h = await harness();
  h.accounts.setAccessToken(h.account.id, TOKEN);
  const supervisor = { status: () => ({ state: 'stopped', logs: '' }) };
  const service = new TunnelKitService({ store: h.store, supervisor, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {}, accounts: h.accounts, access: h.access });
  await service.protectProject(h.project.id, { emails: 'a@x.com' });
  assert.equal((await service.listProjects())[0].protected, true);
  assert.match(h.store.listEvents({ projectId: h.project.id })[0].message, /app\.example\.com now requires sign-in by a@x\.com/);
  await h.dispose();
});

test('accounts can be named by id, unique id prefix or label', async () => {
  const h = await harness();
  assert.equal(h.access.resolveAccountId(h.account.id), h.account.id);
  assert.equal(h.access.resolveAccountId('WORK'), h.account.id);
  assert.equal(h.access.resolveAccountId(h.account.id.slice(0, 8)), h.account.id);
  assert.throws(() => h.access.resolveAccountId('nope'), /not found/);
  await h.dispose();
});
