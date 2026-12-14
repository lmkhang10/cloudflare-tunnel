import type { StateStore, SavedTunnel, TunnelNoCache, TunnelOffline } from '../persistence/store.js';
import type { AccountService } from './accounts.js';
import { CloudflareEdgeClient } from '../providers/cloudflare-edge.js';
import { isTcpOrigin } from '../core/tcp-origin.js';
import { normalizeOfflineText, offlineScriptName, offlineWorkerSource, routePattern, summarizeTraffic, type TrafficSummary } from '../core/offline-page.js';

export interface OfflineStatus {
  available: boolean; reason?: string; hostname?: string; enabled: boolean;
  title?: string; message?: string; script?: string; createdAt?: string;
}

export interface NoCacheStatus { available: boolean; reason?: string; hostname?: string; enabled: boolean; createdAt?: string; }

type Feature = 'offline' | 'analytics' | 'cache';
type ClientFactory = (token: string, accountTag: string) => CloudflareEdgeClient;

export const OFFLINE_QUOTA_NOTE = 'Every request to this hostname now runs through a Cloudflare Worker. The Workers Free plan allows 100,000 requests a day per account; past that, visitors see Cloudflare error 1027 until midnight UTC. For a busy site, set the route to "Fail open" in Cloudflare (Workers Routes), or turn the offline page off.';
const MAX_HOURS = 24;

/**
 * Edge features in front of a custom-domain tunnel: an offline page served by a Worker when the tunnel is down,
 * and traffic numbers from the GraphQL Analytics API. Both use the account's saved API token.
 */
export class EdgeManager {
  private readonly store: StateStore; private readonly accounts: AccountService; private readonly clientFor: ClientFactory; private readonly now: () => Date;

  constructor(options: { store: StateStore; accounts: AccountService; clientFor?: ClientFactory; now?: () => Date }) {
    this.store = options.store; this.accounts = options.accounts; this.now = options.now ?? (() => new Date());
    this.clientFor = options.clientFor ?? ((token, accountTag) => new CloudflareEdgeClient({ token, accountTag }));
  }

  /** Whether a token can manage Workers in the account: undefined when it can, else the reason. */
  async checkToken(accountId: string, token: string): Promise<string | undefined> {
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    try { await this.clientFor(token.trim(), account.accountTag).verify(); return undefined; }
    catch (error) { return message(error); }
  }

  /**
   * Read-only probes for each edge feature with this token: Workers (offline page), Cache Rules (no cache) and
   * Analytics (stats). Zone features are tried on the zone of one of the account's custom domains.
   * Each value is undefined when the feature works, else the reason.
   */
  async checkFeatures(accountId: string, token: string): Promise<{ workers?: string; cache?: string; analytics?: string }> {
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    const client = this.clientFor(token.trim(), account.accountTag);
    const workers = await client.verify().then(() => undefined, message);
    const hostname = this.store.listTunnels().find(tunnel => tunnel.accountId === accountId && tunnel.kind === 'named' && tunnel.hostname)?.hostname;
    if (!hostname) { const none = 'Not checked: the account has no custom-domain project yet.'; return { workers, cache: none, analytics: none }; }
    let zoneId: string | undefined;
    try { zoneId = await client.zoneIdFor(hostname); } catch (error) { const reason = message(error); return { workers, cache: reason, analytics: reason }; }
    if (!zoneId) { const reason = `No zone for ${hostname} is visible to this token. Add Zone → Read on it.`; return { workers, cache: reason, analytics: reason }; }
    const now = this.now();
    const [cache, analytics] = await Promise.all([
      client.cacheRuleset(zoneId).then(() => undefined, message),
      client.traffic(zoneId, hostname, new Date(now.getTime() - 3_600_000), now).then(() => undefined, message),
    ]);
    return { workers, cache, analytics };
  }

  offlineStatus(projectId: string): OfflineStatus {
    const tunnel = this.store.getTunnelForProject(projectId);
    const offline = tunnel?.offline;
    const base = { enabled: Boolean(offline), hostname: tunnel?.hostname, title: offline?.title, message: offline?.message, script: offline?.script, createdAt: offline?.createdAt };
    const reason = this.unavailable(tunnel);
    return { ...base, available: !reason, reason };
  }

