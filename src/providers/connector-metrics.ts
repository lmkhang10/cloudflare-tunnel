import net from 'node:net';

/**
 * cloudflared's local metrics server (`--metrics 127.0.0.1:PORT`) reports whether the connector
 * holds a connection to Cloudflare (`/ready`) and the Quick Tunnel hostname (`/quicktunnel`).
 */
export interface ReadyState { state: 'connected' | 'connecting' | 'unreachable'; connections: number; }

/** A free loopback port. The kit assigns one per connector so each can be read on its own. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No free port.')));
    });
  });
}

export async function metricsAddress(): Promise<string> { return `127.0.0.1:${await freePort()}`; }

async function getJson(address: string, pathname: string, timeoutMs: number): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://${address}${pathname}`, { signal: AbortSignal.timeout(timeoutMs) });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

/** `/ready` answers 200 only while at least one connection to the Cloudflare edge is registered. */
export async function readReady(address: string | undefined, timeoutMs = 800): Promise<ReadyState> {
  if (!address) return { state: 'unreachable', connections: 0 };
  try {
    const { status, body } = await getJson(address, '/ready', timeoutMs);
    const connections = Number(body?.readyConnections) || 0;
    return { state: status === 200 && connections > 0 ? 'connected' : 'connecting', connections };
  } catch { return { state: 'unreachable', connections: 0 }; }
}

export async function readQuickTunnelHostname(address: string | undefined, timeoutMs = 800): Promise<string | undefined> {
  if (!address) return undefined;
  try {
    const { body } = await getJson(address, '/quicktunnel', timeoutMs);
    return typeof body?.hostname === 'string' && /^[a-z0-9-]+\.trycloudflare\.com$/i.test(body.hostname) ? body.hostname.toLowerCase() : undefined;
  } catch { return undefined; }
}

/** The connector id of the cloudflared behind `address` (`/diag/tunnel`, cloudflared 2024.12 and later). */
export async function readConnectorId(address: string | undefined, timeoutMs = 800): Promise<string | undefined> {
  if (!address) return undefined;
  try { const { body } = await getJson(address, '/diag/tunnel', timeoutMs); return typeof body?.connectorID === 'string' ? body.connectorID : undefined; }
  catch { return undefined; }
}

/** Polls `/ready` until connected, the deadline passes, or `stop()` says the process is gone. */
export async function waitForReady(address: string | undefined, options: { timeoutMs?: number; intervalMs?: number; stop?: () => boolean } = {}): Promise<ReadyState> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  let last: ReadyState = { state: 'unreachable', connections: 0 };
  while (address && Date.now() < deadline && !options.stop?.()) {
    last = await readReady(address);
    if (last.state === 'connected') return last;
    await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 300));
  }
  return last;
}
