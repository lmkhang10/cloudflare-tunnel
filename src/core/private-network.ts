import { isIPv4, isIPv6 } from 'node:net';

/**
 * Private network routes: a CIDR sent through a custom-domain tunnel, so devices enrolled in the account's
 * Zero Trust organization with the WARP client can reach those IPs (Free plan, up to 50 users).
 */
export interface NetworkRoute { id: string; network: string; tunnelId?: string; vnetId?: string; comment?: string; createdAt?: string; }

type Range = { family: 4 | 6; bits: bigint; prefix: number };

function ipv4Bits(address: string): bigint { return address.split('.').reduce((total, part) => (total << 8n) | BigInt(Number(part)), 0n); }
function ipv6Bits(address: string): bigint {
  let text = address;
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) { const value = ipv4Bits(v4[1]); text = text.slice(0, -v4[1].length) + `${(value >> 16n).toString(16)}:${(value & 0xffffn).toString(16)}`; }
  const [head, tail = ''] = text.split('::');
  const left = head ? head.split(':') : []; const right = text.includes('::') && tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return groups.reduce((total, group) => (total << 16n) | BigInt(parseInt(group || '0', 16)), 0n);
}
function width(family: 4 | 6): number { return family === 4 ? 32 : 128; }
function mask(range: Range): bigint { const size = width(range.family); return range.prefix === 0 ? 0n : ((1n << BigInt(size)) - 1n) ^ ((1n << BigInt(size - range.prefix)) - 1n); }
function format(range: Range): string {
  if (range.family === 4) return `${[24n, 16n, 8n, 0n].map(shift => Number((range.bits >> shift) & 255n)).join('.')}/${range.prefix}`;
  const groups = Array.from({ length: 8 }, (_, index) => ((range.bits >> BigInt((7 - index) * 16)) & 0xffffn).toString(16));
  let best = -1, bestLength = 0;
  for (let start = 0; start < 8; start++) { let end = start; while (end < 8 && groups[end] === '0') end++; if (end - start > bestLength && end - start > 1) { best = start; bestLength = end - start; } }
  const text = best < 0 ? groups.join(':') : `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLength).join(':')}`;
  return `${text}/${range.prefix}`;
}

function parse(cidr: string): Range | undefined {
  const [address, prefixText, extra] = cidr.trim().split('/');
  if (extra !== undefined || !prefixText || !/^\d{1,3}$/.test(prefixText)) return undefined;
  const family = isIPv4(address) ? 4 : isIPv6(address) && !address.includes('%') ? 6 : undefined;
  if (!family) return undefined;
  const prefix = Number(prefixText);
  if (prefix > width(family)) return undefined;
  const range: Range = { family, bits: family === 4 ? ipv4Bits(address) : ipv6Bits(address), prefix };
  return { ...range, bits: range.bits & mask(range) };
}

function contains(outer: Range, inner: Range): boolean { return outer.family === inner.family && outer.prefix <= inner.prefix && (inner.bits & mask(outer)) === outer.bits; }
function overlaps(a: Range, b: Range): boolean { return contains(a, b) || contains(b, a); }
const ranges = (list: string[]) => list.map(item => parse(item)!);

