import type { StateStore, SavedTunnel, TunnelOffline } from '../persistence/store.js';
import type { AccountService } from './accounts.js';
import { CloudflareEdgeClient } from '../providers/cloudflare-edge.js';
import { isTcpOrigin } from '../core/tcp-origin.js';
import { normalizeOfflineText, offlineScriptName, offlineWorkerSource, routePattern, summarizeTraffic, type TrafficSummary } from '../core/offline-page.js';

export interface OfflineStatus {
  available: boolean; reason?: string; hostname?: string; enabled: boolean;
  title?: string; message?: string; script?: string; createdAt?: string;
}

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
    await client.uploadScript(script, offlineWorkerSource(text));
    let route = routes.find(item => item.pattern.toLowerCase() === pattern && item.script === script);
    if (!route) {
      try { route = await client.createRoute(zoneId, pattern, script); }
      catch (error) { if (!previous) await client.deleteScript(script).catch(() => undefined); throw error; }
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

  /** Moves the page after the hostname changed. Returns a warning instead of failing the edit. */
  async followHostname(projectId: string): Promise<string | undefined> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.offline || tunnel.offline.hostname === tunnel.hostname) return undefined;
    try {
      if (this.unavailable(tunnel)) { await this.disableOffline(projectId); return `The offline page for ${tunnel.offline.hostname} was removed: ${this.unavailable(tunnel)}`; }
      await this.enableOffline(projectId, { title: tunnel.offline.title, message: tunnel.offline.message });
      return undefined;
    } catch (error) { return `The offline page did not move to ${tunnel.hostname}: ${message(error)} Run \`cftunnel offline on\` again.`; }
  }

  /** Called when a project is deleted. Returns a warning when the Worker or route could not be removed. */
  async removeForProject(projectId: string): Promise<string | undefined> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.offline) return undefined;
    try { await this.disableOffline(projectId); return undefined; }
    catch (error) { return `The offline page for ${tunnel.offline.hostname} was kept: ${message(error)} Delete the Worker "${tunnel.offline.script}" and its route in Cloudflare.`; }
  }

  /** Requests to the project's hostname over the last `hours` (1 to 24), from Cloudflare's edge. */
  async traffic(projectId: string, hours: unknown = 24): Promise<TrafficSummary> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.hostname) throw new Error('Traffic numbers are available for custom-domain projects. Quick Tunnels are not in your Cloudflare zone.');
    const span = Number(hours);
    if (!Number.isInteger(span) || span < 1 || span > MAX_HOURS) throw new Error(`Hours must be a whole number from 1 to ${MAX_HOURS}.`);
    const { client } = this.context(tunnel.accountId, 'analytics');
    const zoneId = tunnel.offline?.hostname === tunnel.hostname ? tunnel.offline.zoneId : await client.zoneIdFor(tunnel.hostname);
    if (!zoneId) throw new Error(`No zone for ${tunnel.hostname} was found in this Cloudflare account. Check that the token has Zone → Read on it.`);
    // Analytics lag a few minutes behind; a window ending now still includes everything that has arrived.
    const until = this.now(); const since = new Date(until.getTime() - span * 3_600_000);
    const result = await client.traffic(zoneId, tunnel.hostname, since, until);
    return summarizeTraffic({ hostname: tunnel.hostname, since, until, ...result });
  }

  private async teardown(client: CloudflareEdgeClient, offline: TunnelOffline): Promise<void> {
    await client.deleteRoute(offline.zoneId, offline.routeId);
    await client.deleteScript(offline.script);
  }

  private unavailable(tunnel: SavedTunnel | undefined): string | undefined {
    if (tunnel?.kind !== 'named' || !tunnel.hostname) return 'The offline page works for custom-domain projects. Quick Tunnels get a new address each time.';
    if (isTcpOrigin(tunnel.localUrl)) return 'The offline page is for websites. SSH, RDP and TCP hostnames are not served over HTTP.';
    if (!tunnel.accountId) return 'This project is not linked to a saved Cloudflare account.';
    const account = this.store.getAccount(tunnel.accountId);
    if (!this.accounts.hasAccessToken(account.id)) return `Save an API token for ${account.label} first: cftunnel account token set ${account.id}`;
    return undefined;
  }

  private requireHttpTunnel(projectId: string): SavedTunnel {
    const tunnel = this.store.getTunnelForProject(projectId);
    const reason = this.unavailable(tunnel);
    if (reason) throw new Error(reason);
    return tunnel!;
  }

  private context(accountId: string | undefined, feature: 'offline' | 'analytics' = 'offline') {
    if (!accountId) throw new Error('This project is not linked to a saved Cloudflare account.');
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    const token = this.accounts.accessToken(account.id);
    if (!token) throw new Error(feature === 'analytics'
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
