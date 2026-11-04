import dns from 'node:dns';
import type { OriginIssue } from './origin-check.js';

export type LocalDnsState = 'ok' | 'stale-cache' | 'not-published' | 'unknown';
export interface LocalDnsResult { state: LocalDnsState; hostname: string; checkedAt: string; issue?: OriginIssue; }
type Address = { address: string; family: number };

const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

async function systemLookup(hostname: string): Promise<Address[]> {
  try { return await dns.promises.lookup(hostname, { all: true }); } catch { return []; }
}

/** Asks public resolvers directly, so the answer skips this machine's DNS cache. Throws when the resolvers cannot be reached. */
async function publicLookup(hostname: string, timeoutMs: number): Promise<Address[]> {
  const resolver = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 }); resolver.setServers(PUBLIC_RESOLVERS);
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  const missing = (result: PromiseSettledResult<string[]>) => result.status === 'rejected' && ['ENOTFOUND', 'ENODATA'].includes((result.reason as any)?.code);
  const failed = [v4, v6].find(result => result.status === 'rejected' && !missing(result));
  if (failed && v4.status === 'rejected' && v6.status === 'rejected') throw (failed as PromiseRejectedResult).reason;
  return [...(v4.status === 'fulfilled' ? v4.value.map(address => ({ address, family: 4 })) : []), ...(v6.status === 'fulfilled' ? v6.value.map(address => ({ address, family: 6 })) : [])];
}

/**
 * Compares what this machine resolves for the hostname with what public DNS says.
 * When the record is public but the machine finds no usable address, the OS cached an answer from before
 * the record existed (macOS keeps a "not found" for up to the zone's negative TTL, 30 minutes on Cloudflare).
 */
export async function checkLocalDns(hostname: string, options: { lookup?: (hostname: string) => Promise<Address[]>; resolvePublic?: (hostname: string) => Promise<Address[]>; timeoutMs?: number } = {}): Promise<LocalDnsResult> {
  const lookup = options.lookup ?? systemLookup;
  const resolvePublic = options.resolvePublic ?? (name => publicLookup(name, options.timeoutMs ?? 3_000));
  const checkedAt = new Date().toISOString();
  let published: Address[];
  try { published = await resolvePublic(hostname); } catch { return { state: 'unknown', hostname, checkedAt }; }
  if (!published.length) return { state: 'not-published', hostname, checkedAt, issue: { code: 'DNS_NOT_PUBLISHED', reason: `Public DNS does not have a record for ${hostname} yet.`, fix: 'Wait a minute, then check again. If it stays missing, use Retry setup to route the hostname again.' } };
  const local = await lookup(hostname);
  // A machine without IPv6 cannot use AAAA-only answers, which is what a cached IPv4 "not found" leaves behind.
  const usable = published.some(item => item.family === 4) ? local.some(item => item.family === 4) : local.length > 0;
  if (usable) return { state: 'ok', hostname, checkedAt };
  return { state: 'stale-cache', hostname, checkedAt, issue: { code: 'LOCAL_DNS_STALE', reason: `This computer cannot resolve ${hostname} yet, although the tunnel and public DNS are working.`, fix: 'It remembered a "not found" answer from before the record existed. Clear the DNS cache, or wait up to 30 minutes. Browsers keep their own cache too: restart the browser, or in Chrome open chrome://net-internals/#dns and clear the host cache.' } };
}
