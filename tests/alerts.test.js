import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AccessManager, AccountService, AlertsManager, CloudflareAccessClient, CloudflareAlertsClient, StateStore, TelegramClient, TunnelKitService, createServer, maskChat, openStateDatabase, telegramWebhookUrl } from '../dist/index.js';

const ACCOUNT_TAG = 'a'.repeat(32);
const API_TOKEN = 'T'.repeat(40);
const BOT = '123456789:' + 'A'.repeat(35);
const CHAT = '-1001234567890';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeTelegram(options = {}) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url); requests.push({ method: init.method ?? 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : undefined });
    if (options.badToken) return json({ ok: false, description: 'Unauthorized' }, 401);
    if (u.pathname.endsWith('/getUpdates')) return json({ ok: true, result: options.updates ?? [] });
    if (u.pathname.endsWith('/sendMessage')) return options.unknownChat ? json({ ok: false, description: 'Bad Request: chat not found' }, 400) : json({ ok: true, result: { message_id: 1 } });
    return json({ ok: false, description: 'Not Found' }, 404);
  };
  return { fetch, requests };
}

function fakeAlerts(options = {}) {
  const requests = []; const webhooks = new Map(); const policies = new Map(); let next = 1;
  const reply = (result, status = 200) => json(status < 300 ? { success: true, result } : { success: false, errors: [{ code: status === 403 ? 10000 : status, message: result }] }, status);
  const fetch = async (url, init = {}) => {
    const route = new URL(url).pathname.replace(`/client/v4/accounts/${ACCOUNT_TAG}`, ''); const method = init.method ?? 'GET'; const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method, route, body });
    if (options.forbidden) return reply('Authentication error', 403);
    if (route === '/alerting/v3/destinations/webhooks' && method === 'POST') { const id = `wh-${next++}`; webhooks.set(id, { id, ...body }); return reply({ id }); }
    if (route === '/alerting/v3/destinations/webhooks' && method === 'GET') return reply([...webhooks.values()].map(item => ({ id: item.id, name: item.name, last_success: options.lastSuccess ?? null })));
    const webhook = route.match(/^\/alerting\/v3\/destinations\/webhooks\/(.+)$/);
    if (webhook && method === 'DELETE') return webhooks.delete(webhook[1]) ? reply(null) : reply('not found', 404);
    if (route === '/alerting/v3/policies' && method === 'POST') { if (options.policyFails) return reply('invalid alert type', 400); const id = `pol-${next++}`; policies.set(id, { id, ...body }); return reply({ id }); }
    if (route === '/alerting/v3/policies' && method === 'GET') return reply([...policies.values()]);
    const policy = route.match(/^\/alerting\/v3\/policies\/(.+)$/);
    if (policy && method === 'GET') return policies.has(policy[1]) ? reply(policies.get(policy[1])) : reply('not found', 404);
    if (policy && method === 'DELETE') return policies.delete(policy[1]) ? reply(null) : reply('not found', 404);
    return reply(`unexpected ${method} ${route}`, 404);
  };
  return { fetch, requests, webhooks, policies };
}

