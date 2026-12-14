/**
 * Non-HTTP origins a custom-domain tunnel can carry. Visitors reach them with `cloudflared access tcp` (or
 * `cftunnel connect`), which needs no Spectrum and works on the Free plan. Quick Tunnels carry HTTP only.
 */
export const TCP_SCHEMES: Record<string, number | undefined> = { 'tcp:': undefined, 'ssh:': 22, 'rdp:': 3389, 'smb:': 445 };

export function isTcpOrigin(localUrl: string | undefined): boolean {
  try { return Boolean(localUrl) && new URL(localUrl!).protocol in TCP_SCHEMES; } catch { return false; }
}

/** The origin port, using the protocol's well-known port when the URL has none. */
export function originPort(localUrl: string): number | undefined {
  const url = new URL(localUrl);
  if (url.port) return Number(url.port);
  if (url.protocol === 'http:') return 80;
  if (url.protocol === 'https:') return 443;
  return TCP_SCHEMES[url.protocol];
}

/** How to use a local port opened by `cftunnel connect`, by protocol. */
export function clientHint(scheme: string, localPort: number): string {
  if (scheme === 'ssh:') return `ssh -p ${localPort} USER@127.0.0.1`;
  if (scheme === 'rdp:') return `Open your Remote Desktop client and connect to 127.0.0.1:${localPort}`;
  if (scheme === 'smb:') return `Connect to smb://127.0.0.1:${localPort}`;
  return `Point your client at 127.0.0.1:${localPort}`;
}

/** The command a visitor runs to reach a TCP hostname. */
export function connectCommand(hostname: string): string { return `cftunnel connect ${hostname}`; }

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/i;

/**
 * `cloudflared access tcp` arguments that open 127.0.0.1:`localPort` to `hostname`. A service token in
 * TUNNEL_SERVICE_TOKEN_ID / TUNNEL_SERVICE_TOKEN_SECRET is picked up by cloudflared itself, so it never appears in argv.
 */
export function accessTcpArgs(hostname: string, localPort: number): string[] {
  const host = hostname.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '');
  if (!HOSTNAME.test(host)) throw new Error(`"${hostname}" is not a hostname. Use the custom domain of the TCP project, such as ssh.example.com.`);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('--port must be a number from 1 to 65535.');
  return ['access', 'tcp', '--hostname', host, '--url', `127.0.0.1:${localPort}`];
}

/** An ~/.ssh/config entry so plain `ssh HOST` goes through Cloudflare without a separate command. */
export function sshConfigSnippet(hostname: string, executable = 'cloudflared'): string {
  const host = accessTcpArgs(hostname, 22)[3];
  return `Host ${host}\n  ProxyCommand ${executable} access ssh --hostname %h\n`;
}