const PRIVATE = ranges(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7']);
const NEVER = ranges(['127.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4', '0.0.0.0/8', '::1/128', 'fe80::/10', 'ff00::/8']);
/** Ranges the WARP client leaves out of the tunnel by default (Split Tunnels, Exclude mode). */
export const WARP_DEFAULT_EXCLUDES = ['10.0.0.0/8', '100.64.0.0/10', '172.16.0.0/12', '192.168.0.0/16', 'fd00::/8'];

/** Normalizes a CIDR (host bits cleared) and refuses ranges that cannot or should not go through a tunnel. */
export function normalizeRouteCidr(cidr: string, options: { allowPublic?: boolean } = {}): string {
  const range = parse(cidr);
  if (!range) throw new Error(`"${cidr}" is not a network in CIDR form. Use a value such as 192.168.1.0/24 or 10.0.0.5/32.`);
  if (NEVER.some(blocked => overlaps(blocked, range))) throw new Error(`${format(range)} includes loopback, link-local or multicast addresses, which WARP never sends through a tunnel.`);
  const minimum = range.family === 4 ? 8 : 32;
  if (range.prefix < minimum) throw new Error(`${format(range)} is too wide. Route /${minimum} or narrower, such as the subnet the services are on.`);
  if (!PRIVATE.some(item => contains(item, range)) && !options.allowPublic) throw new Error(`${format(range)} is not a private range (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7). Pass --allow-public only if you mean to send that public range through this computer.`);
  return format(range);
}

/** The default WARP excludes a route overlaps; those must be removed from Split Tunnels before WARP clients can use it. */
export function warpExcludeOverlaps(cidr: string): string[] {
  const range = parse(cidr); if (!range) return [];
  return WARP_DEFAULT_EXCLUDES.filter(item => overlaps(parse(item)!, range));
}

/** Reads `cloudflared tunnel route ip show --output json`, whose field names have varied between versions. */
export function parseRoutes(json: string): NetworkRoute[] {
  const rows = JSON.parse(json || '[]');
  if (!Array.isArray(rows)) return [];
  return rows.map((row: any) => ({ id: String(row.id ?? row.ID ?? ''), network: String(row.network ?? row.Network ?? ''), tunnelId: row.tunnel_id ?? row.tunnelID ?? row.TunnelID, vnetId: row.virtual_network_id ?? row.virtualNetworkID ?? row.VNetID, comment: row.comment ?? row.Comment ?? undefined, createdAt: row.created_at ?? row.CreatedAt }))
    .filter(route => route.id && route.network);
}

/** A private hostname sent through a tunnel to WARP clients (Zero Trust → Networks → Routes → Hostname routes). */
export interface HostnameRoute { id: string; hostname: string; tunnelId: string; tunnelName?: string; comment: string; createdAt?: string; }
/** WARP client settings that decide whether a hostname route can work on a device. */
export interface WarpProfile {
  fallbackDomains: string[]; exclude?: string[]; include?: string[];
  /** The account's initial resolved IP ranges; `custom` when the IPv4 one was changed from Cloudflare's default. */
  initialIps?: { v4: string; v6?: string; custom: boolean };
}
/**
 * Gateway answers a hostname route with an address from these ranges ("initial resolved IPs"). Since 2026-08-11
 * the default is public space that WARP always sends through the tunnel; before, it was 100.80.0.0/16, inside the
 * CGNAT range that Split Tunnels excludes by default. Only the IPv4 range can be changed, per account.
 */
export const GATEWAY_INITIAL_IPS = '172.64.128.0/20';
export const GATEWAY_INITIAL_IPS_V6 = '2606:4700:cf1:4000::/64';

/** Whether a route target names a host rather than an IP range: it has a letter outside an IPv6 address. */
export function isRouteHostname(value: string): boolean { return !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim()) && !value.includes(':') && !value.includes('/') && /[a-z_]/i.test(value); }

export function normalizeRouteHostname(value: string): string {
  const hostname = value.trim().toLowerCase().replace(/\.$/, '');
  if (hostname.includes('*')) throw new Error('Hostname routes take one name, such as nas.home.example; wildcards are not supported here.');
  const labels = hostname.split('.');
  if (hostname.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label))) throw new Error(`${value} is not a hostname. Use a name with a dot, such as nas.office.internal.`);
  return hostname;
}

/** The Local Domain Fallback suffix that keeps a hostname off Gateway, if any. */
export function fallbackSuffix(hostname: string, domains: string[]): string | undefined {
  return domains.map(domain => domain.toLowerCase().replace(/^\.|\.$/g, '')).find(domain => hostname === domain || hostname.endsWith(`.${domain}`));
}

/** What keeps a hostname route from working on devices that use this WARP profile. */
export function hostnameRouteWarnings(hostname: string, profile: WarpProfile): string[] {
  const warnings: string[] = [];
  const suffix = fallbackSuffix(hostname, profile.fallbackDomains);
  if (suffix) warnings.push(`".${suffix}" is in Local Domain Fallback, so WARP devices look up ${hostname} on their own network instead of asking Gateway, and the route is never used. Remove "${suffix}" there (Zero Trust → Team & Resources → Devices → Device profiles → Local Domain Fallback), or use a name outside it.`);
  // Cloudflare's default range goes through WARP whatever Split Tunnels says; a custom range has to be routed.
  const initial = profile.initialIps ?? { v4: GATEWAY_INITIAL_IPS, custom: false };
  const gateway = parse(initial.v4);
  if (!initial.custom || !gateway) return warnings;
  if (profile.include) {
    if (!profile.include.some(item => { const range = parse(item); return range && contains(range, gateway); })) warnings.push(`Split Tunnels is in Include mode without ${initial.v4}, the account's custom range for hostname routes. Add it, or Gateway's answers for ${hostname} never reach the tunnel.`);
  } else {
    const blocking = (profile.exclude ?? []).filter(item => { const range = parse(item); return range && overlaps(range, gateway); });
    if (blocking.length) warnings.push(`Split Tunnels leaves ${blocking.join(', ')} out of WARP, which covers ${initial.v4}, the account's custom range for hostname routes. Remove ${blocking.join(', ')} from the Exclude list (adding back the parts you still want excluded), or set the range back to Cloudflare's default ${GATEWAY_INITIAL_IPS}.`);
  }
  return warnings;
}
