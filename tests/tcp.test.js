import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StateStore, TunnelKitService, accessTcpArgs, checkOrigin, clientHint, isTcpOrigin, namedTunnelConfig, openStateDatabase, originPort, sshConfigSnippet, validateTunnelConfig } from '../dist/index.js';

const named = localUrl => validateTunnelConfig({ profile: 'custom', operation: 'create', localUrl, tunnelName: 'box', hostname: 'ssh.example.com', projectRoot: tmpdir() });

test('custom domains accept TCP origins; Quick Tunnels do not', () => {
  for (const url of ['ssh://127.0.0.1:22', 'ssh://localhost', 'rdp://127.0.0.1:3389', 'tcp://127.0.0.1:5432', 'smb://127.0.0.1']) assert.equal(named(url).ok, true, url);
  assert.equal(named('ssh://127.0.0.1:22').normalized.localUrl, 'ssh://127.0.0.1:22');
  assert.equal(named('tcp://127.0.0.1').issues[0].code, 'INPUT_TCP_PORT_REQUIRED');
  assert.equal(named('ssh://127.0.0.1:22/home').issues[0].code, 'INPUT_INVALID_URL');
  assert.equal(named('ssh://10.0.0.5:22').issues[0].code, 'INPUT_UNSAFE_ORIGIN', 'other hosts still need the private-network opt-in');
  assert.equal(named('ftp://127.0.0.1:21').issues[0].code, 'INPUT_INVALID_URL');
  const quick = validateTunnelConfig({ profile: 'custom', operation: 'quick', localUrl: 'ssh://127.0.0.1:22', projectRoot: tmpdir() });
  assert.equal(quick.issues[0].code, 'INPUT_TCP_NEEDS_DOMAIN');
});

test('knows TCP origins and their default ports', () => {
  assert.equal(isTcpOrigin('ssh://127.0.0.1'), true); assert.equal(isTcpOrigin('http://127.0.0.1'), false); assert.equal(isTcpOrigin(undefined), false); assert.equal(isTcpOrigin('not a url'), false);
  assert.deepEqual(['ssh://h', 'rdp://h', 'smb://h', 'tcp://h:5432', 'https://h', 'http://h:3000'].map(originPort), [22, 3389, 445, 5432, 443, 3000]);
  assert.equal(clientHint('ssh:', 2222), 'ssh -p 2222 USER@127.0.0.1');
});

test('writes a TCP ingress rule without HTTP origin options', () => {
  const config = namedTunnelConfig({ uuid: 'u', credentialsPath: '/c.json', hostname: 'ssh.example.com', localUrl: 'ssh://127.0.0.1:22', origin: { httpHostHeader: 'x', noTLSVerify: true } });
  assert.match(config, /service: "ssh:\/\/127\.0\.0\.1:22"/);
  assert.doesNotMatch(config, /originRequest/);
  assert.match(config, /- service: http_status:404/);
});

test('checks a TCP origin by connecting, not with HTTP', async () => {
  let fetched = false; const fetchImpl = async () => { fetched = true; throw new Error('no'); };
  assert.deepEqual(await checkOrigin('ssh://127.0.0.1:22', { fetchImpl, connectImpl: async () => true }), { reachable: true });
  const down = await checkOrigin('ssh://127.0.0.1:22', { fetchImpl, connectImpl: async () => false });
  assert.equal(down.reachable, false); assert.match(down.error.reason, /Nothing accepts connections/);
  assert.equal(fetched, false);
});

test('builds cloudflared access arguments and an ssh config entry', () => {
  assert.deepEqual(accessTcpArgs('SSH.example.com', 2222), ['access', 'tcp', '--hostname', 'ssh.example.com', '--url', '127.0.0.1:2222']);
  assert.deepEqual(accessTcpArgs('ssh://ssh.example.com:22/', 2222).slice(2, 4), ['--hostname', 'ssh.example.com']);
  assert.throws(() => accessTcpArgs('-oProxyCommand=x', 2222), /not a hostname/);
  assert.throws(() => accessTcpArgs('ssh.example.com', 0), /--port/);
  assert.equal(sshConfigSnippet('ssh.example.com', '/opt/homebrew/bin/cloudflared'), 'Host ssh.example.com\n  ProxyCommand /opt/homebrew/bin/cloudflared access ssh --hostname %h\n');
});

test('lists a running TCP project with its connect command instead of a web URL', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-tcp-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'box', path: root, profile: 'custom' });
  store.saveTunnel({ projectId: project.id, kind: 'named', name: 'box', uuid: '44444444-4444-4444-8444-444444444444', hostname: 'ssh.example.com', localUrl: 'ssh://127.0.0.1:22' });
  store.saveSession({ projectId: project.id, processKey: 'named:x', state: 'running' });
  const service = new TunnelKitService({ store, supervisor: { status: () => ({ state: 'running', logs: '' }) }, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {} });
  const [row] = await service.listProjects();
  assert.deepEqual([row.transport, row.connect, row.publicUrl], ['ssh', 'cftunnel connect ssh.example.com', undefined]);
  db.close(); await rm(root, { recursive: true, force: true });
});
