import type { StateStore, TunnelAccess } from '../persistence/store.js';
import type { AccountService } from './accounts.js';
import { CloudflareAccessClient, MANAGED_PREFIX, type AccessClient, type AccessClientCredentials } from '../providers/cloudflare-access.js';
import { normalizeAllowedEmails } from '../core/origin-options.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DURATION = /^(\d{1,6}h|forever)$/;

export interface AccessStatus {
  available: boolean; reason?: string; accountId?: string; accountLabel?: string; hostname?: string;
  protected: boolean; appId?: string; emails: string[]; clients: string[];
}

type ClientFactory = (token: string, accountTag: string) => CloudflareAccessClient;

/**
 * Puts a custom-domain tunnel behind Cloudflare Access: one self-hosted application per hostname, created and
 * edited only by this app. People sign in with an email one-time PIN; machines present a service token.
 */
export class AccessManager {
  private readonly store: StateStore; private readonly accounts: AccountService; private readonly clientFor: ClientFactory;
  private readonly defaultAccountId: () => string | undefined;

  constructor(options: { store: StateStore; accounts: AccountService; clientFor?: ClientFactory; defaultAccountId?: () => string | undefined }) {
    this.store = options.store; this.accounts = options.accounts; this.defaultAccountId = options.defaultAccountId ?? (() => undefined);
    this.clientFor = options.clientFor ?? ((token, accountTag) => new CloudflareAccessClient({ token, accountTag }));
  }

  /** Whether a token can manage Access in the account: undefined when it can, else the reason. */
  async checkToken(accountId: string, token: string): Promise<string | undefined> {
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    try { await this.clientFor(token.trim(), account.accountTag).verify(); return undefined; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  status(projectId: string): AccessStatus {
    const tunnel = this.store.getTunnelForProject(projectId);
    const access = tunnel?.access;
    const base = { protected: Boolean(access), appId: access?.appId, emails: access?.emails ?? [], clients: access?.clients ?? [], hostname: tunnel?.hostname };
    if (tunnel?.kind !== 'named' || !tunnel.hostname) return { ...base, available: false, reason: 'Cloudflare Access protects custom-domain projects. Quick Tunnels use email protection instead.' };
    if (!tunnel.accountId) return { ...base, available: false, reason: 'This project is not linked to a saved Cloudflare account.' };
    const account = this.store.getAccount(tunnel.accountId);
    const reason = this.accounts.hasAccessToken(account.id) ? undefined : `Save an API token for ${account.label} first: cftunnel account token set ${account.id}`;
    return { ...base, available: !reason, reason, accountId: account.id, accountLabel: account.label };
  }

  /** Read only: whether Cloudflare still has the project's Access app, and whether email sign-in can work. */
  async remoteCheck(projectId: string): Promise<{ appFound: boolean; sameApp: boolean; managed: boolean; oneTimePin?: boolean }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.access || !tunnel.accountId) throw new Error('This project is not protected by Cloudflare Access.');
    const { client } = this.context(tunnel.accountId);
    const [app, oneTimePin] = await Promise.all([client.findApp(tunnel.access.hostname), client.hasOneTimePin()]);
    return { appFound: Boolean(app), sameApp: app?.id === tunnel.access.appId, managed: Boolean(app?.managed), oneTimePin };
  }

