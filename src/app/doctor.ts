import type { StateStore, SavedAccount, SavedTunnel } from '../persistence/store.js';
import type { OriginCheckResult } from '../core/origin-check.js';
import type { DnsRecordCheck } from '../providers/cloudflare-dns.js';
import type { NetworkRoute } from '../core/private-network.js';
import { warpExcludeOverlaps } from '../core/private-network.js';
import { isTcpOrigin } from '../core/tcp-origin.js';

export type CheckState = 'passed' | 'warning' | 'failed' | 'skipped';
/** One line of `cftunnel doctor`. `scope` names the account or project it is about; `fix` is what to do next. */
export interface DoctorCheck { name: string; state: CheckState; detail: string; fix?: string; scope?: string; action?: DoctorAction; }
/**
 * A one-click repair the dashboard can offer for a check. Each kind maps to an existing project endpoint;
 * `confirm` is shown first when the repair changes something the person may not expect.
 */
export interface DoctorAction { kind: 'cleanup' | 'retry' | 'replace-dns' | 'restart' | 'access' | 'offline' | 'no-cache' | 'waf'; projectId: string; label: string; confirm?: string; }

type Result<T> = { ok: true; value: T } | { ok: false; error: { summary?: string; reason?: string; code?: string } };

/** What the deep checks read. Every call is read only. */
export interface DoctorPorts {
  store: StateStore;
  listTunnels(accountId: string): Promise<Result<Array<{ uuid: string; connections: number }>>>;
  listRoutes(accountId: string | undefined, tunnelId: string): Promise<Result<NetworkRoute[]> | undefined>;
  dnsRecord(accountId: string | undefined, hostname: string, tunnelId: string): Promise<DnsRecordCheck>;
  originCheck(localUrl: string): Promise<OriginCheckResult>;
  isRunning(projectId: string): boolean;
  tokenSource(accountId: string): 'env' | 'file' | undefined;
  accessToken(accountId: string): string | undefined;
  access?: {
    checkToken(accountId: string, token: string): Promise<string | undefined>;
    remoteCheck(projectId: string): Promise<{ appFound: boolean; sameApp: boolean; managed: boolean; oneTimePin?: boolean }>;
    listClients(accountId: string): Promise<{ clients: Array<{ id: string; name: string; expiresAt?: string; projects: string[] }> }>;
  };
  alerts?: {
    checkToken(accountId: string, token: string): Promise<string | undefined>;
    status(accountId: string, options: { remote: boolean }): Promise<{ remote?: { policyFound: boolean; lastSuccess?: string; lastFailure?: string }; remoteError?: string }>;
  };
  offline?: { checkToken(accountId: string, token: string): Promise<string | undefined>; checkFeatures?(accountId: string, token: string): Promise<{ workers?: string; cache?: string; analytics?: string; waf?: string }>; remoteCheck(projectId: string): Promise<{ routeFound: boolean; ownScript: boolean; script?: string }>; noCacheCheck?(projectId: string): Promise<{ ruleFound: boolean; bypass: boolean }>; wafCheck?(projectId: string): Promise<{ protection: 'ok' | 'missing' | 'changed' | 'not-used'; loginLimit: 'ok' | 'missing' | 'changed' | 'not-used' }> };
  now?: () => Date;
}

const DAY = 86_400_000;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const failure = (result: { ok: false; error: { summary?: string; reason?: string; code?: string } }) => result.error.summary ?? result.error.reason ?? result.error.code ?? 'unknown error';

/**
 * Checks that need Cloudflare: each account's certificate and API token, alerts and service tokens, and for each
 * custom-domain project its tunnel, DNS record, local service, Access app and network routes. Nothing is changed.
 */
export async function deepChecks(ports: DoctorPorts, options: { projectId?: string } = {}): Promise<DoctorCheck[]> {
  const tunnels = ports.store.listTunnels().filter(tunnel => tunnel.kind === 'named' && (!options.projectId || tunnel.projectId === options.projectId));
  const accounts = ports.store.listAccounts().filter(account => !options.projectId || tunnels.some(tunnel => tunnel.accountId === account.id));
  const perAccount = await Promise.all(accounts.map(account => accountChecks(ports, account, tunnels.filter(tunnel => tunnel.accountId === account.id))));
  const checks = perAccount.flatMap(item => item.checks);
  const observed = new Map(perAccount.flatMap(item => [...item.tunnels]));
  const listed = new Set(perAccount.filter(item => item.listed).map(item => item.accountId));
  for (const tunnel of tunnels) checks.push(...await projectChecks(ports, tunnel, observed, tunnel.accountId ? listed.has(tunnel.accountId) : false));
  return checks;
}

