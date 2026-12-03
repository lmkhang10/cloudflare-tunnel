import dns from 'node:dns';
import type { OriginIssue } from './origin-check.js';

export type LocalDnsState = 'ok' | 'stale-cache' | 'not-published' | 'unknown';
export interface LocalDnsResult { state: LocalDnsState; hostname: string; checkedAt: string; issue?: OriginIssue; }
type Address = { address: string; family: number };

const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === dns.NOTFOUND || code === dns.NODATA;
}

/** Asks public resolvers directly, so the answer skips this machine's DNS cache. Throws when the resolvers cannot be reached. */
async function publicLookup(hostname: string, timeoutMs: number): Promise<Address[]> {
  const resolver = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 }); resolver.setServers(PUBLIC_RESOLVERS);
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  const addresses = [
    ...(v4.status === 'fulfilled' ? v4.value.map(address => ({ address, family: 4 })) : []),
    ...(v6.status === 'fulfilled' ? v6.value.map(address => ({ address, family: 6 })) : []),
  ];
  if (!addresses.length) {
    for (const result of [v4, v6]) {
      if (result.status === 'rejected' && !isMissing(result.reason)) throw result.reason;
    }
  }
  return addresses;
}

/** Checks the system resolver first and uses public DNS to diagnose a missing local address. */
export async function checkLocalDns(hostname: string, options: { lookup?: (hostname: string) => Promise<Address[]>; resolvePublic?: (hostname: string) => Promise<Address[]>; timeoutMs?: number } = {}): Promise<LocalDnsResult> {
  const lookup = options.lookup ?? (name => dns.promises.lookup(name, { all: true }));
  const resolvePublic = options.resolvePublic ?? (name => publicLookup(name, options.timeoutMs ?? 3_000));
  const result = (state: LocalDnsState, issue?: OriginIssue): LocalDnsResult => ({ state, hostname, checkedAt: new Date().toISOString(), ...(issue ? { issue } : {}) });
  try {
    if ((await lookup(hostname)).some(({ family }) => family === 4 || family === 6)) return result('ok');
  } catch (error) {
    if (!isMissing(error)) return result('unknown');
  }

  let published: Address[];
  try { published = await resolvePublic(hostname); } catch { return result('unknown'); }
  if (!published.length) return result('not-published', {
    code: 'DNS_NOT_PUBLISHED',
    reason: `The public resolver returned no address for ${hostname}.`,
    fix: 'Wait a few minutes and check again. If the address is still missing, verify the hostname’s DNS route in Cloudflare.',
  });
  return result('stale-cache', {
    code: 'LOCAL_DNS_STALE',
    reason: `Public DNS returned an address for ${hostname}, but this computer could not resolve it.`,
    fix: 'Your system or network DNS may still be caching an earlier answer. Clear the DNS cache and check again in a few minutes. Restart the browser if it still fails there.',
  });
}