  /** Creates the Access application for the project's hostname, or replaces its rules. */
  async protect(projectId: string, raw: { emails?: unknown; clients?: unknown }): Promise<AccessStatus & { warnings: string[] }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.hostname) throw new Error('Cloudflare Access protects custom-domain projects. Protect a Quick Tunnel with --allow-email instead.');
    const parsed = normalizeAllowedEmails(raw.emails ?? tunnel.access?.emails ?? []);
    if (parsed.issues.length) throw Object.assign(new Error(`${parsed.issues[0].reason} ${parsed.issues[0].fix}`), { issues: parsed.issues });
    const clients = this.clientIds(raw.clients ?? tunnel.access?.clients ?? []);
    if (!parsed.emails.length && !clients.length) throw new Error('Allow at least one email or service token. To make the hostname public again, turn protection off.');
    const { client } = this.context(tunnel.accountId);
    if (clients.length) {
      const known = new Set((await client.listClients()).map(item => item.id));
      const missing = clients.find(id => !known.has(id));
      if (missing) throw new Error(`Service token ${missing} does not exist in this account. List them with \`cftunnel access tokens\`.`);
    }
    const warnings: string[] = [];
    let appId = tunnel.access?.hostname === tunnel.hostname ? tunnel.access.appId : undefined;
    if (tunnel.access && !appId) {
      // The hostname changed since the application was created; move protection to the new hostname.
      if (await client.deleteApp(tunnel.access.appId) === 'deleted') warnings.push(`Removed the Access application for the old hostname ${tunnel.access.hostname}.`);
    }
    if (!appId) {
      const existing = await client.findApp(tunnel.hostname);
      if (existing && !existing.managed) throw new Error(`The Access application "${existing.name}" already protects ${tunnel.hostname}. Edit it in the Cloudflare dashboard (Zero Trust → Access → Applications), or delete it there first.`);
      appId = existing?.id;
    }
    const rules = { emails: parsed.emails, clients };
    const app = await client.saveApp({ hostname: tunnel.hostname, name: `${MANAGED_PREFIX}${tunnel.hostname}`, rules, appId });
    if (parsed.emails.length && await client.hasOneTimePin() === false) warnings.push('No email login is set up in Zero Trust. Turn on One-time PIN in Zero Trust → Settings → Authentication, or the allowed people cannot sign in.');
    const access: TunnelAccess = { appId: app.id, hostname: tunnel.hostname, ...rules };
    this.store.setTunnelAccess(tunnel.id, access);
    return { ...this.status(projectId), warnings };
  }

  /** Deletes the Access application, so the hostname is public again. */
  async unprotect(projectId: string): Promise<AccessStatus & { removed: boolean }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.access) return { ...this.status(projectId), removed: false };
    const { client } = this.context(tunnel.accountId);
    await client.deleteApp(tunnel.access.appId);
    this.store.setTunnelAccess(tunnel.id, undefined);
    return { ...this.status(projectId), removed: true };
  }

  /** Re-applies protection after the hostname changed. Returns a warning instead of failing the edit. */
  async followHostname(projectId: string): Promise<string | undefined> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.access || tunnel.access.hostname === tunnel.hostname) return undefined;
    try { await this.protect(projectId, {}); return undefined; }
    catch (error) { return `Access protection did not move to ${tunnel.hostname}: ${message(error)} Run \`cftunnel access protect\` again.`; }
  }

  /** Called when a project is deleted. Returns a warning when the application could not be removed. */
  async removeForProject(projectId: string): Promise<string | undefined> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.access) return undefined;
    try { await this.unprotect(projectId); return undefined; }
    catch (error) { return `The Access application for ${tunnel.access.hostname} was kept: ${message(error)} Delete it in Zero Trust → Access → Applications.`; }
  }

  async listClients(accountId?: string): Promise<{ accountId: string; clients: Array<AccessClient & { projects: string[] }> }> {
    const { account, client } = this.context(accountId);
    const usage = this.clientUsage(account.id);
    return { accountId: account.id, clients: (await client.listClients()).map(item => ({ ...item, projects: usage.get(item.id) ?? [] })) };
  }

  /** Returns the client secret once. Callers must show it to the person and never store or log it. */
  async createClient(accountId: string | undefined, name: unknown, duration: unknown = '8760h'): Promise<AccessClientCredentials & { accountId: string }> {
    const label = typeof name === 'string' ? name.replace(/[\u0000-\u001f]/g, '').trim() : '';
    if (!label || label.length > 100) throw new Error('Give the service token a name of 1 to 100 characters, such as "github-actions".');
    if (typeof duration !== 'string' || !DURATION.test(duration)) throw new Error('Duration must be a number of hours such as 8760h, or "forever".');
    const { account, client } = this.context(accountId);
    return { ...(await client.createClient(label, duration)), accountId: account.id };
  }

  async rotateClient(accountId: string | undefined, id: unknown): Promise<AccessClientCredentials & { accountId: string }> {
    const [clientId] = this.clientIds([id]);
    const { account, client } = this.context(accountId);
    return { ...(await client.rotateClient(clientId)), accountId: account.id };
  }

  /** Removes the token from every protected project first, so no policy is left pointing at a deleted token. */
  async revokeClient(accountId: string | undefined, id: unknown): Promise<{ revoked: true; updatedProjects: string[] }> {
    const [clientId] = this.clientIds([id]);
    const { account, client } = this.context(accountId);
    const updated: string[] = [];
    for (const tunnel of this.store.listTunnels()) {
      if (tunnel.accountId !== account.id || !tunnel.access?.clients.includes(clientId)) continue;
      const clients = tunnel.access.clients.filter(item => item !== clientId);
      if (!clients.length && !tunnel.access.emails.length) throw new Error(`Service token ${clientId} is the only rule protecting ${tunnel.access.hostname}. Allow someone else or turn protection off for that project first.`);
      await this.protect(tunnel.projectId, { emails: tunnel.access.emails, clients });
      updated.push(tunnel.projectId);
    }
    await client.deleteClient(clientId);
    return { revoked: true, updatedProjects: updated };
  }

  resolveAccountId(accountId?: string): string {
    const id = accountId || this.defaultAccountId() || (this.store.listAccounts().length === 1 ? this.store.listAccounts()[0].id : undefined);
    if (!id) throw new Error('Choose a Cloudflare account with --account ID (see `cftunnel account list`).');
    const accounts = this.store.listAccounts(); const wanted = id.trim().toLowerCase();
    const exact = accounts.find(account => account.id === id);
    if (exact) return exact.id;
    // Also accept the label or a unique id prefix, as shown by `cftunnel account list`.
    const matches = accounts.filter(account => account.label.toLowerCase() === wanted || (wanted.length >= 4 && account.id.startsWith(wanted)));
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) throw new Error(`"${id}" matches several accounts. Use the full id from \`cftunnel account list\`.`);
    return this.store.getAccount(id).id;
  }

  private context(accountId?: string) {
    const account = this.store.getAccount(this.resolveAccountId(accountId));
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    const token = this.accounts.accessToken(account.id);
    if (!token) throw new Error(`Cloudflare Access needs an API token for ${account.label}. Create one with Access: Apps and Policies Edit and Access: Service Tokens Edit, then run \`cftunnel account token set ${account.id}\`.`);
    return { account, client: this.clientFor(token, account.accountTag) };
  }

  private clientUsage(accountId: string): Map<string, string[]> {
    const usage = new Map<string, string[]>();
    for (const tunnel of this.store.listTunnels()) {
      if (tunnel.accountId !== accountId || !tunnel.access) continue;
      for (const id of tunnel.access.clients) usage.set(id, [...(usage.get(id) ?? []), tunnel.projectId]);
    }
    return usage;
  }

  private clientIds(raw: unknown): string[] {
    const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
    const ids = [...new Set(values.map(value => String(value ?? '').trim().toLowerCase()).filter(Boolean))];
    const bad = ids.find(id => !UUID.test(id)); if (bad) throw new Error(`"${bad}" is not a service token id. List them with \`cftunnel access tokens\`.`);
    if (ids.length > 50) throw new Error('At most 50 service tokens can be allowed.');
    return ids;
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