async function accountChecks(ports: DoctorPorts, account: SavedAccount, tunnels: SavedTunnel[]) {
  const scope = account.label; const checks: DoctorCheck[] = [];
  const observed = new Map<string, { connections: number }>();
  const list = await ports.listTunnels(account.id).catch(error => ({ ok: false as const, error: { summary: errorText(error) } }));
  if (list.ok) { for (const item of list.value) observed.set(item.uuid, item); checks.push({ scope, name: 'Certificate', state: 'passed', detail: `Signed in; the account has ${list.value.length} tunnel${list.value.length === 1 ? '' : 's'}.` }); }
  else checks.push({ scope, name: 'Certificate', state: 'failed', detail: `cloudflared could not list tunnels: ${failure(list)}`, fix: `Sign in again with \`cftunnel account login\`, or re-import the certificate.` });

  const token = ports.accessToken(account.id);
  const usesAccess = tunnels.some(tunnel => tunnel.access); const usesAlerts = Boolean(account.alerts); const usesOffline = tunnels.some(tunnel => tunnel.offline); const usesCache = tunnels.some(tunnel => tunnel.noCache); const usesWaf = tunnels.some(tunnel => tunnel.waf);
  let accessReady = false;
  if (!token) {
    const needed = [usesAccess && 'Access', usesAlerts && 'alerts', usesOffline && 'offline pages', usesCache && 'no-cache rules', usesWaf && 'WAF rules'].filter(Boolean).join(', ').replace(/^./, char => char.toUpperCase()).replace(/, ([^,]*)$/, ' and $1');
    checks.push(needed
      ? { scope, name: 'API token', state: 'failed', detail: `${needed} are set up, but no API token is saved, so they cannot be changed or checked.`, fix: `cftunnel account token set ${account.id}` }
      : { scope, name: 'API token', state: 'skipped', detail: 'None saved. Access, alerts, offline pages, no cache, WAF and traffic numbers need one.', fix: `cftunnel account token set ${account.id}` });
  } else {
    const [accessReason, alertsReason, edge] = await Promise.all([
      ports.access ? ports.access.checkToken(account.id, token).catch(errorText) : Promise.resolve('not available'),
      ports.alerts ? ports.alerts.checkToken(account.id, token).catch(errorText) : Promise.resolve('not available'),
      ports.offline?.checkFeatures ? ports.offline.checkFeatures(account.id, token).catch(error => ({ workers: errorText(error), cache: errorText(error), analytics: errorText(error), waf: errorText(error) }))
        : ports.offline ? ports.offline.checkToken(account.id, token).catch(errorText).then(workers => ({ workers, cache: 'not checked', analytics: 'not checked', waf: 'not checked' }))
        : Promise.resolve({ workers: 'not available', cache: 'not available', analytics: 'not available', waf: 'not available' }),
    ]);
    const workersReason = edge.workers;
    accessReady = !accessReason;
    const source = ports.tokenSource(account.id) === 'env' ? ' (from CLOUDFLARE_API_TOKEN)' : '';
    const works = [!accessReason && 'Access', !alertsReason && 'alerts', !workersReason && 'offline pages', !edge.cache && 'no cache', !edge.waf && 'WAF', !edge.analytics && 'traffic numbers'].filter(Boolean);
    const broken = [usesAccess && accessReason && `Access: ${accessReason}`, usesAlerts && alertsReason && `Alerts: ${alertsReason}`, usesOffline && workersReason && `Offline pages: ${workersReason}`, usesCache && edge.cache && `No cache: ${edge.cache}`, usesWaf && edge.waf && `WAF: ${edge.waf}`].filter(Boolean);
    const missing = [accessReason && 'Access', alertsReason && 'alerts', workersReason && 'offline pages', edge.cache && 'no cache', edge.waf && 'WAF', edge.analytics && 'traffic numbers'].filter(Boolean) as string[];
    checks.push(broken.length
      ? { scope, name: 'API token', state: 'failed', detail: `The token${source} cannot manage features in use. ${broken.join(' ')}`, fix: 'Add the missing permissions to the token in the Cloudflare dashboard, or save a new one.' }
      : works.length
        ? { scope, name: 'API token', state: 'passed', detail: `Works for ${works.join(', ').replace(/, ([^,]*)$/, ' and $1')}${source}.${missing.length ? ` Not for ${missing.join(', ').replace(/, ([^,]*)$/, ' or $1')}: add those permissions to use them.` : ''}` }
        : { scope, name: 'API token', state: 'warning', detail: `The token${source} works for none of Access, alerts or offline pages. ${accessReason ?? ''}`.trim(), fix: `Save a token with the right permissions: cftunnel account token set ${account.id}` });
  }

  if (usesAlerts && ports.alerts && token) {
    const status = await ports.alerts.status(account.id, { remote: true }).catch(error => ({ remoteError: errorText(error), remote: undefined }));
    const remote = status.remote;
    if (status.remoteError || !remote) checks.push({ scope, name: 'Telegram alerts', state: 'skipped', detail: `Could not read the alert from Cloudflare: ${status.remoteError ?? 'no answer'}` });
    else if (!remote.policyFound) checks.push({ scope, name: 'Telegram alerts', state: 'failed', detail: 'The alert or its webhook was deleted in Cloudflare.', fix: 'Set it up again with `cftunnel alerts telegram`.' });
    else if (remote.lastFailure && (!remote.lastSuccess || remote.lastFailure > remote.lastSuccess)) checks.push({ scope, name: 'Telegram alerts', state: 'warning', detail: `The last delivery failed (${remote.lastFailure}).`, fix: 'Check that the bot is still in the chat, then run `cftunnel alerts telegram` again.' });
    else checks.push({ scope, name: 'Telegram alerts', state: 'passed', detail: remote.lastSuccess ? `Last delivered ${remote.lastSuccess}.` : 'Set up; nothing sent yet.' });
  }

  if (accessReady && ports.access && tunnels.some(tunnel => tunnel.access?.clients.length)) {
    try {
      const { clients } = await ports.access.listClients(account.id);
      const now = (ports.now?.() ?? new Date()).getTime();
      const used = clients.filter(client => client.projects.length && client.expiresAt);
      const expired = used.filter(client => Date.parse(client.expiresAt!) <= now);
      const soon = used.filter(client => Date.parse(client.expiresAt!) > now && Date.parse(client.expiresAt!) - now < 30 * DAY);
      const missing = [...new Set(tunnels.flatMap(tunnel => tunnel.access?.clients ?? []))].filter(id => !clients.some(client => client.id === id));
      if (expired.length || missing.length) checks.push({ scope, name: 'Service tokens', state: 'failed', detail: [expired.length && `Expired: ${expired.map(client => client.name).join(', ')}.`, missing.length && `Deleted in Cloudflare but still allowed by a project: ${missing.join(', ')}.`].filter(Boolean).join(' '), fix: 'Rotate expired tokens with `cftunnel access token rotate ID`; re-run `cftunnel access protect` for projects that allow a deleted one.' });
      else if (soon.length) checks.push({ scope, name: 'Service tokens', state: 'warning', detail: `Expiring within 30 days: ${soon.map(client => `${client.name} (${client.expiresAt!.slice(0, 10)})`).join(', ')}.`, fix: 'cftunnel access token rotate ID' });
      else checks.push({ scope, name: 'Service tokens', state: 'passed', detail: `${used.length} in use, none expiring within 30 days.` });
    } catch (error) { checks.push({ scope, name: 'Service tokens', state: 'skipped', detail: `Could not list them: ${errorText(error)}` }); }
  }
  return { accountId: account.id, listed: list.ok, tunnels: observed, checks };
}