async function harness({ alerts = fakeAlerts(), telegram = fakeTelegram(), token = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-alerts-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const accounts = new AccountService({ store, accountsDir: path.join(root, 'accounts'), cloudflaredHome: path.join(root, 'home'), adapterFor: () => ({}) });
  const certPath = path.join(root, 'cert.pem'); await writeFile(certPath, 'cert');
  const account = store.saveAccount({ label: 'work', accountTag: ACCOUNT_TAG, certPath, source: 'import' });
  if (token) accounts.setAccessToken(account.id, API_TOKEN);
  const manager = new AlertsManager({ store, accounts, resolveAccountId: id => id ?? account.id, clientFor: (t, tag) => new CloudflareAlertsClient({ token: t, accountTag: tag, fetch: alerts.fetch }), telegram: new TelegramClient({ fetch: telegram.fetch }) });
  return { root, db, store, accounts, account, manager, alerts, telegram, dispose: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('builds the Telegram webhook URL and rejects malformed tokens and chats', () => {
  assert.equal(telegramWebhookUrl(BOT, CHAT), `https://api.telegram.org/bot${BOT}/sendMessage?chat_id=${CHAT}`);
  assert.equal(telegramWebhookUrl(BOT, '@my_channel'), `https://api.telegram.org/bot${BOT}/sendMessage?chat_id=%40my_channel`);
  assert.throws(() => telegramWebhookUrl('nope', CHAT), /@BotFather/);
  assert.throws(() => telegramWebhookUrl(BOT, 'x y'), /chat id/);
  assert.equal(maskChat(CHAT), '…7890'); assert.equal(maskChat('@my_channel'), '@my_channel');
});

test('lists the chats that messaged the bot', async () => {
  const telegram = fakeTelegram({ updates: [
    { message: { chat: { id: 42, type: 'private', first_name: 'Khang' } } },
    { message: { chat: { id: 42, type: 'private', first_name: 'Khang' } } },
    { message: { chat: { id: -100, type: 'supergroup', title: 'Ops' } } },
  ] });
  const chats = await new TelegramClient({ fetch: telegram.fetch }).recentChats(BOT);
  assert.deepEqual(chats, [{ id: '42', title: 'Khang', type: 'private' }, { id: '-100', title: 'Ops', type: 'supergroup' }]);
  await assert.rejects(new TelegramClient({ fetch: fakeTelegram({ badToken: true }).fetch }).recentChats(BOT), /rejected the bot token/);
});

test('tests delivery through the exact webhook URL, then creates the destination and the tunnel health alert', async () => {
  const h = await harness();
  const status = await h.manager.setupTelegram(undefined, { botToken: BOT, chatId: CHAT });
  assert.deepEqual([status.enabled, status.channel, status.chat], [true, 'telegram', '…7890']);

  const sent = h.telegram.requests.find(request => request.path.endsWith('/sendMessage'));
  assert.equal(sent.query.chat_id, CHAT, 'chat id rides in the query string, as Cloudflare will send it');
  assert.equal(typeof sent.body.text, 'string'); assert.equal(sent.body.alert_type, 'tunnel_health_event');

  const [webhook] = [...h.alerts.webhooks.values()];
  assert.equal(webhook.url, telegramWebhookUrl(BOT, CHAT));
  const [policy] = [...h.alerts.policies.values()];
  assert.equal(policy.alert_type, 'tunnel_health_event'); assert.equal(policy.enabled, true);
  assert.deepEqual(policy.mechanisms, { webhooks: [{ id: webhook.id }] });

  // Only ids reach the database; the bot token stays in Cloudflare.
  const saved = h.store.getAccount(h.account.id).alerts;
  assert.deepEqual([saved.destinationId, saved.policyId, saved.chatId], [webhook.id, policy.id, CHAT]);
  assert.doesNotMatch(JSON.stringify(h.db.prepare('SELECT * FROM cloudflare_accounts').all()), /AAAAAAAAAA|bot\d/);
  await h.dispose();
});

test('creates nothing in Cloudflare when Telegram would not deliver', async () => {
  const h = await harness({ telegram: fakeTelegram({ unknownChat: true }) });
  await assert.rejects(h.manager.setupTelegram(undefined, { botToken: BOT, chatId: CHAT }), /Send the bot a message first/);
  assert.equal(h.alerts.requests.length, 0);
  assert.equal(h.store.getAccount(h.account.id).alerts, undefined);
  await h.dispose();
});

test('removes the webhook again when the alert cannot be created', async () => {
  const h = await harness({ alerts: fakeAlerts({ policyFails: true }) });
  await assert.rejects(h.manager.setupTelegram(undefined, { botToken: BOT, chatId: CHAT }), /invalid alert type/);
  assert.equal(h.alerts.webhooks.size, 0);
  assert.equal(h.store.getAccount(h.account.id).alerts, undefined);
  await h.dispose();
});

test('replaces earlier alerts, reports delivery, and turns alerts off', async () => {
  const h = await harness({ alerts: fakeAlerts({ lastSuccess: '2026-12-14T10:00:00Z' }) });
  await h.manager.setupTelegram(undefined, { botToken: BOT, chatId: CHAT });
  await h.manager.setupTelegram(undefined, { botToken: BOT, chatId: '42' });
  assert.equal(h.alerts.webhooks.size, 1); assert.equal(h.alerts.policies.size, 1);

  const status = await h.manager.status(undefined, { remote: true });
  assert.deepEqual(status.remote, { policyFound: true, lastSuccess: '2026-12-14T10:00:00Z', lastFailure: undefined });
  assert.equal(status.chat, '42');

  h.alerts.policies.clear();
  assert.equal((await h.manager.status(undefined, { remote: true })).remote.policyFound, false, 'deleted in the dashboard');

  const off = await h.manager.disable();
  assert.equal(off.removed, true); assert.equal(off.enabled, false);
  assert.equal(h.alerts.webhooks.size, 0);
  assert.equal((await h.manager.disable()).removed, false);
  await h.dispose();
});

test('explains the missing token and the missing Notifications permission', async () => {
  const none = await harness({ token: false });
  await assert.rejects(none.manager.setupTelegram(undefined, { botToken: BOT, chatId: CHAT }), /Notifications → Edit.*cftunnel account token set/);
  await none.dispose();
  const h = await harness({ alerts: fakeAlerts({ forbidden: true }) });
  await assert.rejects(h.manager.setupTelegram(undefined, { botToken: BOT, chatId: CHAT }), /add the account permission Notifications → Edit/);
  assert.match(await h.manager.checkToken(h.account.id, API_TOKEN), /Notifications → Edit/);
  await h.dispose();
});

test('saves an account token that covers only alerts and reports what it covers', async () => {
  const h = await harness({ token: false });
  const forbidden = async () => json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403);
  const access = new AccessManager({ store: h.store, accounts: h.accounts, clientFor: (t, tag) => new CloudflareAccessClient({ token: t, accountTag: tag, fetch: forbidden }) });
  const service = new TunnelKitService({ store: h.store, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {}, accounts: h.accounts, access, alerts: h.manager });
  const saved = await service.saveAccountToken(h.account.id, API_TOKEN);
  assert.equal(saved.alerts, 'ready'); assert.match(saved.access, /Access: Apps and Policies Edit/);
  assert.equal(h.accounts.hasAccessToken(h.account.id), true);

  const blocked = new AlertsManager({ store: h.store, accounts: h.accounts, resolveAccountId: id => id, clientFor: (t, tag) => new CloudflareAlertsClient({ token: t, accountTag: tag, fetch: forbidden }) });
  const nothing = new TunnelKitService({ store: h.store, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {}, accounts: h.accounts, access, alerts: blocked });
  h.accounts.clearAccessToken(h.account.id);
  await assert.rejects(nothing.saveAccountToken(h.account.id, API_TOKEN), /none of Cloudflare Access, Notifications or Workers/);
  assert.equal(h.accounts.hasAccessToken(h.account.id), false);
  await h.dispose();
});

test('the local UI reads alert status and turns alerts off, but cannot set them up', async () => {
  const calls = [];
  const service = {
    listProjects: async () => [],
    alertsStatus: async id => { calls.push(['status', id]); return { enabled: true }; },
    disableAlerts: async id => { calls.push(['off', id]); return { removed: true }; },
    setupTelegramAlerts: async () => { calls.push(['setup']); return {}; },
  };
  const server = createServer({ service, sessionToken: 'test-session-token' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-confirmation-token': 'test-session-token' }, body: JSON.stringify(body) });
  try {
    assert.deepEqual(await (await fetch(`${base}/api/accounts/acc/alerts`)).json(), { enabled: true });
    assert.equal((await post('/api/accounts/acc/alerts/off', {})).status, 200);
    assert.equal((await post('/api/accounts/acc/alerts/telegram', { chatId: CHAT })).status, 404);
    assert.deepEqual(calls, [['status', 'acc'], ['off', 'acc']]);
  } finally { server.close(); }
});
