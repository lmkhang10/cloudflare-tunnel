import type { StateStore, SavedTunnel, TunnelNoCache, TunnelOffline, TunnelWaf } from '../persistence/store.js';
import { DEFAULT_LOGIN_PATHS, LOGIN_LIMIT_DESCRIPTION, LOGIN_LIMIT_PERIOD, PROTECTION_DESCRIPTION, loginLimitRule, normalizeCountries, normalizeLoginPaths, normalizeLoginRequests, protectionExpression } from '../core/waf.js';
import { EdgeApiError, type ZoneInfo, type ZoneRule, type ZoneRuleInput } from '../providers/cloudflare-edge.js';
import { lookup } from 'node:dns/promises';
import { GATEWAY_INITIAL_IPS, hostnameRouteWarnings, normalizeRouteHostname, type HostnameRoute } from '../core/private-network.js';
import { WORKERS_FREE_DAILY_REQUESTS, ruleUsage, ruleWarnings, workersWarning, zoneLimits, type RuleUsage } from '../core/quota.js';

export interface QuotaProject { projectId: string; name: string; hostname: string; access: boolean; offline: boolean; noCache: boolean; waf: boolean; }
export interface QuotaZone {
  zoneId: string; name: string; plan?: string; planName?: string;
  customRules: RuleUsage & { error?: string }; rateLimitRules: RuleUsage & { error?: string }; cacheRules: RuleUsage & { error?: string };
  projects: QuotaProject[]; warnings: string[];
}
export interface QuotaAccount {
  accountId: string; label: string; error?: string;
  /** Worker requests since midnight UTC, against the Workers Free daily limit. */
  workers?: { requests: number; limit: number; resetsAt: string; scripts: Array<{ name: string; requests: number }> } | { error: string };
  zones: QuotaZone[];
  /** Projects whose zone could not be found or read. */
  projects: QuotaProject[]; warnings: string[];
}
export interface QuotaReport { checkedAt: string; accounts: QuotaAccount[]; }
export type WafRuleState = 'ok' | 'missing' | 'changed' | 'not-used';
import type { AccountService } from './accounts.js';
import { CloudflareEdgeClient } from '../providers/cloudflare-edge.js';
import { isTcpOrigin } from '../core/tcp-origin.js';
import { normalizeOfflineText, offlineScriptName, offlineWorkerSource, routePattern, summarizeTraffic, type TrafficSummary } from '../core/offline-page.js';

export interface OfflineStatus {
  available: boolean; reason?: string; hostname?: string; enabled: boolean;
  title?: string; message?: string; script?: string; createdAt?: string;
}

export interface WafStatus {
  available: boolean; reason?: string; hostname?: string; enabled: boolean;
  blockScanners: boolean; countries: string[]; loginLimit?: { paths: string[]; requests: number };
  /** Other hostnames in the same zone that the login limit also covers, because Free rate limits cannot match a hostname. */
  loginLimitAlsoCovers: string[];
  updatedAt?: string;
}
export interface WafInput { blockScanners?: unknown; countries?: unknown; loginLimit?: { paths?: unknown; requests?: unknown } | null | false; }

export interface NoCacheStatus { available: boolean; reason?: string; hostname?: string; enabled: boolean; createdAt?: string; }

type Feature = 'offline' | 'analytics' | 'cache' | 'waf' | 'routes';
type ClientFactory = (token: string, accountTag: string) => CloudflareEdgeClient;

export const OFFLINE_QUOTA_NOTE = 'Every request to this hostname now runs through a Cloudflare Worker. The Workers Free plan allows 100,000 requests a day per account; past that, visitors see Cloudflare error 1027 until midnight UTC. For a busy site, set the route to "Fail open" in Cloudflare (Workers Routes), or turn the offline page off.';
const MAX_HOURS = 24;

/**
 * Edge features in front of a custom-domain tunnel: an offline page served by a Worker when the tunnel is down,
 * and traffic numbers from the GraphQL Analytics API. Both use the account's saved API token.
 */
export class EdgeManager {
  private readonly store: StateStore; private readonly accounts: AccountService; private readonly clientFor: ClientFactory; private readonly now: () => Date;

  private readonly resolves: (hostname: string) => Promise<boolean>;