async function projectChecks(ports: DoctorPorts, tunnel: SavedTunnel, observed: Map<string, { connections: number }>, listed: boolean): Promise<DoctorCheck[]> {
  let scope = tunnel.hostname ?? tunnel.name ?? tunnel.projectId;
  try { scope = ports.store.getProject(tunnel.projectId).displayName; } catch { /* keep the hostname */ }
  const checks: DoctorCheck[] = [];
  if (!tunnel.uuid || !tunnel.hostname || !tunnel.localUrl) return [{ scope, name: 'Tunnel', state: 'failed', detail: 'Setup never finished.', fix: `cftunnel retry ${tunnel.projectId.slice(0, 8)}` }];
  const running = ports.isRunning(tunnel.projectId);
  const id = tunnel.projectId.slice(0, 8);

  if (!tunnel.accountId) checks.push({ scope, name: 'Tunnel', state: 'skipped', detail: 'Uses the system cloudflared login, which doctor does not read.' });
  else if (!listed) checks.push({ scope, name: 'Tunnel', state: 'skipped', detail: 'The account could not be read (see its Certificate check).' });
  else {
    const remote = observed.get(tunnel.uuid);
    if (!remote) checks.push({ scope, name: 'Tunnel', state: 'failed', detail: `Tunnel ${tunnel.name} no longer exists in Cloudflare.`, fix: `cftunnel retry ${id} creates it again.`, action: { kind: 'retry', projectId: tunnel.projectId, label: 'Create it again', confirm: `Create tunnel ${tunnel.name} again in Cloudflare, point ${tunnel.hostname} at it and start the connector?` } });
    else if (running && remote.connections === 0) checks.push({ scope, name: 'Tunnel', state: 'warning', detail: 'The connector runs here, but Cloudflare sees no connection.', fix: `Read \`cftunnel logs ${id}\`, then \`cftunnel restart ${id}\`.`, action: { kind: 'restart', projectId: tunnel.projectId, label: 'Restart connector' } });
    else if (!running && remote.connections > 0) checks.push({ scope, name: 'Tunnel', state: 'warning', detail: `Stopped here, but Cloudflare lists ${remote.connections} connection${remote.connections === 1 ? '' : 's'}: another computer runs it, or they are stale.`, fix: `cftunnel cleanup ${id}`, action: { kind: 'cleanup', projectId: tunnel.projectId, label: 'Clean up connections', confirm: `Remove the ${remote.connections} connection${remote.connections === 1 ? '' : 's'} Cloudflare lists for ${tunnel.name}? If another computer still runs this tunnel, its connector reconnects by itself.` } });
    else checks.push({ scope, name: 'Tunnel', state: 'passed', detail: running ? `Connected (${remote.connections} connection${remote.connections === 1 ? '' : 's'}).` : 'Exists; the connector is stopped.' });
  }

  const dns = await ports.dnsRecord(tunnel.accountId, tunnel.hostname, tunnel.uuid).catch(error => ({ state: 'unknown' as const, detail: errorText(error) }));
  const deep = tunnel.hostname.split('.').length > 3;
  if (dns.state === 'ok') checks.push(deep
    ? { scope, name: 'DNS', state: 'warning', detail: `${tunnel.hostname} points at the tunnel, but it is two or more levels below the domain, which the free Universal SSL certificate does not cover.`, fix: 'Use a hostname one level below the domain, or add an advanced certificate.' }
    : { scope, name: 'DNS', state: 'passed', detail: `${tunnel.hostname} points at the tunnel.` });
  else if (dns.state === 'missing') checks.push({ scope, name: 'DNS', state: 'failed', detail: `No DNS record for ${tunnel.hostname}.`, fix: `cftunnel retry ${id}`, action: { kind: 'retry', projectId: tunnel.projectId, label: 'Create the record', confirm: `Create the DNS record for ${tunnel.hostname} and start the connector?` } });
  else if (dns.state === 'other') checks.push({ scope, name: 'DNS', state: 'failed', detail: `${tunnel.hostname} points elsewhere (${dns.content}).`, fix: `cftunnel retry ${id} --replace-dns`, action: { kind: 'replace-dns', projectId: tunnel.projectId, label: 'Point it at this tunnel', confirm: `Replace the DNS record for ${tunnel.hostname} (${dns.content}) so it points at this tunnel? Whatever it points at now stops receiving that traffic.` } });
  else if (dns.state === 'unproxied') checks.push({ scope, name: 'DNS', state: 'failed', detail: `The CNAME for ${tunnel.hostname} is DNS only, so visitors cannot reach the tunnel.`, fix: 'Turn on the orange-cloud proxy for the record in the Cloudflare dashboard.' });
  else checks.push({ scope, name: 'DNS', state: 'skipped', detail: `Could not read DNS: ${dns.detail ?? 'unknown error'}` });

  const origin = await ports.originCheck(tunnel.localUrl).catch(error => ({ reachable: false as const, error: { code: 'ORIGIN_UNREACHABLE', reason: errorText(error), fix: '' } }));
  const label = isTcpOrigin(tunnel.localUrl) ? 'Local service (TCP)' : 'Local service';
  if (origin.reachable) checks.push({ scope, name: label, state: origin.warning ? 'warning' : 'passed', detail: origin.warning?.reason ?? `${tunnel.localUrl} answers.`, fix: origin.warning?.fix });
  else if (running) checks.push({ scope, name: label, state: 'failed', detail: `${tunnel.localUrl}: ${origin.error.reason}`, fix: origin.error.fix });
  // A stopped project with its app off is normal; say so without raising a warning.
  else checks.push({ scope, name: label, state: 'skipped', detail: `${tunnel.localUrl} is not answering, which is fine while the project is stopped. Start the app before \`cftunnel start\`.` });

  if (tunnel.access && ports.access) {
    try {
      const remote = await ports.access.remoteCheck(tunnel.projectId);
      if (!remote.appFound) checks.push({ scope, name: 'Access', state: 'failed', detail: `The Access app for ${tunnel.access.hostname} was deleted, so the hostname is public.`, fix: `cftunnel access protect ${id}`, action: { kind: 'access', projectId: tunnel.projectId, label: 'Protect it again' } });
      else if (!remote.sameApp || !remote.managed) checks.push({ scope, name: 'Access', state: 'warning', detail: 'The hostname is protected by an Access app this tool did not create, so its rules may differ.', fix: 'Review it in Zero Trust → Access → Applications.' });
      else if (tunnel.access.emails.length && remote.oneTimePin === false) checks.push({ scope, name: 'Access', state: 'warning', detail: 'Email sign-in is allowed, but the One-time PIN login method is off, so nobody can sign in by email.', fix: 'Add One-time PIN in Zero Trust → Settings → Authentication.' });
      else checks.push({ scope, name: 'Access', state: 'passed', detail: `Protected (${[tunnel.access.emails.length && `${tunnel.access.emails.length} email rule${tunnel.access.emails.length === 1 ? '' : 's'}`, tunnel.access.clients.length && `${tunnel.access.clients.length} service token${tunnel.access.clients.length === 1 ? '' : 's'}`].filter(Boolean).join(', ')}).` });
    } catch (error) { checks.push({ scope, name: 'Access', state: 'skipped', detail: `Could not read the Access app: ${errorText(error)}` }); }
  }

  if (tunnel.offline && ports.offline) {
    try {
      const remote = await ports.offline.remoteCheck(tunnel.projectId);
      if (!remote.routeFound) checks.push({ scope, name: 'Offline page', state: 'failed', detail: `The Worker route for ${tunnel.offline.hostname} was deleted in Cloudflare, so visitors see Cloudflare's error when the tunnel is down.`, fix: `cftunnel offline on ${id}`, action: { kind: 'offline', projectId: tunnel.projectId, label: 'Turn it on again' } });
      else if (!remote.ownScript) checks.push({ scope, name: 'Offline page', state: 'warning', detail: `The route for ${tunnel.offline.hostname} now runs the Worker "${remote.script ?? 'none'}", not the offline page.`, fix: 'Review it in Cloudflare (Workers Routes), or run `cftunnel offline off` to forget the page.' });
      else checks.push({ scope, name: 'Offline page', state: 'passed', detail: `Shown when the tunnel is down. Each request counts against the Workers Free limit of 100,000 a day.` });
    } catch (error) { checks.push({ scope, name: 'Offline page', state: 'skipped', detail: `Could not read the Worker route: ${errorText(error)}` }); }
  }

  if (tunnel.noCache && ports.offline?.noCacheCheck) {
    try {
      const remote = await ports.offline.noCacheCheck(tunnel.projectId);
      if (!remote.ruleFound) checks.push({ scope, name: 'No cache', state: 'failed', detail: `The Cache Rule for ${tunnel.noCache.hostname} was deleted in Cloudflare, so the hostname is cached again.`, fix: `cftunnel cache on ${id}`, action: { kind: 'no-cache', projectId: tunnel.projectId, label: 'Add the rule again' } });
      else if (!remote.bypass) checks.push({ scope, name: 'No cache', state: 'warning', detail: 'The Cache Rule was edited or turned off in Cloudflare, so it may no longer bypass the cache.', fix: `cftunnel cache on ${id}`, action: { kind: 'no-cache', projectId: tunnel.projectId, label: 'Repair the rule' } });
      else checks.push({ scope, name: 'No cache', state: 'passed', detail: `Cloudflare does not cache ${tunnel.noCache.hostname}.` });
    } catch (error) { checks.push({ scope, name: 'No cache', state: 'skipped', detail: `Could not read Cache Rules: ${errorText(error)}` }); }
  }

  if (tunnel.waf && ports.offline?.wafCheck) {
    try {
      const remote = await ports.offline.wafCheck(tunnel.projectId);
      const names = { protection: 'the blocking rule', loginLimit: 'the login limit' } as const;
      const missing = (['protection', 'loginLimit'] as const).filter(key => remote[key] === 'missing');
      const changed = (['protection', 'loginLimit'] as const).filter(key => remote[key] === 'changed');
      if (missing.length) checks.push({ scope, name: 'WAF', state: 'failed', detail: `${missing.map(key => names[key]).join(' and ').replace(/^./, char => char.toUpperCase())} for ${tunnel.waf.hostname} ${missing.length === 1 ? 'was' : 'were'} deleted in Cloudflare.`, fix: `cftunnel waf repair ${id}`, action: { kind: 'waf', projectId: tunnel.projectId, label: 'Add the rules again' } });
      else if (changed.length) checks.push({ scope, name: 'WAF', state: 'warning', detail: `${changed.map(key => names[key]).join(' and ').replace(/^./, char => char.toUpperCase())} was edited or turned off in Cloudflare.`, fix: `cftunnel waf repair ${id}`, action: { kind: 'waf', projectId: tunnel.projectId, label: 'Repair the rules', confirm: 'Put the cftunnel WAF rules back as cftunnel set them? Edits made to them in the Cloudflare dashboard are replaced. Your other rules are not touched.' } });
      else {
        const on = [tunnel.waf.blockScanners && 'blocks scanners', tunnel.waf.countries?.length && `allows only ${tunnel.waf.countries.join(', ')}`, tunnel.waf.loginLimit && `limits ${tunnel.waf.loginLimit.paths.join(' and ')} to ${tunnel.waf.loginLimit.requests} requests per 10 s per IP`].filter(Boolean);
        checks.push({ scope, name: 'WAF', state: 'passed', detail: `Cloudflare ${on.join('; ')}.` });
      }
    } catch (error) { checks.push({ scope, name: 'WAF', state: 'skipped', detail: `Could not read WAF rules: ${errorText(error)}` }); }
  }

  // An account that cannot be read already has a failed Certificate check; listing routes would only repeat it.
  const routes = tunnel.accountId && !listed ? undefined : await ports.listRoutes(tunnel.accountId, tunnel.uuid).catch(error => ({ ok: false as const, error: { summary: errorText(error) } }));
  if (routes && !routes.ok) checks.push({ scope, name: 'Network routes', state: 'skipped', detail: `Could not list them: ${failure(routes)}` });
  else if (routes?.ok && routes.value.length) {
    const excluded = routes.value.filter(route => warpExcludeOverlaps(route.network).length).map(route => route.network);
    checks.push({ scope, name: 'Network routes', state: 'passed', detail: `${routes.value.map(route => route.network).join(', ')}${running ? '' : ' (connector stopped, so unreachable now)'}.${excluded.length ? ` WARP excludes ${excluded.join(', ')} by default: make sure Split Tunnels lets them through.` : ''}` });
  }
  return checks;
}
