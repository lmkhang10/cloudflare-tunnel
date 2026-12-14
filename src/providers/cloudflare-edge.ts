const API = 'https://api.cloudflare.com/client/v4';

export interface WorkerRoute { id: string; pattern: string; script?: string; }
export interface TrafficGroup { count: number; status?: number; hour?: string; }
export interface TrafficTotals { requests: number; visits: number; bytes: number; }

export class EdgeApiError extends Error {
  constructor(message: string, readonly status: number, readonly codes: number[] = []) { super(message); }
  get forbidden(): boolean { return this.status === 403 || this.codes.includes(10000); }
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
  async zoneIdFor(hostname: string): Promise<string | undefined> {
    const labels = hostname.toLowerCase().split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const name = labels.slice(i).join('.');
      const zones = await this.rest('GET', `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(this.accountTag)}`) as any[];
      const zone = (Array.isArray(zones) ? zones : []).find(item => String(item?.name ?? '').toLowerCase() === name && (!item?.account?.id || item.account.id === this.accountTag));
      if (zone?.id) return String(zone.id);
    }
    return undefined;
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