  /**
   * Uploads the page as a Worker and routes `hostname/*` to it. Running it again updates the text.
   * Refuses to take over a route someone made by hand for the same pattern.
   */
  async enableOffline(projectId: string, input: { title?: unknown; message?: unknown } = {}): Promise<OfflineStatus & { warnings: string[] }> {
    const tunnel = this.requireHttpTunnel(projectId);
    const hostname = tunnel.hostname!;
    const previous = tunnel.offline?.hostname === hostname ? tunnel.offline : undefined;
    const text = normalizeOfflineText(input, previous);
    const { client } = this.context(tunnel.accountId);
    const warnings: string[] = [];
    if (tunnel.offline && !previous) {
      // The hostname changed since the page was set up; take the old route and Worker down first.
      await this.teardown(client, tunnel.offline);
      warnings.push(`Removed the offline page from the old hostname ${tunnel.offline.hostname}.`);
    }
    const zoneId = previous?.zoneId ?? await client.zoneIdFor(hostname);
    if (!zoneId) throw new Error(`No zone for ${hostname} was found in this Cloudflare account. Check that the token has Zone → Read on it.`);
    const script = offlineScriptName(hostname); const pattern = routePattern(hostname);
    const routes = await client.listRoutes(zoneId);
    const taken = routes.find(route => route.pattern.toLowerCase() === pattern && route.script !== script);
    if (taken) throw new Error(`A Worker route for ${pattern} already exists${taken.script ? ` (Worker "${taken.script}")` : ''}. Remove it in Cloudflare (Workers Routes) first, or keep using it instead of the offline page.`);
    const overlap = routes.find(route => route.pattern.toLowerCase() !== pattern && coversHost(route.pattern, hostname));
    try { await client.uploadScript(script, offlineWorkerSource(text)); }
    catch (error) { throw new Error(`Could not upload the offline Worker: ${stepReason(error, 'Workers Scripts → Edit (account)')}`); }
    let route = routes.find(item => item.pattern.toLowerCase() === pattern && item.script === script);
    if (!route) {
      try { route = await client.createRoute(zoneId, pattern, script); }
      catch (error) {
        if (!previous) await client.deleteScript(script).catch(() => undefined);
        throw new Error(`Uploaded the Worker but could not route ${pattern} to it (the Worker was removed again): ${stepReason(error, 'Workers Routes → Edit (zone)')}`);
      }
    }
    if (overlap) warnings.push(`The route ${overlap.pattern}${overlap.script ? ` (Worker "${overlap.script}")` : ''} also matches ${hostname}. Cloudflare picks the most specific route, which is the offline page's.`);
    if (!previous) warnings.push(OFFLINE_QUOTA_NOTE);
    const offline: TunnelOffline = { script, routeId: route.id, zoneId, hostname, ...text, createdAt: previous?.createdAt ?? this.now().toISOString() };
    this.store.setTunnelOffline(tunnel.id, offline);
    return { ...this.offlineStatus(projectId), warnings };
  }

