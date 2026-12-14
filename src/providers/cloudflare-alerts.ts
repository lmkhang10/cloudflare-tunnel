const API = 'https://api.cloudflare.com/client/v4';

export interface WebhookDestination { id: string; name: string; lastSuccess?: string; lastFailure?: string; }

export class AlertsApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Cloudflare Notifications: webhook destinations and alert policies for an account. */
export class CloudflareAlertsClient {
  private readonly token: string; private readonly accountTag: string; private readonly fetch: typeof fetch; private readonly timeoutMs: number;

  constructor(options: { token: string; accountTag: string; fetch?: typeof fetch; timeoutMs?: number }) {
    this.token = options.token; this.accountTag = options.accountTag; this.fetch = options.fetch ?? fetch; this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  /** Checks that the token can read notification policies. */
  async verify(): Promise<void> { await this.request('GET', '/alerting/v3/policies'); }

  /** The URL contains a secret; Cloudflare keeps it, this client never returns it. */
  async createWebhook(name: string, url: string): Promise<string> {
    const result = await this.request('POST', '/alerting/v3/destinations/webhooks', { name, url }) as any;
    if (!result?.id) throw new AlertsApiError('Cloudflare did not return the webhook id.', 200);
    return String(result.id);
  }

  async getWebhook(id: string): Promise<WebhookDestination | undefined> {
    const result = await this.request('GET', '/alerting/v3/destinations/webhooks') as any[];
    const found = (Array.isArray(result) ? result : []).find(item => item?.id === id);
    return found ? { id: String(found.id), name: String(found.name ?? ''), lastSuccess: found.last_success || undefined, lastFailure: found.last_failure || undefined } : undefined;
  }

  async deleteWebhook(id: string): Promise<void> { await this.ignoreMissing(() => this.request('DELETE', `/alerting/v3/destinations/webhooks/${encodeURIComponent(id)}`)); }

  /** Tunnel Health Alert for every tunnel in the account: Healthy, Degraded, Down and Inactive changes. */
  async createTunnelHealthPolicy(name: string, webhookId: string): Promise<string> {
    const result = await this.request('POST', '/alerting/v3/policies', {
      name, description: 'Created by cftunnel. Sends Cloudflare Tunnel health changes to Telegram.', alert_type: 'tunnel_health_event', enabled: true,
      mechanisms: { webhooks: [{ id: webhookId }] },
    }) as any;
    if (!result?.id) throw new AlertsApiError('Cloudflare did not return the notification id.', 200);
    return String(result.id);
  }

  async policyExists(id: string): Promise<boolean> {
    try { await this.request('GET', `/alerting/v3/policies/${encodeURIComponent(id)}`); return true; }
    catch (error) { if (error instanceof AlertsApiError && error.status === 404) return false; throw error; }
  }

  async deletePolicy(id: string): Promise<void> { await this.ignoreMissing(() => this.request('DELETE', `/alerting/v3/policies/${encodeURIComponent(id)}`)); }

  private async ignoreMissing(operation: () => Promise<unknown>): Promise<void> {
    try { await operation(); } catch (error) { if (!(error instanceof AlertsApiError) || error.status !== 404) throw error; }
  }

  private async request(method: string, pathname: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetch(`${API}/accounts/${this.accountTag}${pathname}`, { method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) { throw new AlertsApiError(`Could not reach the Cloudflare API: ${error instanceof Error ? error.message : String(error)}`, 0); }
    const parsed = await response.json().catch(() => ({})) as { success?: boolean; result?: unknown; errors?: Array<{ code?: number; message?: string }> };
    if (response.ok && parsed.success !== false) return parsed.result;
    const detail = parsed.errors?.map(item => item.message).filter(Boolean).join('; ') || `HTTP ${response.status}`;
    const forbidden = response.status === 403 || (parsed.errors ?? []).some(item => item.code === 10000);
    throw new AlertsApiError(forbidden ? `The API token cannot manage Cloudflare Notifications (${detail}). Edit the token and add the account permission Notifications → Edit.` : detail, response.status);
  }
}
