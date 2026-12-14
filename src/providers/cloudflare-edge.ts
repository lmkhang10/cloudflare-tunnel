const API = 'https://api.cloudflare.com/client/v4';

export interface WorkerRoute { id: string; pattern: string; script?: string; }
export interface TrafficGroup { count: number; status?: number; hour?: string; }
import type { HostnameRoute, WarpProfile } from '../core/private-network.js';

function hostnameRoute(value: any): HostnameRoute {
  if (!value?.id) throw new EdgeApiError('Cloudflare did not return the hostname route.', 200);
  return { id: String(value.id), hostname: String(value.hostname ?? ''), tunnelId: String(value.tunnel_id ?? ''), tunnelName: value.tunnel_name ? String(value.tunnel_name) : undefined, comment: String(value.comment ?? ''), createdAt: value.created_at ? String(value.created_at) : undefined };
}

export interface ZoneInfo { id: string; name: string; plan?: string; planName?: string; }
export type WafPhase = 'http_request_firewall_custom' | 'http_ratelimit';
export interface ZoneRule { id: string; description: string; expression: string; action: string; enabled: boolean; ratelimit?: { characteristics: string[]; period: number; requestsPerPeriod: number; mitigationTimeout: number }; }
export interface ZoneRuleset { id: string; rules: ZoneRule[]; }
export interface ZoneRuleInput { description: string; expression: string; action: string; enabled: boolean; ratelimit?: { characteristics: string[]; period: number; requests_per_period: number; mitigation_timeout: number }; }
export interface TrafficTotals { requests: number; visits: number; bytes: number; }
/** Breakdowns the Free plan's analytics allow: paths that failed, countries, cache results, verified bots and app response time. */
export interface TrafficDetails {
  errorPaths: Array<{ path: string; status: number; count: number }>;
  countries: Array<{ country: string; count: number }>;
  cache: Array<{ status: string; count: number }>;
  bots: Array<{ category: string; count: number }>;
  /** Time the app took to answer through the tunnel, in milliseconds, over requests that reached it. */
  origin?: { p50: number; p95: number };
}
export interface CacheRule { id: string; description: string; expression: string; action: string; cache?: boolean; enabled: boolean; }
export interface CacheRuleset { id: string; rules: CacheRule[]; }

const CACHE_PHASE = 'http_request_cache_settings';

export class EdgeApiError extends Error {
  constructor(message: string, readonly status: number, readonly codes: number[] = []) { super(message); }
  get forbidden(): boolean { return this.status === 401 || this.status === 403 || this.codes.includes(10000) || this.codes.includes(9109); }
}

/**
 * Cloudflare features at the edge, in front of a tunnel hostname: Workers (the offline page), Workers Routes,
 * zone lookup, and the GraphQL Analytics API. Uses the account's saved API token.
 */
export class CloudflareEdgeClient {
  private readonly token: string; private readonly accountTag: string; private readonly fetch: typeof fetch; private readonly timeoutMs: number;

  constructor(options: { token: string; accountTag: string; fetch?: typeof fetch; timeoutMs?: number }) {
    this.token = options.token; this.accountTag = options.accountTag; this.fetch = options.fetch ?? fetch; this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  /** Checks that the token can read Workers scripts in the account. */
  async verify(): Promise<void> { await this.rest('GET', `/accounts/${this.accountTag}/workers/scripts`); }

  /** The zone in this account that holds `hostname`: the longest matching zone name wins. */
  async zoneIdFor(hostname: string): Promise<string | undefined> { return (await this.findZone(hostname))?.id; }

  /** The zone that holds a hostname, with its name and plan (`free`, `pro`, `business`, `enterprise`). */
  async findZone(hostname: string): Promise<ZoneInfo | undefined> {
    const labels = hostname.toLowerCase().split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const name = labels.slice(i).join('.');
      const zones = await this.rest('GET', `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(this.accountTag)}`) as any[];
      const zone = (Array.isArray(zones) ? zones : []).find(item => String(item?.name ?? '').toLowerCase() === name && (!item?.account?.id || item.account.id === this.accountTag));
      if (zone?.id) return { id: String(zone.id), name: String(zone.name), plan: String(zone.plan?.legacy_id ?? '') || undefined, planName: zone.plan?.name ? String(zone.plan.name) : undefined };
    }
    return undefined;
  }