  async disableOffline(projectId: string): Promise<OfflineStatus & { removed: boolean }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.offline) return { ...this.offlineStatus(projectId), removed: false };
    const { client } = this.context(tunnel.accountId);
    await this.teardown(client, tunnel.offline);
    this.store.setTunnelOffline(tunnel.id, undefined);
    return { ...this.offlineStatus(projectId), removed: true };
  }

  /** Read only: whether Cloudflare still routes the hostname to this app's Worker. */
  async remoteCheck(projectId: string): Promise<{ routeFound: boolean; ownScript: boolean; script?: string }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.offline) throw new Error('This project has no offline page.');
    const { client } = this.context(tunnel.accountId);
    const routes = await client.listRoutes(tunnel.offline.zoneId);
    const route = routes.find(item => item.id === tunnel.offline!.routeId) ?? routes.find(item => item.pattern.toLowerCase() === routePattern(tunnel.offline!.hostname));
    return { routeFound: Boolean(route), ownScript: route?.script === tunnel.offline.script, script: route?.script };
  }

  noCacheStatus(projectId: string): NoCacheStatus {
    const tunnel = this.store.getTunnelForProject(projectId);
    const reason = this.unavailable(tunnel, 'cache');
    return { available: !reason, reason, hostname: tunnel?.hostname, enabled: Boolean(tunnel?.noCache), createdAt: tunnel?.noCache?.createdAt };
  }

  /**
   * Adds a Cache Rule so Cloudflare never caches the hostname (handy while developing), then purges what it already
   * cached for it. Appends one rule; other Cache Rules in the zone are left as they are. Safe to run again.
   */
  async enableNoCache(projectId: string, options: { purge?: boolean } = {}): Promise<NoCacheStatus & { warnings: string[] }> {
    const tunnel = this.requireHttpTunnel(projectId, 'cache');
    const hostname = tunnel.hostname!;
    const { client } = this.context(tunnel.accountId, 'cache');
    const warnings: string[] = [];
    if (tunnel.noCache && tunnel.noCache.hostname !== hostname) {
      await client.deleteCacheRule(tunnel.noCache.zoneId, tunnel.noCache.rulesetId, tunnel.noCache.ruleId);
      warnings.push(`Removed the no-cache rule for the old hostname ${tunnel.noCache.hostname}.`);
    }
    const zoneId = await this.zoneFor(client, tunnel);
    const ruleset = await client.cacheRuleset(zoneId);
    const description = noCacheDescription(hostname);
    const saved = tunnel.noCache?.hostname === hostname ? tunnel.noCache : undefined;
    let rule = ruleset?.rules.find(item => saved ? item.id === saved.ruleId : item.description === description && item.expression === hostExpression(hostname));
    let rulesetId = ruleset?.id;
    if (!rule || rule.cache !== false || !rule.enabled) {
      if (rule && rulesetId) await client.deleteCacheRule(zoneId, rulesetId, rule.id);
      try {
        const added = await client.addCacheRule(zoneId, { description, expression: hostExpression(hostname), cache: false }, ruleset);
        rulesetId = added.rulesetId; rule = { id: added.ruleId, description, expression: hostExpression(hostname), action: 'set_cache_settings', cache: false, enabled: true };
      } catch (error) {
        const count = ruleset?.rules.length ?? 0;
        throw new Error(`${message(error)}${count >= 10 ? ` The zone already has ${count} Cache Rules; the Free plan allows 10. Remove one in Cloudflare (Caching → Cache Rules) first.` : ''}`);
      }
    }
    if (options.purge !== false) {
      try { await client.purgeHosts(zoneId, [hostname]); }
      catch (error) { warnings.push(`New requests skip the cache, but files already cached were not purged: ${message(error)}`); }
    }
    warnings.push('Browsers can still keep their own copies; reload with the cache disabled (DevTools) if a file looks old.');
    const noCache: TunnelNoCache = { zoneId, rulesetId: rulesetId!, ruleId: rule.id, hostname, createdAt: saved?.createdAt ?? this.now().toISOString() };
    this.store.setTunnelNoCache(tunnel.id, noCache);
    return { ...this.noCacheStatus(projectId), warnings };
  }

  async disableNoCache(projectId: string): Promise<NoCacheStatus & { removed: boolean }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.noCache) return { ...this.noCacheStatus(projectId), removed: false };
    const { client } = this.context(tunnel.accountId, 'cache');
    await client.deleteCacheRule(tunnel.noCache.zoneId, tunnel.noCache.rulesetId, tunnel.noCache.ruleId);
    this.store.setTunnelNoCache(tunnel.id, undefined);
    return { ...this.noCacheStatus(projectId), removed: true };
  }

  /** Read only: whether the zone still has the no-cache rule, unchanged. */
  async noCacheCheck(projectId: string): Promise<{ ruleFound: boolean; bypass: boolean }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.noCache) throw new Error('This project has no no-cache rule.');
    const { client } = this.context(tunnel.accountId, 'cache');
    const ruleset = await client.cacheRuleset(tunnel.noCache.zoneId);
    const rule = ruleset?.rules.find(item => item.id === tunnel.noCache!.ruleId);
    return { ruleFound: Boolean(rule), bypass: Boolean(rule && rule.cache === false && rule.enabled && rule.expression === hostExpression(tunnel.noCache.hostname)) };
  }

  /** Moves the offline page and the no-cache rule after the hostname changed. Returns warnings instead of failing the edit. */
  async followHostname(projectId: string): Promise<string | undefined> {
    const tunnel = this.store.getTunnelForProject(projectId);
    const warnings: string[] = [];
    if (tunnel?.offline && tunnel.offline.hostname !== tunnel.hostname) {
      try {
        const reason = this.unavailable(tunnel);
        if (reason) { await this.disableOffline(projectId); warnings.push(`The offline page for ${tunnel.offline.hostname} was removed: ${reason}`); }
        else await this.enableOffline(projectId, { title: tunnel.offline.title, message: tunnel.offline.message });
      } catch (error) { warnings.push(`The offline page did not move to ${tunnel.hostname}: ${message(error)} Run \`cftunnel offline on\` again.`); }
    }
    if (tunnel?.noCache && tunnel.noCache.hostname !== tunnel.hostname) {
      try {
        const reason = this.unavailable(tunnel, 'cache');
        if (reason) { await this.disableNoCache(projectId); warnings.push(`The no-cache rule for ${tunnel.noCache.hostname} was removed: ${reason}`); }
        else await this.enableNoCache(projectId);
      } catch (error) { warnings.push(`The no-cache rule did not move to ${tunnel.hostname}: ${message(error)} Run \`cftunnel cache off\` and \`cftunnel cache on\` again.`); }
    }
    return warnings.length ? warnings.join(' ') : undefined;
  }

  /** Called when a project is deleted. Returns a warning when something could not be removed from Cloudflare. */
  async removeForProject(projectId: string): Promise<string | undefined> {
    const tunnel = this.store.getTunnelForProject(projectId);
    const warnings: string[] = [];
    if (tunnel?.offline) {
      try { await this.disableOffline(projectId); }
      catch (error) { warnings.push(`The offline page for ${tunnel.offline.hostname} was kept: ${message(error)} Delete the Worker "${tunnel.offline.script}" and its route in Cloudflare.`); }
    }
    if (tunnel?.noCache) {
      try { await this.disableNoCache(projectId); }
      catch (error) { warnings.push(`The no-cache rule for ${tunnel.noCache.hostname} was kept: ${message(error)} Delete "${noCacheDescription(tunnel.noCache.hostname)}" in Caching → Cache Rules.`); }
    }
    return warnings.length ? warnings.join(' ') : undefined;
  }

  /** Requests to the project's hostname over the last `hours` (1 to 24), from Cloudflare's edge. */
  async traffic(projectId: string, hours: unknown = 24): Promise<TrafficSummary> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.hostname) throw new Error('Traffic numbers are available for custom-domain projects. Quick Tunnels are not in your Cloudflare zone.');
    const span = Number(hours);
    if (!Number.isInteger(span) || span < 1 || span > MAX_HOURS) throw new Error(`Hours must be a whole number from 1 to ${MAX_HOURS}.`);
    const { client } = this.context(tunnel.accountId, 'analytics');
    const zoneId = await this.zoneFor(client, tunnel);
    // Analytics lag a few minutes behind; a window ending now still includes everything that has arrived.
    const until = this.now(); const since = new Date(until.getTime() - span * 3_600_000);
    // The breakdowns are extra: if Cloudflare refuses one of their fields, the totals are still worth showing.
    const [result, details] = await Promise.all([
      client.traffic(zoneId, tunnel.hostname, since, until),
      client.trafficDetails(zoneId, tunnel.hostname, since, until).catch(() => undefined),
    ]);
    return summarizeTraffic({ hostname: tunnel.hostname, since, until, ...result, details });
  }

  private async teardown(client: CloudflareEdgeClient, offline: TunnelOffline): Promise<void> {
    await client.deleteRoute(offline.zoneId, offline.routeId);
    await client.deleteScript(offline.script);
  }

  /** The zone that holds the hostname, reusing one already found for it. */
  private async zoneFor(client: CloudflareEdgeClient, tunnel: SavedTunnel): Promise<string> {
    const known = [tunnel.offline, tunnel.noCache].find(item => item?.hostname === tunnel.hostname)?.zoneId;
    const zoneId = known ?? await client.zoneIdFor(tunnel.hostname!);
    if (!zoneId) throw new Error(`No zone for ${tunnel.hostname} was found in this Cloudflare account. Check that the token has Zone → Read on it.`);
    return zoneId;
  }

  private unavailable(tunnel: SavedTunnel | undefined, feature: 'offline' | 'cache' = 'offline'): string | undefined {
    const name = feature === 'cache' ? 'No cache' : 'The offline page';
    if (tunnel?.kind !== 'named' || !tunnel.hostname) return `${name} works for custom-domain projects. Quick Tunnels are not in your Cloudflare zone.`;
    if (isTcpOrigin(tunnel.localUrl)) return `${name} is for websites. SSH, RDP and TCP hostnames are not served over HTTP.`;
    if (!tunnel.accountId) return 'This project is not linked to a saved Cloudflare account.';
    const account = this.store.getAccount(tunnel.accountId);
    if (!this.accounts.hasAccessToken(account.id)) return `Save an API token for ${account.label} first: cftunnel account token set ${account.id}`;
    return undefined;
  }

  private requireHttpTunnel(projectId: string, feature: 'offline' | 'cache' = 'offline'): SavedTunnel {
    const tunnel = this.store.getTunnelForProject(projectId);
    const reason = this.unavailable(tunnel, feature);
    if (reason) throw new Error(reason);
    return tunnel!;
  }

  private context(accountId: string | undefined, feature: Feature = 'offline') {
    if (!accountId) throw new Error('This project is not linked to a saved Cloudflare account.');
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    const token = this.accounts.accessToken(account.id);
    if (!token) throw new Error(feature === 'cache'
      ? `No cache needs an API token for ${account.label} with Cache Rules → Edit and Zone → Read (Cache Purge → Purge also clears what is cached). Run \`cftunnel account token set ${account.id}\`.`
      : feature === 'analytics'
      ? `Traffic numbers need an API token for ${account.label} with Zone → Read and Analytics → Read. Run \`cftunnel account token set ${account.id}\`.`
      : `The offline page needs an API token for ${account.label} with Workers Scripts → Edit, Workers Routes → Edit and Zone → Read. Run \`cftunnel account token set ${account.id}\`.`);
    return { account, client: this.clientFor(token, account.accountTag) };
  }
}

/** Whether a Workers route pattern such as `*.example.com/*` or `example.com/*` matches every path on `hostname`. */
export function coversHost(pattern: string, hostname: string): boolean {
  const [hostPart, ...rest] = pattern.toLowerCase().replace(/^https?:\/\//, '').split('/');
  const pathPart = rest.join('/');
  if (pathPart !== '*') return false;
  const host = hostname.toLowerCase();
  if (hostPart === host) return true;
  if (hostPart.startsWith('*.')) return host.endsWith(hostPart.slice(1));
  if (hostPart.startsWith('*')) return host.endsWith(hostPart.slice(1));
  return false;
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function hostExpression(hostname: string): string { return `(http.host eq ${JSON.stringify(hostname.toLowerCase())})`; }
export function noCacheDescription(hostname: string): string { return `cftunnel: no cache for ${hostname.toLowerCase()}`; }

/** A permission error names the one permission this step needs; anything else is passed through. */
function stepReason(error: unknown, permission: string): string {
  const forbidden = typeof (error as any)?.forbidden === 'boolean' ? (error as any).forbidden : false;
  const status = (error as any)?.status;
  return forbidden || status === 403 ? `the API token lacks ${permission}. Edit the token in Cloudflare and add it.` : message(error);
}
