import path from 'node:path';
import { realpathSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { domainToASCII } from 'node:url';
import type { TunnelConfig, ValidationIssue, ValidationResult } from './types.js';

function issue(code: string, reason: string, fix: string, field?: string): ValidationIssue { return { code, reason, fix, field }; }
function safeOrigin(url: URL, input: TunnelConfig): ValidationIssue | undefined {
  if (url.username || url.password) return issue('INPUT_UNSAFE_ORIGIN', 'localUrl must not contain username or password information.', 'Remove credentials from the URL and configure authentication in the local application.', 'localUrl');
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === 'localhost' || hostname === '[::1]' || (hostname.startsWith('127.') && isIPv4(hostname));
  if (loopback) return undefined;
  if (input.allowPrivateNetwork || input.allowPublicOrigin) return undefined;
  return issue('INPUT_UNSAFE_ORIGIN', 'Only loopback origins are allowed by default.', 'Use localhost or 127.0.0.1, or explicitly enable the reviewed advanced network option.', 'localUrl');
}
function inside(root: string, candidate: string): boolean {
  try { const r = realpathSync(root); const c = realpathSync(path.dirname(candidate)); return c === r || c.startsWith(r + path.sep); } catch { return path.resolve(candidate).startsWith(path.resolve(root) + path.sep); }
}
export function validateTunnelConfig(input: TunnelConfig): ValidationResult {
  const issues: ValidationIssue[] = [];
  let url: URL | undefined;
  try {
    url = new URL(input.localUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('invalid protocol');
    const unsafe = safeOrigin(url, input); if (unsafe) issues.push(unsafe);
  } catch { issues.push(issue('INPUT_INVALID_URL', 'localUrl must be an http or https URL.', 'Use a value such as http://127.0.0.1:8000.', 'localUrl')); }
  if (!['custom', 'laravel'].includes(input.profile)) issues.push(issue('INPUT_INVALID_PROFILE', 'Unknown project profile.', 'Choose custom or laravel.', 'profile'));
  if (input.operation === 'create' && !input.tunnelName) issues.push(issue('INPUT_TUNNEL_NAME_REQUIRED', 'Named tunnels require a tunnel name.', 'Use lowercase letters, numbers, and hyphens.', 'tunnelName'));
  if (input.operation === 'create' && !input.hostname) issues.push(issue('INPUT_HOSTNAME_REQUIRED', 'Named tunnels require a public hostname.', 'Use a hostname from a domain already managed by Cloudflare, such as dev.example.com.', 'hostname'));
  if (input.tunnelName && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.tunnelName)) issues.push(issue('INPUT_INVALID_TUNNEL_NAME', 'Tunnel name is not DNS-safe.', 'Use 1-63 lowercase letters, numbers, or hyphens.', 'tunnelName'));
  const asciiHostname = input.hostname ? domainToASCII(input.hostname.trim().toLowerCase()) : '';
  const publicHostname = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/i;
  if (input.hostname && (!publicHostname.test(asciiHostname) || isIPv4(asciiHostname) || asciiHostname.endsWith('.localhost'))) {
    issues.push(issue('INPUT_INVALID_HOSTNAME', 'Hostname is not a valid public DNS hostname.', 'Use a fully qualified hostname such as tunnel.example.com, without a scheme, path, wildcard, or IP address.', 'hostname'));
  }
  const root = path.resolve(input.projectRoot ?? process.cwd());
  if (input.configPath && !inside(root, path.resolve(root, input.configPath))) issues.push(issue('PATH_OUTSIDE_PROJECT', 'Config path escapes the project root.', 'Choose a path inside projectRoot.', 'configPath'));
  const normalized = { ...input, localUrl: url?.toString().replace(/\/$/, '') ?? input.localUrl, hostname: asciiHostname || input.hostname, projectRoot: root };
  return { ok: issues.length === 0, issues, normalized: issues.length === 0 ? normalized : undefined };
}