  constructor(options: { store: StateStore; accounts: AccountService; clientFor?: ClientFactory; now?: () => Date; resolves?: (hostname: string) => Promise<boolean> }) {
    this.store = options.store; this.accounts = options.accounts; this.now = options.now ?? (() => new Date());
    this.resolves = options.resolves ?? (hostname => lookup(hostname).then(() => true, () => false));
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
  async checkFeatures(accountId: string, token: string): Promise<{ workers?: string; cache?: string; analytics?: string; waf?: string }> {
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    const client = this.clientFor(token.trim(), account.accountTag);
    const workers = await client.verify().then(() => undefined, message);
    const hostname = this.store.listTunnels().find(tunnel => tunnel.accountId === accountId && tunnel.kind === 'named' && tunnel.hostname)?.hostname;
    if (!hostname) { const none = 'Not checked: the account has no custom-domain project yet.'; return { workers, cache: none, analytics: none, waf: none }; }
    let zoneId: string | undefined;
    try { zoneId = await client.zoneIdFor(hostname); } catch (error) { const reason = message(error); return { workers, cache: reason, analytics: reason, waf: reason }; }
    if (!zoneId) { const reason = `No zone for ${hostname} is visible to this token. Add Zone → Read on it.`; return { workers, cache: reason, analytics: reason, waf: reason }; }
    const now = this.now();
    const [cache, analytics, waf] = await Promise.all([
      client.cacheRuleset(zoneId).then(() => undefined, message),
      client.traffic(zoneId, hostname, new Date(now.getTime() - 3_600_000), now).then(() => undefined, message),
      client.phaseRuleset(zoneId, 'http_request_firewall_custom').then(() => undefined, message),
    ]);
    return { workers, cache, analytics, waf };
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
    if (tunnel?.waf && tunnel.waf.hostname !== tunnel.hostname) {
      try {
        const reason = this.unavailable(tunnel, 'waf');
        if (reason) { await this.disableWaf(projectId); warnings.push(`The WAF rules for ${tunnel.waf.hostname} were removed: ${reason}`); }
        else await this.setWaf(projectId, { blockScanners: tunnel.waf.blockScanners, countries: tunnel.waf.countries ?? [], loginLimit: tunnel.waf.loginLimit ?? null });
      } catch (error) { warnings.push(`The WAF rules did not move to ${tunnel.hostname}: ${message(error)} Run \`cftunnel waf status\` and set them again.`); }
    }
    return warnings.length ? warnings.join(' ') : undefined;
  }

  wafStatus(projectId: string): WafStatus {
    const tunnel = this.store.getTunnelForProject(projectId);
    const reason = this.unavailable(tunnel, 'waf');
    const waf = tunnel?.waf;
    const covers = tunnel?.hostname
      ? this.store.listTunnels().filter(other => other.id !== tunnel.id && other.kind === 'named' && other.hostname && other.accountId === tunnel.accountId && zoneSuffix(other.hostname) === zoneSuffix(tunnel.hostname!)).map(other => other.hostname!)
      : [];
    return {
      available: !reason, reason, hostname: tunnel?.hostname, enabled: Boolean(waf),
      blockScanners: Boolean(waf?.blockScanners), countries: waf?.countries ?? [], loginLimit: waf?.loginLimit,
      loginLimitAlsoCovers: covers.sort(), updatedAt: waf?.updatedAt,
    };
  }

  /**
   * Changes a project's WAF presets, then rebuilds the zone's shared rules. Fields left out keep their value;
   * `countries: []` or `loginLimit: null` turns that preset off. On failure the saved settings are put back.
   */
  async setWaf(projectId: string, input: WafInput): Promise<WafStatus & { warnings: string[] }> {
    const tunnel = this.requireHttpTunnel(projectId, 'waf');
    const { client } = this.context(tunnel.accountId, 'waf');
    const current = tunnel.waf;
    const blockScanners = input.blockScanners === undefined ? Boolean(current?.blockScanners) : input.blockScanners === true || input.blockScanners === 'true' || input.blockScanners === 'on';
    const countries = input.countries === undefined ? current?.countries ?? [] : normalizeCountries(input.countries);
    const loginLimit = input.loginLimit === undefined ? current?.loginLimit
      : input.loginLimit ? { paths: normalizeLoginPaths(input.loginLimit.paths ?? current?.loginLimit?.paths ?? DEFAULT_LOGIN_PATHS), requests: normalizeLoginRequests(input.loginLimit.requests ?? current?.loginLimit?.requests) } : undefined;
    const zoneId = await this.zoneFor(client, tunnel);
    const next: TunnelWaf | undefined = blockScanners || countries.length || loginLimit
      ? { zoneId, hostname: tunnel.hostname!, blockScanners, countries: countries.length ? countries : undefined, loginLimit, updatedAt: this.now().toISOString() } : undefined;
    const previous = tunnel.waf;
    this.store.setTunnelWaf(tunnel.id, next);
    try {
      // A hostname that moved to another zone leaves its old zone's rules behind; rebuild that zone too.
      if (previous && previous.zoneId !== zoneId) await this.syncZone(client, previous.zoneId);
      await this.syncZone(client, zoneId);
    } catch (error) {
      this.store.setTunnelWaf(tunnel.id, previous);
      throw error;
    }
    const status = this.wafStatus(projectId);
    const warnings: string[] = [];
    if (loginLimit && status.loginLimitAlsoCovers.length) warnings.push(`The login limit also applies to ${loginLimit.paths.join(', ')} on ${status.loginLimitAlsoCovers.join(', ')}: Cloudflare's Free rate limiting rule cannot match one hostname.`);
    return { ...status, warnings };
  }

  async disableWaf(projectId: string): Promise<WafStatus & { removed: boolean }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.waf) return { ...this.wafStatus(projectId), removed: false };
    const { client } = this.context(tunnel.accountId, 'waf');
    const previous = tunnel.waf;
    this.store.setTunnelWaf(tunnel.id, undefined);
    try { await this.syncZone(client, previous.zoneId); }
    catch (error) { this.store.setTunnelWaf(tunnel.id, previous); throw error; }
    return { ...this.wafStatus(projectId), removed: true };
  }

  /** Whether the zone's shared rules still match what the saved settings ask for. Read only. */
  async wafCheck(projectId: string): Promise<{ protection: WafRuleState; loginLimit: WafRuleState }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.waf) throw new Error('This project has no WAF settings.');
    const { client } = this.context(tunnel.accountId, 'waf');
    const wanted = this.zoneRules(tunnel.waf.zoneId);
    const [custom, rate] = await Promise.all([client.phaseRuleset(tunnel.waf.zoneId, 'http_request_firewall_custom'), client.phaseRuleset(tunnel.waf.zoneId, 'http_ratelimit')]);
    const state = (want: ZoneRuleInput | undefined, rules: ZoneRule[] | undefined, usedHere: boolean): WafRuleState => {
      if (!usedHere || !want) return 'not-used';
      const rule = rules?.find(item => item.description === want.description);
      if (!rule) return 'missing';
      const same = rule.enabled && rule.action === want.action && rule.expression === want.expression && (!want.ratelimit || rule.ratelimit?.requestsPerPeriod === want.ratelimit.requests_per_period);
      return same ? 'ok' : 'changed';
    };
    const usesProtection = tunnel.waf.blockScanners || Boolean(tunnel.waf.countries?.length);
    return { protection: state(wanted.protection, custom?.rules, usesProtection), loginLimit: state(wanted.loginLimit, rate?.rules, Boolean(tunnel.waf.loginLimit)) };
  }

  /** Rebuilds the zone's rules from the saved settings without changing them. Doctor's repair button calls this. */
  async repairWaf(projectId: string): Promise<WafStatus & { warnings: string[] }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.waf) throw new Error('This project has no WAF settings.');
    const { client } = this.context(tunnel.accountId, 'waf');
    await this.syncZone(client, tunnel.waf.zoneId);
    return { ...this.wafStatus(projectId), warnings: [] };
  }

  /** The two shared rules a zone should have, from every project's saved settings in that zone. */
  private zoneRules(zoneId: string): { protection?: ZoneRuleInput; loginLimit?: ZoneRuleInput } {
    const entries = this.store.listTunnels().filter(tunnel => tunnel.waf?.zoneId === zoneId && tunnel.waf.hostname === tunnel.hostname).map(tunnel => tunnel.waf!);
    const expression = protectionExpression(entries.map(waf => ({ hostname: waf.hostname, blockScanners: waf.blockScanners, countries: waf.countries })));
    const limit = loginLimitRule(entries.filter(waf => waf.loginLimit).map(waf => ({ hostname: waf.hostname, ...waf.loginLimit! })));
    return {
      protection: expression ? { description: PROTECTION_DESCRIPTION, expression, action: 'block', enabled: true } : undefined,
      loginLimit: limit ? { description: LOGIN_LIMIT_DESCRIPTION, expression: limit.expression, action: 'block', enabled: true, ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: LOGIN_LIMIT_PERIOD, requests_per_period: limit.requests, mitigation_timeout: LOGIN_LIMIT_PERIOD } } : undefined,
    };
  }

  /** Makes the zone's two cftunnel rules match the saved settings: add, update in place, or delete. Other rules are never touched. */
  private async syncZone(client: CloudflareEdgeClient, zoneId: string): Promise<void> {
    const wanted = this.zoneRules(zoneId);
    const phases = [['http_request_firewall_custom', wanted.protection, PROTECTION_DESCRIPTION], ['http_ratelimit', wanted.loginLimit, LOGIN_LIMIT_DESCRIPTION]] as const;
    for (const [phase, want, description] of phases) {
      const ruleset = await client.phaseRuleset(zoneId, phase);
      const ours = ruleset?.rules.filter(rule => rule.description === description) ?? [];
      if (want && ours[0]) await client.updatePhaseRule(zoneId, ruleset!.id, ours[0].id, want);
      else if (want) await client.addPhaseRule(zoneId, phase, want, ruleset);
      // Duplicates from an interrupted earlier run, and rules no project needs any more, are removed.
      for (const extra of want ? ours.slice(1) : ours) await client.deletePhaseRule(zoneId, ruleset!.id, extra.id);
    }
  }

  /**
   * What cftunnel's edge features use of each Cloudflare limit, per account and zone: WAF and Cache Rules per zone,
   * and Worker requests today per account. Read only. Accounts without a token are listed with the reason.
   */
  async quota(): Promise<QuotaReport> {
    const tunnels = this.store.listTunnels().filter(tunnel => tunnel.kind === 'named' && tunnel.hostname && tunnel.accountId);
    const projects = new Map(this.store.listProjects().map(project => [project.id, project]));
    const now = this.now(); const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const resetsAt = new Date(dayStart.getTime() + 86_400_000).toISOString();
    const accounts = await Promise.all(this.store.listAccounts().filter(account => tunnels.some(tunnel => tunnel.accountId === account.id)).map(async account => {
      const own = tunnels.filter(tunnel => tunnel.accountId === account.id);
      const projectRow = (tunnel: SavedTunnel): QuotaProject => ({
        projectId: tunnel.projectId, name: projects.get(tunnel.projectId)?.displayName ?? tunnel.name ?? tunnel.projectId, hostname: tunnel.hostname!,
        access: Boolean(tunnel.access), offline: Boolean(tunnel.offline), noCache: Boolean(tunnel.noCache), waf: Boolean(tunnel.waf),
      });
      const token = account.accountTag ? this.accounts.accessToken(account.id) : undefined;
      if (!account.accountTag || !token) {
        return { accountId: account.id, label: account.label, error: account.accountTag ? `No API token saved. Run \`cftunnel account token set ${account.id}\` to see its limits.` : 'Sign in to this account again: its certificate has no account id.', zones: [], projects: own.map(projectRow), warnings: [] } as QuotaAccount;
      }
      const client = this.clientFor(token, account.accountTag);
      // Group hostnames by zone, asking Cloudflare once per zone.
      const zones: Array<{ info: ZoneInfo; tunnels: SavedTunnel[] }> = []; const unknown: SavedTunnel[] = []; let lookupError: string | undefined;
      for (const tunnel of own) {
        const host = tunnel.hostname!.toLowerCase();
        const known = zones.find(zone => host === zone.info.name || host.endsWith(`.${zone.info.name}`));
        if (known) { known.tunnels.push(tunnel); continue; }
        const info = await client.findZone(host).catch(error => { lookupError = message(error); return undefined; });
        if (info) zones.push({ info, tunnels: [tunnel] }); else unknown.push(tunnel);
      }
      const workers = await client.workersUsage(dayStart).then(usage => ({ ...usage, limit: WORKERS_FREE_DAILY_REQUESTS, resetsAt }), error => ({ error: message(error) }));
      const zoneRows: QuotaZone[] = await Promise.all(zones.map(async ({ info, tunnels: members }) => {
        const limits = zoneLimits(info.plan);
        const [custom, rate, cache] = await Promise.allSettled([client.phaseRuleset(info.id, 'http_request_firewall_custom'), client.phaseRuleset(info.id, 'http_ratelimit'), client.cacheRuleset(info.id)]);
        const usage = (result: PromiseSettledResult<{ rules: Array<{ description: string }> } | undefined>, limit?: number) => result.status === 'fulfilled' ? ruleUsage(result.value?.rules, limit) : { error: message(result.reason), used: 0, ours: 0, limit };
        const row = {
          zoneId: info.id, name: info.name, plan: info.plan, planName: info.planName,
          customRules: usage(custom, limits.customRules), rateLimitRules: usage(rate, limits.rateLimitRules), cacheRules: usage(cache, limits.cacheRules),
          projects: members.map(projectRow).sort((x, y) => x.hostname.localeCompare(y.hostname)), warnings: [] as string[],
        };
        row.warnings = ruleWarnings(info.name, row);
        return row;
      }));
      const warnings = [lookupError && `Could not find the zone of ${unknown.map(tunnel => tunnel.hostname).join(', ')}: ${lookupError}`, !lookupError && unknown.length && `No zone in this account holds ${unknown.map(tunnel => tunnel.hostname).join(', ')}.`, 'requests' in workers && workersWarning(workers.requests)].filter(Boolean) as string[];
      return { accountId: account.id, label: account.label, workers, zones: zoneRows, projects: unknown.map(projectRow), warnings } as QuotaAccount;
    }));
    return { checkedAt: now.toISOString(), accounts };
  }

  /** Worker requests today for each account that has an offline page, with a warning near the free limit. */
  async workersWarnings(): Promise<Array<{ accountId: string; label: string; warning?: string }>> {
    const accountIds = [...new Set(this.store.listTunnels().filter(tunnel => tunnel.offline && tunnel.accountId).map(tunnel => tunnel.accountId!))];
    const now = this.now(); const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    return Promise.all(accountIds.map(async accountId => {
      const { account, client } = this.context(accountId, 'offline');
      const usage = await client.workersUsage(dayStart);
      return { accountId, label: account.label, warning: workersWarning(usage.requests) };
    }));
  }

  /** Private hostnames sent through the project's tunnel to WARP clients. */
  async hostnameRoutes(projectId: string): Promise<HostnameRoute[]> {
    const tunnel = this.routeTunnel(projectId);
    return this.context(tunnel.accountId, 'routes').client.hostnameRoutes(tunnel.uuid!);
  }

  /**
   * Sends a private hostname through the project's tunnel: WARP clients reach it by name, and cloudflared on
   * this computer resolves it. Warns about WARP settings and lookups that would keep it from working.
   */
  async addHostnameRoute(projectId: string, value: string): Promise<{ route: HostnameRoute; warnings: string[] }> {
    const tunnel = this.routeTunnel(projectId);
    const hostname = normalizeRouteHostname(value);
    const { client } = this.context(tunnel.accountId, 'routes');
    if ((await client.hostnameRoutes(tunnel.uuid!)).some(route => route.hostname === hostname)) throw new Error(`${hostname} already goes through this tunnel.`);
    const route = await client.addHostnameRoute(hostname, tunnel.uuid!, `cftunnel: ${this.store.getProject(projectId).displayName}`.slice(0, 100));
    const warnings: string[] = [];
    try { warnings.push(...hostnameRouteWarnings(hostname, await client.warpProfile())); }
    catch (error) { warnings.push(`Could not read the WARP device profile (${message(error)}). Check that ${hostname}'s suffix is not in Local Domain Fallback and that Split Tunnels sends ${GATEWAY_INITIAL_IPS} through WARP.`); }
    if (!await this.resolves(hostname)) warnings.push(`${hostname} does not resolve on this computer. cloudflared looks it up here, so add it to this computer's DNS or /etc/hosts.`);
    warnings.push('Every device enrolled in this Zero Trust organization can reach it through this computer. Gateway must proxy TCP and UDP (Zero Trust → Settings → Network).');
    return { route, warnings };
  }

  /** Removes a hostname route by hostname or route id. */
  async removeHostnameRoute(projectId: string, target: string): Promise<HostnameRoute> {
    const tunnel = this.routeTunnel(projectId);
    const { client } = this.context(tunnel.accountId, 'routes');
    const name = target.trim().toLowerCase().replace(/\.$/, '');
    const route = (await client.hostnameRoutes(tunnel.uuid!)).find(item => item.id === target || item.hostname === name);
    if (!route) throw new Error(`This project has no hostname route ${target}. See \`cftunnel network list\`.`);
    await client.deleteHostnameRoute(route.id);
    return route;
  }

  private routeTunnel(projectId: string): SavedTunnel {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.uuid) throw new Error('Hostname routes need a custom-domain project whose tunnel has been created. Quick Tunnels cannot carry them.');
    return tunnel;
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
    if (tunnel?.kind === 'named' && tunnel.uuid && tunnel.accountId && this.accounts.hasAccessToken(tunnel.accountId)) {
      try { for (const route of await this.hostnameRoutes(projectId)) await this.context(tunnel.accountId, 'routes').client.deleteHostnameRoute(route.id); }
      catch (error) {
        // A token without Cloudflare Tunnel permission never added routes through cftunnel; stay quiet then.
        if (!(error instanceof EdgeApiError && (error.status === 403 || error.status === 404))) warnings.push(`Could not delete this tunnel's hostname routes: ${message(error)} Remove them in Zero Trust → Networks → Routes.`);
      }
    }
    if (tunnel?.waf) {
      try { await this.disableWaf(projectId); }
      catch (error) { warnings.push(`The WAF rules still cover ${tunnel.waf.hostname}: ${message(error)} Edit "${PROTECTION_DESCRIPTION}" and "${LOGIN_LIMIT_DESCRIPTION}" in Security → WAF.`); }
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
    const known = [tunnel.offline, tunnel.noCache, tunnel.waf].find(item => item?.hostname === tunnel.hostname)?.zoneId;
    const zoneId = known ?? await client.zoneIdFor(tunnel.hostname!);
    if (!zoneId) throw new Error(`No zone for ${tunnel.hostname} was found in this Cloudflare account. Check that the token has Zone → Read on it.`);
    return zoneId;
  }

  private unavailable(tunnel: SavedTunnel | undefined, feature: 'offline' | 'cache' | 'waf' = 'offline'): string | undefined {
    const name = feature === 'cache' ? 'No cache' : feature === 'waf' ? 'WAF protection' : 'The offline page';
    if (tunnel?.kind !== 'named' || !tunnel.hostname) return `${name} works for custom-domain projects. Quick Tunnels are not in your Cloudflare zone.`;
    if (isTcpOrigin(tunnel.localUrl)) return `${name} is for websites. SSH, RDP and TCP hostnames are not served over HTTP.`;
    if (!tunnel.accountId) return 'This project is not linked to a saved Cloudflare account.';
    const account = this.store.getAccount(tunnel.accountId);
    if (!this.accounts.hasAccessToken(account.id)) return `Save an API token for ${account.label} first: cftunnel account token set ${account.id}`;
    return undefined;
  }

  private requireHttpTunnel(projectId: string, feature: 'offline' | 'cache' | 'waf' = 'offline'): SavedTunnel {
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
    if (!token) throw new Error(feature === 'routes'
      ? `Hostname routes need an API token for ${account.label} with the account permission Cloudflare Tunnel → Edit. Run \`cftunnel account token set ${account.id}\`.`
      : feature === 'waf'
      ? `WAF protection needs an API token for ${account.label} with Zone WAF → Edit and Zone → Read. Run \`cftunnel account token set ${account.id}\`.`
      : feature === 'cache'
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

/** The registrable part of a hostname, used only to guess which hostnames share a zone. */
function zoneSuffix(hostname: string): string { return hostname.toLowerCase().split('.').slice(-2).join('.'); }

export function hostExpression(hostname: string): string { return `(http.host eq ${JSON.stringify(hostname.toLowerCase())})`; }
export function noCacheDescription(hostname: string): string { return `cftunnel: no cache for ${hostname.toLowerCase()}`; }

/** A permission error names the one permission this step needs; anything else is passed through. */
function stepReason(error: unknown, permission: string): string {
  const forbidden = typeof (error as any)?.forbidden === 'boolean' ? (error as any).forbidden : false;
  const status = (error as any)?.status;
  return forbidden || status === 403 ? `the API token lacks ${permission}. Edit the token in Cloudflare and add it.` : message(error);
}
