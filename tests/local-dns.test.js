import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLocalDns, flushDnsCache, manualFlushCommand, TunnelKitService } from '../dist/index.js';
import { dashboardPage } from '../dist/ui/page.js';

const v4 = address => ({ address, family: 4 });
const v6 = address => ({ address, family: 6 });

test('reports a stale cache when public DNS has the record but this computer does not', async () => {
  const result = await checkLocalDns('app.example.com', { resolvePublic: async () => [v4('104.21.19.138')], lookup: async () => [] });
  assert.equal(result.state, 'stale-cache');
  assert.equal(result.issue.code, 'LOCAL_DNS_STALE');
});

test('treats an IPv6-only local answer as stale when the record has IPv4 addresses', async () => {
  const result = await checkLocalDns('app.example.com', { resolvePublic: async () => [v4('104.21.19.138'), v6('2606:4700::1')], lookup: async () => [v6('2606:4700::1')] });
  assert.equal(result.state, 'stale-cache');
});

test('passes when this computer resolves the hostname', async () => {
  const result = await checkLocalDns('app.example.com', { resolvePublic: async () => [v4('104.21.19.138')], lookup: async () => [v4('104.21.19.138')] });
  assert.deepEqual([result.state, result.issue], ['ok', undefined]);
});

test('separates a missing public record from an unreachable resolver', async () => {
  assert.equal((await checkLocalDns('app.example.com', { resolvePublic: async () => [], lookup: async () => [] })).state, 'not-published');
  assert.equal((await checkLocalDns('app.example.com', { resolvePublic: async () => { throw new Error('ETIMEOUT'); }, lookup: async () => [] })).state, 'unknown');
});

test('clears the macOS cache through the system password dialog', async () => {
  const calls = [];
  const result = await flushDnsCache({ platform: 'darwin', run: async (executable, args) => { calls.push([executable, ...args]); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; } });
  assert.equal(result.flushed, true);
  assert.equal(calls[0][0], 'osascript');
  assert.match(calls[0][2], /dscacheutil -flushcache; killall -HUP mDNSResponder.*with administrator privileges/);
});

test('reports a cancelled password dialog and unsupported systems with a manual command', async () => {
  await assert.rejects(flushDnsCache({ platform: 'darwin', run: async () => ({ exitCode: 1, stdout: '', stderr: 'execution error: User canceled. (-128)', signal: null, timedOut: false }) }), { code: 'DNS_FLUSH_CANCELLED' });
  await assert.rejects(flushDnsCache({ platform: 'linux' }), { code: 'DNS_FLUSH_UNSUPPORTED' });
  assert.equal(manualFlushCommand('darwin'), 'sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder');
});

function namedService({ dnsCheck, dnsFlush }) {
  const project = { id: 'p1', displayName: 'Shop', path: process.cwd() };
  const tunnel = { kind: 'named', hostname: 'shop.example.com', uuid: 'u1' };
  return new TunnelKitService({
    store: { listProjects: () => [project], getTunnelForProject: () => tunnel, getLatestSession: () => ({ processKey: 'named:u1' }), listAccounts: () => [], getProject: () => project },
    supervisor: { status: () => ({ state: 'running', logs: '' }) },
    namedWorkflow: { retry: async () => ({ state: 'succeeded', projectId: 'p1' }) }, quickWorkflow: {}, cloudflare: {}, dnsCheck, dnsFlush,
  });
}

test('warns on the project after a start leaves a stale cache, and clears the warning after a flush', async () => {
  let cached = true;
  const service = namedService({
    dnsCheck: async hostname => cached ? { state: 'stale-cache', hostname, issue: { code: 'LOCAL_DNS_STALE', reason: 'stale', fix: 'flush' } } : { state: 'ok', hostname },
    dnsFlush: async () => { cached = false; return { flushed: true, detail: 'cleared' }; },
  });
  const started = await service.start('p1');
  assert.equal(started.localDns.state, 'stale-cache');
  assert.equal((await service.listProjects())[0].dnsWarning.code, 'LOCAL_DNS_STALE');
  const flushed = await service.flushDnsCache();
  assert.deepEqual(flushed.warnings, []);
  assert.equal((await service.listProjects())[0].dnsWarning, undefined);
});

test('the dashboard offers to clear the DNS cache', () => {
  const html = dashboardPage();
  assert.match(html, /data-action="dns-flush"/);
  assert.match(html, /\/api\/dns\/flush/);
  assert.match(html, /data-dns-check/);
});
