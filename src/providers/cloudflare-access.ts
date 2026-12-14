const API = 'https://api.cloudflare.com/client/v4';

export interface AccessApp { id: string; name: string; domain: string; }
export interface AccessClient { id: string; name: string; clientId?: string; expiresAt?: string; lastSeenAt?: string; }
/** Returned only by create and rotate; the secret is never stored or sent to the dashboard. */
export interface AccessClientCredentials { id: string; name: string; clientId: string; clientSecret: string; }
export interface AccessRules { emails: string[]; clients: string[]; }

export class AccessApiError extends Error {
  constructor(message: string, readonly status: number, readonly codes: number[] = []) { super(message); }
  /** The token is valid but lacks an Access permission. */
  get forbidden(): boolean { return this.status === 403 || this.codes.includes(10000); }
}

/** Names Access applications this app created, so it never edits or deletes one made by hand. */
export const MANAGED_PREFIX = 'cftunnel: ';

/**
 * A small client for the account-scoped Cloudflare Access API: one self-hosted application per tunnel hostname,
 * with inline policies (so deleting the application also deletes its policies) and service tokens for machines.
 */
export class CloudflareAccessClient {
  private readonly token: string; private readonly accountTag: string; private readonly fetch: typeof fetch; private readonly timeoutMs: number;

  constructor(options: { token: string; accountTag: string; fetch?: typeof fetch; timeoutMs?: number }) {
    this.token = options.token; this.accountTag = options.accountTag; this.fetch = options.fetch ?? fetch; this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** Checks that the token can read Access applications and service tokens in this account. */
  async verify(): Promise<void> {
    await this.request('GET', '/access/apps?per_page=1');
    await this.request('GET', '/access/service_tokens?per_page=1');
  }

  async findApp(hostname: string): Promise<(AccessApp & { managed: boolean }) | undefined> {
    const host = hostname.toLowerCase();
    for (let page = 1; page <= 20; page++) {
      const { result, info } = await this.request('GET', `/access/apps?per_page=100&page=${page}`);
      const apps = Array.isArray(result) ? result : [];
      const found = apps.find((app: any) => String(app?.domain ?? '').toLowerCase().replace(/\/$/, '') === host);
      if (found) return { id: String(found.id), name: String(found.name ?? ''), domain: String(found.domain), managed: String(found.name ?? '').startsWith(MANAGED_PREFIX) };
      if (!info?.total_pages || page >= info.total_pages || apps.length === 0) return undefined;
    }
    return undefined;
  }

  /** Creates or replaces the application for `hostname`. `appId` updates an application this app created earlier. */
  async saveApp(input: { hostname: string; name: string; rules: AccessRules; appId?: string }): Promise<AccessApp> {
    const body = {
      type: 'self_hosted', name: input.name, domain: input.hostname, session_duration: '24h', app_launcher_visible: false,
      policies: accessPolicies(input.rules),
    };
    const { result } = input.appId
      ? await this.request('PUT', `/access/apps/${encodeURIComponent(input.appId)}`, body)
      : await this.request('POST', '/access/apps', body);
    const app = result as any;
    return { id: String(app.id), name: String(app.name ?? input.name), domain: String(app.domain ?? input.hostname) };
  }

  async deleteApp(appId: string): Promise<'deleted' | 'not-found'> {
    try { await this.request('DELETE', `/access/apps/${encodeURIComponent(appId)}`); return 'deleted'; }
    catch (error) { if (error instanceof AccessApiError && error.status === 404) return 'not-found'; throw error; }
  }

  /** Whether the account can send one-time PINs by email, which email rules need when no other login method is set up. */
  async hasOneTimePin(): Promise<boolean | undefined> {
    try { const { result } = await this.request('GET', '/access/identity_providers'); return (Array.isArray(result) ? result : []).some((idp: any) => idp?.type === 'onetimepin'); }
    catch { return undefined; }
  }

  async listClients(): Promise<AccessClient[]> {
    const { result } = await this.request('GET', '/access/service_tokens?per_page=1000');
    return (Array.isArray(result) ? result : []).map((item: any) => ({ id: String(item.id), name: String(item.name ?? ''), clientId: item.client_id ? String(item.client_id) : undefined, expiresAt: item.expires_at ?? undefined, lastSeenAt: item.last_seen_at ?? undefined }));
  }

  async createClient(name: string, duration = '8760h'): Promise<AccessClientCredentials> {
    const { result } = await this.request('POST', '/access/service_tokens', { name, duration });
    return credentials(result);
  }

  /** Issues a new secret. The previous secret stops working immediately. */
  async rotateClient(id: string): Promise<AccessClientCredentials> {
    const { result } = await this.request('POST', `/access/service_tokens/${encodeURIComponent(id)}/rotate`, {});
    return credentials(result);
  }

  async deleteClient(id: string): Promise<void> { await this.request('DELETE', `/access/service_tokens/${encodeURIComponent(id)}`); }

  private async request(method: string, pathname: string, body?: unknown): Promise<{ result: unknown; info?: { total_pages?: number } }> {
    let response: Response;
    try {
      response = await this.fetch(`${API}/accounts/${this.accountTag}${pathname}`, { method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) { throw new AccessApiError(`Could not reach the Cloudflare API: ${error instanceof Error ? error.message : String(error)}`, 0); }
    const parsed = await response.json().catch(() => ({})) as { success?: boolean; result?: unknown; result_info?: { total_pages?: number }; errors?: Array<{ code?: number; message?: string }> };
    if (response.ok && parsed.success !== false) return { result: parsed.result, info: parsed.result_info };
    const codes = (parsed.errors ?? []).map(item => Number(item.code)).filter(Number.isFinite);
    const detail = parsed.errors?.map(item => item.message).filter(Boolean).join('; ') || `HTTP ${response.status}`;
    throw new AccessApiError(response.status === 403 || codes.includes(10000) ? `The API token cannot manage Cloudflare Access (${detail}). Give it Access: Apps and Policies Edit and Access: Service Tokens Edit.` : detail, response.status, codes);
  }
}

/** People sign in with an email rule; machines send a service token and skip the login page. */
export function accessPolicies(rules: AccessRules): unknown[] {
  const people = rules.emails.map(entry => entry.startsWith('*@') ? { email_domain: { domain: entry.slice(2) } } : { email: { email: entry } });
  const policies: unknown[] = [];
  if (rules.clients.length) policies.push({ name: 'cftunnel: service tokens', decision: 'non_identity', include: rules.clients.map(id => ({ service_token: { token_id: id } })), precedence: 1 });
  if (people.length) policies.push({ name: 'cftunnel: allowed people', decision: 'allow', include: people, precedence: policies.length + 1 });
  return policies;
}

function credentials(result: unknown): AccessClientCredentials {
  const value = result as any;
  if (!value?.id || !value?.client_id || !value?.client_secret) throw new AccessApiError('Cloudflare did not return the service token credentials.', 200);
  return { id: String(value.id), name: String(value.name ?? ''), clientId: String(value.client_id), clientSecret: String(value.client_secret) };
}
