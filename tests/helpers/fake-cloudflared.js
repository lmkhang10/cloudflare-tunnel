import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

const raw = process.argv.slice(2);
const scenario = process.env.FAKE_CLOUDFLARED_SCENARIO ?? 'success';
if (process.env.FAKE_CLOUDFLARED_RECORD) {
  appendFileSync(process.env.FAKE_CLOUDFLARED_RECORD, `${JSON.stringify(raw)}\n`);
}

// Normalize `tunnel [global flags] <subcommand>` so scenarios match on the subcommand only.
const options = {};
const args = [];
for (let index = 0; index < raw.length; index++) {
  const value = raw[index];
  if (['--origincert', '--protocol', '--loglevel', '--config', '--credentials-file', '--output', '--url', '--metrics', '--http-host-header', '--origin-server-name'].includes(value)) { options[value.slice(2)] = raw[++index]; continue; }
  if (value === '--allowed-mail') { (options['allowed-mail'] ??= []).push(raw[++index]); continue; }
  if (value === '--no-autoupdate' || value === '--overwrite-dns' || value === '--no-tls-verify') { options[value.slice(2)] = true; continue; }
  args.push(value);
}
const command = args.join(' ');
const fakeCert = account => `-----BEGIN ARGO TUNNEL TOKEN-----\n${Buffer.from(JSON.stringify({ zoneID: 'b'.repeat(32), accountID: account, apiToken: 'fake-api-token-value' })).toString('base64')}\n-----END ARGO TUNNEL TOKEN-----\n`;

const QUICK_HOST = 'bulletin-tribe-catalog-pleasure.trycloudflare.com';
// Running connectors answer on --metrics like cloudflared: /ready (200 once connected) and /quicktunnel.
function serveMetrics({ ready = true, hostname = '' } = {}) {
  if (!options.metrics) return;
  const [host, port] = options.metrics.split(':');
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/ready') { res.statusCode = ready ? 200 : 503; return res.end(JSON.stringify({ status: res.statusCode, readyConnections: ready ? 4 : 0, connectorId: 'fake' })); }
    if (req.url === '/quicktunnel') return res.end(JSON.stringify({ hostname }));
    res.statusCode = 404; res.end('{}');
  });
  server.listen(Number(port), host);
}

if (scenario === 'quick-running') {
  serveMetrics({ hostname: QUICK_HOST });
  console.log('INF Requesting new quick Tunnel on trycloudflare.com...');
  setTimeout(() => console.log('INF + https://bulletin-tribe-catalog-pleasure.trycloudflare.com'), 30);
  setInterval(() => console.log('DBG connector heartbeat'), 1000);
} else if (scenario === 'quick-metrics-only') {
  // The URL is only available from the metrics server, as when the log line format changes.
  serveMetrics({ hostname: QUICK_HOST });
  setInterval(() => console.log('DBG connector heartbeat'), 1000);
} else if (scenario === 'connector-running' || scenario === 'connector-unready') {
  serveMetrics({ ready: scenario === 'connector-running' });
  console.log('INF Registered tunnel connection');
  setInterval(() => console.log('DBG connector heartbeat'), 1000);
} else if (scenario === 'connector-crash') {
  console.log('INF Registered tunnel connection');
  setTimeout(() => process.exit(1), 50);
} else if (args[0] === '--version') {
  console.log(`cloudflared version ${process.env.FAKE_CLOUDFLARED_VERSION ?? '2026.8.0'}`);
} else if (args[0] === 'tunnel' && args[1] === 'cleanup') {
  console.log(`Cleaned up connections for ${args[2]}`);
} else if (args[0] === 'tunnel' && args[1] === 'diag') {
  writeFileSync(path.join(process.cwd(), 'cloudflared-diag-2026-12-14T00-00-00Z.zip'), 'zip');
  console.log('Diagnostic file written: cloudflared-diag-2026-12-14T00-00-00Z.zip');
} else if (scenario === 'auth-stale' && command === 'tunnel list') {
  console.error('Unable to authenticate origin certificate: token is invalid or revoked');
  process.exitCode = 1;
} else if (scenario === 'auth-missing' && command === 'tunnel list') {
  console.error('Cannot determine default origin certificate path. No file cert.pem in [~/.cloudflared ~/.cloudflare-warp]');
  process.exitCode = 1;
} else if (command === 'tunnel list') {
  console.log(JSON.stringify([{ id: '11111111-1111-4111-8111-111111111111', name: 'shop-local', createdAt: '2026-08-29T00:00:00Z', connections: [] }]));
} else if (args[0] === 'tunnel' && args[1] === 'create') {
  const file = options['credentials-file'] ?? '/tmp/11111111-1111-4111-8111-111111111111.json';
  if (options['credentials-file']) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ AccountTag: 'a'.repeat(32), TunnelID: '11111111-1111-4111-8111-111111111111' })); }
  console.log(`Tunnel credentials written to ${file}. cloudflared chose this file based on where your origin certificate was found.`);
  console.log(`Created tunnel ${args.at(-1)} with id 11111111-1111-4111-8111-111111111111`);
} else if (command === 'tunnel login') {
  console.log('Please open the following URL and log in with your Cloudflare account:\n\nhttps://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Ffake\n');
  if (scenario === 'login-fails') { console.error('Failed to write the certificate.'); process.exitCode = 1; }
  else {
    const dir = path.join(process.env.HOME, '.cloudflared');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'cert.pem'), fakeCert(process.env.FAKE_CERT_ACCOUNT ?? 'c'.repeat(32)));
    console.log('You have successfully logged in.');
  }
} else if (args[0] === 'tunnel' && args[1] === 'ingress' && args[2] === 'validate') {
  console.log(`Validating rules from ${options.config}`);
} else if (scenario === 'dns-exists' && args[1] === 'route' && !raw.includes('--overwrite-dns')) {
  console.error('Failed to add route: code: 1003, reason: Failed to create record dev.example.com with err An A, AAAA, or CNAME record with that host already exists.');
  process.exitCode = 1;
} else if (args[0] === 'tunnel' && args[1] === 'route' && args[2] === 'dns') {
  console.log(`Added CNAME ${args[4]}`);
} else if (args[0] === 'tunnel' && args[1] === 'info') {
  console.log(JSON.stringify({ id: args[2], connections: [{ id: 'connector-1' }] }));
} else {
  console.error(`Unsupported fake command: ${raw.join(' ')}`);
  process.exitCode = 2;
}