  /** Worker requests in the account since `since` (a UTC day), per script. The Workers Free limit counts every script. */
  async workersUsage(since: Date): Promise<{ requests: number; scripts: Array<{ name: string; requests: number }> }> {
    const query = `query WorkersUsage($accountTag: string, $since: Date) {
  viewer { accounts(filter: { accountTag: $accountTag }) { usage: workersInvocationsAdaptive(limit: 100, filter: { date_geq: $since }) { sum { requests } dimensions { scriptName } } } }
}`;
    const data = await this.graphql(query, { accountTag: this.accountTag, since: since.toISOString().slice(0, 10) });
    const rows = (data?.viewer?.accounts?.[0]?.usage ?? []) as any[];
    const byScript = new Map<string, number>();
    for (const row of rows) { const name = String(row.dimensions?.scriptName ?? ''); byScript.set(name, (byScript.get(name) ?? 0) + Number(row.sum?.requests ?? 0)); }
    const scripts = [...byScript.entries()].map(([name, requests]) => ({ name, requests })).sort((a, b) => b.requests - a.requests);
    return { requests: scripts.reduce((sum, item) => sum + item.requests, 0), scripts };
  }

  /** Uploads (or replaces) an ES module Worker with a single file. */
  async uploadScript(name: string, source: string): Promise<void> {
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify({ main_module: 'worker.js', compatibility_date: '2025-01-01' })], { type: 'application/json' }), 'metadata.json');
    form.append('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js');
    await this.rest('PUT', `/accounts/${this.accountTag}/workers/scripts/${encodeURIComponent(name)}`, form);
  }

  async deleteScript(name: string): Promise<void> {
    try { await this.rest('DELETE', `/accounts/${this.accountTag}/workers/scripts/${encodeURIComponent(name)}?force=true`); }
    catch (error) { if (!(error instanceof EdgeApiError && error.status === 404)) throw error; }
  }

  async listRoutes(zoneId: string): Promise<WorkerRoute[]> {
    const result = await this.rest('GET', `/zones/${encodeURIComponent(zoneId)}/workers/routes`) as any[];
    return (Array.isArray(result) ? result : []).map(item => ({ id: String(item.id), pattern: String(item.pattern ?? ''), script: item.script ? String(item.script) : undefined }));
  }

  async createRoute(zoneId: string, pattern: string, script: string): Promise<WorkerRoute> {
    const result = await this.rest('POST', `/zones/${encodeURIComponent(zoneId)}/workers/routes`, { pattern, script }) as any;
    if (!result?.id) throw new EdgeApiError('Cloudflare did not return the Worker route id.', 200);
    return { id: String(result.id), pattern, script };
  }

  async deleteRoute(zoneId: string, routeId: string): Promise<void> {
    try { await this.rest('DELETE', `/zones/${encodeURIComponent(zoneId)}/workers/routes/${encodeURIComponent(routeId)}`); }
    catch (error) { if (!(error instanceof EdgeApiError && error.status === 404)) throw error; }
  }

  /** The zone's Cache Rules (the `http_request_cache_settings` entry point), or undefined when it has none yet. */
  async cacheRuleset(zoneId: string): Promise<CacheRuleset | undefined> {
    try { return cacheRuleset(await this.rest('GET', `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/${CACHE_PHASE}/entrypoint`)); }
    catch (error) { if (error instanceof EdgeApiError && error.status === 404) return undefined; throw this.cacheError(error); }
  }

  /**
   * Adds one rule and leaves every other Cache Rule alone: it appends to the existing entry point, or creates the
   * entry point when the zone has none. Never replaces the whole rule list.
   */
  async addCacheRule(zoneId: string, rule: { description: string; expression: string; cache: boolean }, existing?: CacheRuleset): Promise<{ rulesetId: string; ruleId: string }> {
    const body = { action: 'set_cache_settings', action_parameters: { cache: rule.cache }, expression: rule.expression, description: rule.description, enabled: true };
    try {
      const result = cacheRuleset(existing
        ? await this.rest('POST', `/zones/${encodeURIComponent(zoneId)}/rulesets/${encodeURIComponent(existing.id)}/rules`, body)
        : await this.rest('POST', `/zones/${encodeURIComponent(zoneId)}/rulesets`, { name: 'default', kind: 'zone', phase: CACHE_PHASE, rules: [body] }));
      const added = [...result.rules].reverse().find(item => item.description === rule.description && item.expression === rule.expression);
      if (!added) throw new EdgeApiError('Cloudflare did not return the new cache rule.', 200);
      return { rulesetId: result.id, ruleId: added.id };
    } catch (error) { throw this.cacheError(error); }
  }

  async deleteCacheRule(zoneId: string, rulesetId: string, ruleId: string): Promise<void> {
    try { await this.rest('DELETE', `/zones/${encodeURIComponent(zoneId)}/rulesets/${encodeURIComponent(rulesetId)}/rules/${encodeURIComponent(ruleId)}`); }
    catch (error) { if (!(error instanceof EdgeApiError && error.status === 404)) throw this.cacheError(error); }
  }

  /** The zone's entry point ruleset for a WAF phase (custom rules or rate limiting), or undefined when it has none yet. */
  async phaseRuleset(zoneId: string, phase: WafPhase): Promise<ZoneRuleset | undefined> {
    try { return zoneRuleset(await this.rest('GET', `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/${phase}/entrypoint`)); }
    catch (error) { if (error instanceof EdgeApiError && error.status === 404) return undefined; throw this.wafError(error); }
  }

  /** Appends one rule to a WAF phase, creating the entry point when the zone has none. Other rules stay as they are. */
  async addPhaseRule(zoneId: string, phase: WafPhase, rule: ZoneRuleInput, existing?: ZoneRuleset): Promise<{ rulesetId: string; ruleId: string }> {
    try {
      const result = zoneRuleset(existing
        ? await this.rest('POST', `/zones/${encodeURIComponent(zoneId)}/rulesets/${encodeURIComponent(existing.id)}/rules`, rule)
        : await this.rest('POST', `/zones/${encodeURIComponent(zoneId)}/rulesets`, { name: 'default', kind: 'zone', phase, rules: [rule] }));
      const added = [...result.rules].reverse().find(item => item.description === rule.description);
      if (!added) throw new EdgeApiError('Cloudflare did not return the new rule.', 200);
      return { rulesetId: result.id, ruleId: added.id };
    } catch (error) { throw this.wafError(error); }
  }

  /** Replaces one rule in place, keeping its position. */
  async updatePhaseRule(zoneId: string, rulesetId: string, ruleId: string, rule: ZoneRuleInput): Promise<void> {
    try { await this.rest('PATCH', `/zones/${encodeURIComponent(zoneId)}/rulesets/${encodeURIComponent(rulesetId)}/rules/${encodeURIComponent(ruleId)}`, rule); }
    catch (error) { throw this.wafError(error); }
  }

  async deletePhaseRule(zoneId: string, rulesetId: string, ruleId: string): Promise<void> {
    try { await this.rest('DELETE', `/zones/${encodeURIComponent(zoneId)}/rulesets/${encodeURIComponent(rulesetId)}/rules/${encodeURIComponent(ruleId)}`); }
    catch (error) { if (!(error instanceof EdgeApiError && error.status === 404)) throw this.wafError(error); }
  }

  /** Hostname routes of a tunnel (Zero Trust → Networks → Routes). Needs Cloudflare Tunnel → Read or Edit. */
  async hostnameRoutes(tunnelId: string): Promise<HostnameRoute[]> {
    try {
      const rows = await this.rest('GET', `/accounts/${encodeURIComponent(this.accountTag)}/zerotrust/routes/hostname?tunnel_id=${encodeURIComponent(tunnelId)}&per_page=1000`) as any[];
      return (Array.isArray(rows) ? rows : []).filter(row => !row.deleted_at && row.tunnel_id === tunnelId).map(hostnameRoute);
    } catch (error) { throw this.routeError(error); }
  }

  async addHostnameRoute(hostname: string, tunnelId: string, comment: string): Promise<HostnameRoute> {
    try { return hostnameRoute(await this.rest('POST', `/accounts/${encodeURIComponent(this.accountTag)}/zerotrust/routes/hostname`, { hostname, tunnel_id: tunnelId, comment })); }
    catch (error) { throw this.routeError(error); }
  }

  async deleteHostnameRoute(id: string): Promise<void> {
    try { await this.rest('DELETE', `/accounts/${encodeURIComponent(this.accountTag)}/zerotrust/routes/hostname/${encodeURIComponent(id)}`); }
    catch (error) { if (!(error instanceof EdgeApiError && error.status === 404)) throw this.routeError(error); }
  }

  /** The default WARP device profile's Local Domain Fallback and Split Tunnels lists. */
  async warpProfile(): Promise<WarpProfile> {
    const base = `/accounts/${encodeURIComponent(this.accountTag)}/devices/policy`;
    const [fallback, exclude, include] = await Promise.all([this.rest('GET', `${base}/fallback_domains`), this.rest('GET', `${base}/exclude`), this.rest('GET', `${base}/include`)]) as any[];
    const list = (rows: any, key: string) => Array.isArray(rows) ? rows.map(row => String(row?.[key] ?? '')).filter(Boolean) : undefined;
    const included = list(include, 'address');
    // The initial resolved IP range is read separately: a token without that permission still gets the profile checks.
    const subnet = await this.rest('GET', `/accounts/${encodeURIComponent(this.accountTag)}/zerotrust/subnets/initial_resolved_ip/v4`).catch(() => undefined) as any;
    const initialIps = subnet?.network ? { v4: String(subnet.network), custom: subnet.is_default_network === false } : undefined;
    return { fallbackDomains: list(fallback, 'suffix') ?? [], exclude: list(exclude, 'address'), include: included?.length ? included : undefined, initialIps };
  }

  private routeError(error: unknown): unknown {
    if (error instanceof EdgeApiError && error.forbidden) return new EdgeApiError('The API token cannot manage hostname routes. Edit the token and add the account permission Cloudflare Tunnel → Edit.', error.status, error.codes);
    return error;
  }

  private wafError(error: unknown): unknown {
    if (!(error instanceof EdgeApiError)) return error;
    if (error.forbidden) return new EdgeApiError('The API token cannot manage WAF rules. Edit the token and add the zone permissions Zone WAF → Edit and Zone → Read.', error.status, error.codes);
    if (/exceed|maximum|quota|too many rules|limit of/i.test(error.message)) return new EdgeApiError(`Cloudflare refused another rule: ${error.message}. Free zones allow 5 custom rules and 1 rate limiting rule in all; delete or merge one in Security → WAF.`, error.status, error.codes);
    return error;
  }

  /** Drops everything Cloudflare cached for these hostnames. Needs the Cache Purge permission. */
  async purgeHosts(zoneId: string, hosts: string[]): Promise<void> {
    try { await this.rest('POST', `/zones/${encodeURIComponent(zoneId)}/purge_cache`, { hosts }); }
    catch (error) {
      if (error instanceof EdgeApiError && error.forbidden) throw new EdgeApiError('The API token cannot purge the cache. Add the zone permission Cache Purge → Purge to clear files Cloudflare already cached.', 403);
      throw error;
    }
  }

  private cacheError(error: unknown): unknown {
    return error instanceof EdgeApiError && error.forbidden
      ? new EdgeApiError('The API token cannot manage Cache Rules. Edit the token and add the zone permissions Cache Rules → Edit and Zone → Read.', error.status, error.codes)
      : error;
  }

  /** Requests to one hostname between `since` and `until`: totals, counts by status code and counts by hour. */
  async traffic(zoneId: string, hostname: string, since: Date, until: Date): Promise<{ totals: TrafficTotals; byStatus: TrafficGroup[]; byHour: TrafficGroup[] }> {
    const query = `query TunnelTraffic($zoneTag: string, $host: string, $since: Time, $until: Time) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      totals: httpRequestsAdaptiveGroups(limit: 1, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until }) { count sum { edgeResponseBytes visits } }
      byStatus: httpRequestsAdaptiveGroups(limit: 100, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until }, orderBy: [count_DESC]) { count dimensions { edgeResponseStatus } }
      byHour: httpRequestsAdaptiveGroups(limit: 200, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until }, orderBy: [datetimeHour_ASC]) { count dimensions { datetimeHour } }
    }
  }
}`;
    const data = await this.graphql(query, { zoneTag: zoneId, host: hostname, since: since.toISOString(), until: until.toISOString() });
    const zone = data?.viewer?.zones?.[0];
    if (!zone) throw new EdgeApiError('Cloudflare returned no analytics for this zone. The token may not have Analytics → Read on it.', 200);
    const total = zone.totals?.[0];
    return {
      totals: { requests: Number(total?.count ?? 0), visits: Number(total?.sum?.visits ?? 0), bytes: Number(total?.sum?.edgeResponseBytes ?? 0) },
      byStatus: (zone.byStatus ?? []).map((item: any) => ({ count: Number(item.count ?? 0), status: Number(item.dimensions?.edgeResponseStatus ?? 0) })),
      byHour: (zone.byHour ?? []).map((item: any) => ({ count: Number(item.count ?? 0), hour: String(item.dimensions?.datetimeHour ?? '') })),
    };
  }

  /** The breakdowns behind the totals. One query, so the numbers come from the same moment. */
  async trafficDetails(zoneId: string, hostname: string, since: Date, until: Date): Promise<TrafficDetails> {
    const query = `query TunnelTrafficDetails($zoneTag: string, $host: string, $since: Time, $until: Time) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      errorPaths: httpRequestsAdaptiveGroups(limit: 10, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until, edgeResponseStatus_geq: 400 }, orderBy: [count_DESC]) { count dimensions { clientRequestPath edgeResponseStatus } }
      countries: httpRequestsAdaptiveGroups(limit: 6, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until }, orderBy: [count_DESC]) { count dimensions { clientCountryName } }
      cache: httpRequestsAdaptiveGroups(limit: 12, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until }, orderBy: [count_DESC]) { count dimensions { cacheStatus } }
      bots: httpRequestsAdaptiveGroups(limit: 6, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until, verifiedBotCategory_neq: "" }, orderBy: [count_DESC]) { count dimensions { verifiedBotCategory } }
      origin: httpRequestsAdaptiveGroups(limit: 1, filter: { clientRequestHTTPHost: $host, datetime_geq: $since, datetime_lt: $until, originResponseDurationMs_gt: 0 }) { count quantiles { originResponseDurationMsP50 originResponseDurationMsP95 } }
    }
  }
}`;
    const data = await this.graphql(query, { zoneTag: zoneId, host: hostname, since: since.toISOString(), until: until.toISOString() });
    const zone = data?.viewer?.zones?.[0] ?? {};
    const rows = (list: any) => (Array.isArray(list) ? list : []) as any[];
    const origin = rows(zone.origin)[0];
    return {
      errorPaths: rows(zone.errorPaths).map(item => ({ path: String(item.dimensions?.clientRequestPath ?? ''), status: Number(item.dimensions?.edgeResponseStatus ?? 0), count: Number(item.count ?? 0) })),
      countries: rows(zone.countries).map(item => ({ country: String(item.dimensions?.clientCountryName ?? ''), count: Number(item.count ?? 0) })),
      cache: rows(zone.cache).map(item => ({ status: String(item.dimensions?.cacheStatus ?? ''), count: Number(item.count ?? 0) })),
      bots: rows(zone.bots).map(item => ({ category: String(item.dimensions?.verifiedBotCategory ?? ''), count: Number(item.count ?? 0) })),
      origin: origin && Number(origin.count) ? { p50: Number(origin.quantiles?.originResponseDurationMsP50 ?? 0), p95: Number(origin.quantiles?.originResponseDurationMsP95 ?? 0) } : undefined,
    };
  }

  private async graphql(query: string, variables: Record<string, unknown>): Promise<any> {
    let response: Response;
    try {
      response = await this.fetch(`${API}/graphql`, { method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) { throw new EdgeApiError(`Could not reach the Cloudflare API: ${error instanceof Error ? error.message : String(error)}`, 0); }
    const parsed = await response.json().catch(() => ({})) as { data?: any; errors?: Array<{ message?: string }> | null };
    const errors = (parsed.errors ?? []).map(item => item?.message).filter(Boolean) as string[];
    if (response.ok && !errors.length) return parsed.data;
    const detail = errors.join('; ') || `HTTP ${response.status}`;
    const forbidden = response.status === 403 || /not authori[sz]ed|permission|access denied/i.test(detail);
    throw new EdgeApiError(forbidden ? `The API token cannot read analytics for this zone (${detail}). Edit the token and add the zone permission Analytics → Read.` : `Cloudflare Analytics: ${detail}`, forbidden ? 403 : response.status);
  }

  private async rest(method: string, pathname: string, body?: unknown): Promise<unknown> {
    let response: Response;
    const form = body instanceof FormData;
    try {
      response = await this.fetch(`${API}${pathname}`, {
        method, headers: { Authorization: `Bearer ${this.token}`, ...(form || body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : form ? body : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) { throw new EdgeApiError(`Could not reach the Cloudflare API: ${error instanceof Error ? error.message : String(error)}`, 0); }
    const parsed = await response.json().catch(() => ({})) as { success?: boolean; result?: unknown; errors?: Array<{ code?: number; message?: string }> };
    if (response.ok && parsed.success !== false) return parsed.result;
    const codes = (parsed.errors ?? []).map(item => Number(item.code)).filter(Number.isFinite);
    const detail = parsed.errors?.map(item => item.message).filter(Boolean).join('; ') || `HTTP ${response.status}`;
    const forbidden = response.status === 403 || codes.includes(10000);
    throw new EdgeApiError(forbidden ? `The API token cannot do this (${detail}). The offline page needs Workers Scripts → Edit (account), plus Workers Routes → Edit and Zone → Read on the zone.` : detail, response.status, codes);
  }
}

function zoneRuleset(result: unknown): ZoneRuleset {
  const value = result as any;
  if (!value?.id) throw new EdgeApiError('Cloudflare did not return the WAF ruleset.', 200);
  return {
    id: String(value.id),
    rules: (Array.isArray(value.rules) ? value.rules : []).map((rule: any) => ({
      id: String(rule.id), description: String(rule.description ?? ''), expression: String(rule.expression ?? ''), action: String(rule.action ?? ''), enabled: rule.enabled !== false,
      ratelimit: rule.ratelimit ? { characteristics: Array.isArray(rule.ratelimit.characteristics) ? rule.ratelimit.characteristics.map(String) : [], period: Number(rule.ratelimit.period), requestsPerPeriod: Number(rule.ratelimit.requests_per_period), mitigationTimeout: Number(rule.ratelimit.mitigation_timeout) } : undefined,
    })),
  };
}

function cacheRuleset(result: unknown): CacheRuleset {
  const value = result as any;
  if (!value?.id) throw new EdgeApiError('Cloudflare did not return the Cache Rules ruleset.', 200);
  return {
    id: String(value.id),
    rules: (Array.isArray(value.rules) ? value.rules : []).map((rule: any) => ({
      id: String(rule.id), description: String(rule.description ?? ''), expression: String(rule.expression ?? ''), action: String(rule.action ?? ''),
      cache: typeof rule.action_parameters?.cache === 'boolean' ? rule.action_parameters.cache : undefined, enabled: rule.enabled !== false,
    })),
  };
}
