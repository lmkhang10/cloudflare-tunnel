import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dashboardPage } from './page.js';
import { resolveLocale } from '../i18n/index.js';

const emptyService = {
  listProjects: async () => [], getProject: async () => ({}), doctor: async () => ({ ok: true, checks: [] }),
  prepareQuick: async (input: any) => ({ id: 'preview', effects: [`Start Quick Tunnel to ${input.localUrl}.`], confirmations: ['start-connector'] }),
  prepareNamed: async (input: any) => ({ id: 'preview', effects: [`Create ${input.hostname}.`], confirmations: ['cloudflare-resources', 'start-connector'] }),
  execute: async () => ({ state: 'skipped', message: 'No service configured.' }), start: async () => ({}), stop: async () => ({}), retry: async () => ({}), restart: async () => ({}),
};

/** Hooks only the background daemon provides; the foreground `ui --foreground` server omits them. */
export interface DaemonControls { pid: number; startedAt: string; shutdown(options?: { resume?: boolean }): Promise<unknown>; installUpdate(): Promise<unknown>; }

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
const images = new Map<string, Buffer | null>();
function image(name: 'logo.png' | 'favicon.png'): Buffer | null {
  if (!images.has(name)) { try { images.set(name, readFileSync(new URL(`../../assets/${name}`, import.meta.url))); } catch { images.set(name, null); } }
  return images.get(name)!;
}

/**
 * Pushes the project list to dashboards over Server-Sent Events, only when it changes.
 * One shared check runs while at least one dashboard is connected.
 */
function projectStream(service: any, intervalMs: number) {
  const clients = new Set<ServerResponse>();
  let timer: NodeJS.Timeout | undefined; let last = ''; let checking = false;
  const send = (res: ServerResponse, payload: string) => res.write(`event: projects\ndata: ${payload}\n\n`);
  const check = async () => {
    if (checking) return; checking = true;
    try { const payload = JSON.stringify({ projects: await service.listProjects() }); if (payload !== last) { last = payload; for (const res of clients) send(res, payload); } }
    catch {} finally { checking = false; }
  };
  return {
    async open(req: IncomingMessage, res: ServerResponse) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      if (last) send(res, last); else await check();
      timer ??= setInterval(() => { void check(); for (const client of clients) client.write(': keep-alive\n\n'); }, intervalMs);
      req.on('close', () => { clients.delete(res); if (!clients.size) { clearInterval(timer); timer = undefined; last = ''; } });
    },
  };
}

export function createServer(options: { service?: any; sessionToken?: string; maxBodyBytes?: number; version?: string; daemon?: DaemonControls; streamIntervalMs?: number } = {}): Server {
  const service = options.service ?? emptyService; const token = options.sessionToken ?? crypto.randomUUID(); const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  const call = (name: string, ...args: unknown[]) => { if (typeof service[name] !== 'function') throw new Error('This feature is not available in this mode.'); return service[name](...args); };
  const stream = projectStream(service, options.streamIntervalMs ?? 1_000);
  return httpServer(async (req, res) => {
    secureHeaders(res);
    // Every route checks Host, so a DNS-rebound page cannot read the session token from a long-running service.
    if (!LOOPBACK_HOST.test(String(req.headers.host ?? ''))) return json(res, { error: 'Requests must target 127.0.0.1 or localhost.' }, 403);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const id = (value: string) => decodeURIComponent(value);
    if (req.method === 'GET') {
      if (url.pathname === '/api/stream') return stream.open(req, res);
      if (url.pathname === '/') {
        // The language setting wins; Auto follows the browser's (or Electron's) Accept-Language.
        const language = await Promise.resolve().then(() => service.settingsView?.()?.values?.language).catch(() => undefined);
        const locale = resolveLocale(language, String(req.headers['accept-language'] ?? ''));
        return html(res, dashboardPage(options.version, { shell: url.searchParams.get('shell') === 'desktop' ? 'desktop' : 'browser', daemon: Boolean(options.daemon), locale }));
      }
      if (url.pathname === '/logo.png' || url.pathname === '/favicon.png') {
        const body = image(url.pathname.slice(1) as 'logo.png' | 'favicon.png');
        if (!body) return json(res, { error: 'Not found.' }, 404);
        res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'public, max-age=86400'); res.end(body); return;
      }
      if (url.pathname === '/api/health') return json(res, { ok: true, version: options.version, pid: options.daemon?.pid ?? process.pid, startedAt: options.daemon?.startedAt, daemon: Boolean(options.daemon) });
      if (url.pathname === '/api/session') return json(res, { confirmationToken: token });
      if (url.pathname === '/api/projects') return handle(res, async () => ({ projects: await service.listProjects() }));
      if (url.pathname === '/api/doctor') return handle(res, () => service.doctor({ deep: url.searchParams.get('deep') === '1', projectId: url.searchParams.get('project') || undefined }));
      if (url.pathname === '/api/settings') return handle(res, async () => call('settingsView'));
      if (url.pathname === '/api/accounts') return handle(res, async () => call('listAccounts'));
      if (url.pathname === '/api/accounts/zone') return handle(res, async () => call('accountZone', url.searchParams.get('accountId') ?? ''));
      if (url.pathname === '/api/accounts/discover') return handle(res, async () => call('discoverAccounts'));
      if (url.pathname === '/api/autostart') return handle(res, () => call('autostartStatus'));
      if (url.pathname === '/api/updates') return handle(res, async () => call('updateStatus'));
      if (url.pathname === '/api/events') return handle(res, async () => call('listEvents', Number(url.searchParams.get('after') ?? 0) || 0));
      const login = url.pathname.match(/^\/api\/accounts\/login\/([^/]+)$/);
      if (login) return handle(res, async () => call('getAccountLogin', id(login[1])));
      const accessView = url.pathname.match(/^\/api\/projects\/([^/]+)\/access$/);
      if (accessView) return handle(res, async () => call('accessStatus', id(accessView[1])));
      const offlineView = url.pathname.match(/^\/api\/projects\/([^/]+)\/offline$/);
      if (offlineView) return handle(res, async () => call('offlineStatus', id(offlineView[1])));
      const connectors = url.pathname.match(/^\/api\/projects\/([^/]+)\/connectors$/);
      if (connectors) return handle(res, () => call('connectors', id(connectors[1])));
      const network = url.pathname.match(/^\/api\/projects\/([^/]+)\/network$/);
      if (network) return handle(res, async () => {
        const result = await call('listNetworkRoutes', id(network[1]));
        // Hostname routes need an API token; without one the CIDR routes still show.
        const hostnames = await Promise.resolve().then(() => call('listHostnameRoutes', id(network[1]))).then((value: any) => value.routes, () => []);
        return { ...result, hostnames };
      });
      if (url.pathname === '/api/quota') return handle(res, async () => call('quota'));
      const wafView = url.pathname.match(/^\/api\/projects\/([^/]+)\/waf$/);
      if (wafView) return handle(res, async () => call('wafStatus', id(wafView[1])));
      const cacheView = url.pathname.match(/^\/api\/projects\/([^/]+)\/no-cache$/);
      if (cacheView) return handle(res, async () => call('noCacheStatus', id(cacheView[1])));
      const traffic = url.pathname.match(/^\/api\/projects\/([^/]+)\/traffic$/);
      if (traffic) return handle(res, () => call('projectTraffic', id(traffic[1]), Number(url.searchParams.get('hours') ?? 24)));
      const alertsView = url.pathname.match(/^\/api\/accounts\/([^/]+)\/alerts$/);
      if (alertsView) return handle(res, async () => call('alertsStatus', id(alertsView[1])));
      const clients = url.pathname.match(/^\/api\/accounts\/([^/]+)\/access-clients$/);
      if (clients) return handle(res, async () => call('listAccessClients', id(clients[1])));
      const detail = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (detail) return handle(res, () => service.getProject(id(detail[1])));
      const projectView = url.pathname.match(/^\/api\/projects\/([^/]+)\/(logs|qr|events)$/);
      if (projectView) {
        const projectId = id(projectView[1]);
        return handle(res, async () => projectView[2] === 'logs' ? { logs: await call('projectLogs', projectId, { lines: Math.min(Number(url.searchParams.get('lines')) || 200, 5000) }), file: service.logFileFor?.(projectId) }
          : projectView[2] === 'qr' ? call('publicUrlQr', projectId)
          : { events: (await call('getProject', projectId)).events ?? [] });
      }
      if (url.pathname === '/api/resolve') return handle(res, async () => ({ projectId: await call('resolveProjectId', url.searchParams.get('ref') ?? '') }));
    }
    if (req.method === 'POST') {
      if (!validMutationRequest(req, token)) return json(res, { error: 'The local UI session is missing or invalid. Reload the page and try again.' }, 403);
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return json(res, { error: 'Requests must use application/json.' }, 415);
      let body: any; try { body = JSON.parse(await readBody(req, maxBodyBytes)); } catch (error) { return json(res, { error: error instanceof Error ? error.message : 'Invalid JSON request.' }, (error as any)?.code === 'BODY_TOO_LARGE' ? 413 : 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body) || containsCredentialField(body)) return json(res, { error: 'Requests must be objects and must not contain secret or credential fields.' }, 400);
      if (url.pathname === '/api/plans/quick') return handle(res, () => service.prepareQuick(body));
      if (url.pathname === '/api/plans/named') return handle(res, () => service.prepareNamed(body));
      if (url.pathname === '/api/execute') return handle(res, () => service.execute(body.planId, body.confirmations ?? []));
      if (url.pathname === '/api/projects/start-all') return handle(res, async () => ({ results: await call('startAll', { folder: body.folder }) }));
      if (url.pathname === '/api/projects/stop-all') return handle(res, async () => { await call('stopAll', { folder: body.folder }); return { stopped: true }; });
      if (url.pathname === '/api/settings') return handle(res, async () => call('updateSettings', body));
      if (url.pathname === '/api/autostart') return handle(res, () => call('setAutostart', body.enabled));
      if (url.pathname === '/api/accounts/import') return handle(res, async () => call('importAccount', body));
      if (url.pathname === '/api/accounts/login') return handle(res, async () => call('startAccountLogin', body));
      if (url.pathname === '/api/updates/check') return handle(res, () => call('checkForUpdates'));
      if (url.pathname === '/api/dns/flush') return handle(res, () => call('flushDnsCache'));
      if (url.pathname === '/api/updates/install') return handle(res, () => options.daemon ? options.daemon.installUpdate() : Promise.reject(new Error('Updates are installed by the background service. Run `cftk update`.')));
      if (url.pathname === '/api/daemon/shutdown') return handle(res, () => options.daemon ? options.daemon.shutdown({ resume: body.resume === true }) : Promise.reject(new Error('This UI is not running as the background service.')));
      const account = url.pathname.match(/^\/api\/accounts\/([^/]+)\/(verify|rename|remove|default)$/);
      if (account) {
        const accountId = id(account[1]);
        return handle(res, async () => account[2] === 'verify' ? call('verifyAccount', accountId) : account[2] === 'rename' ? call('renameAccount', accountId, body.label) : account[2] === 'default' ? call('setDefaultAccount', accountId) : (call('removeAccount', accountId), { removed: true }));
      }
      const action = url.pathname.match(/^\/api\/projects\/([^/]+)\/(start|stop|retry|restart|replace-dns|replace-tunnel)$/);
      if (action) return handle(res, () => action[2] === 'replace-dns' ? call('replaceDns', id(action[1])) : action[2] === 'replace-tunnel' ? call('replaceTunnel', id(action[1])) : service[action[2]](id(action[1])));
      // Creating or rotating a service token returns its secret, so those stay in the CLI and are not routed here.
      const access = url.pathname.match(/^\/api\/projects\/([^/]+)\/access(\/off)?$/);
      if (access) return handle(res, () => access[2] ? call('unprotectProject', id(access[1])) : call('protectProject', id(access[1]), { emails: body.emails, clients: body.clients }));
      const offline = url.pathname.match(/^\/api\/projects\/([^/]+)\/offline(\/off)?$/);
      if (offline) return handle(res, () => offline[2] ? call('disableOfflinePage', id(offline[1])) : call('enableOfflinePage', id(offline[1]), { title: body.title, message: body.message }));
      const waf = url.pathname.match(/^\/api\/projects\/([^/]+)\/waf(\/off|\/repair)?$/);
      if (waf) return handle(res, () => waf[2] === '/off' ? call('disableWaf', id(waf[1])) : waf[2] === '/repair' ? call('repairWaf', id(waf[1]))
        : call('setWaf', id(waf[1]), { blockScanners: body.blockScanners, countries: body.countries, loginLimit: body.loginLimit === null || body.loginLimit === false ? null : body.loginLimit }));
      const noCache = url.pathname.match(/^\/api\/projects\/([^/]+)\/no-cache(\/off)?$/);
      if (noCache) return handle(res, () => noCache[2] ? call('disableNoCache', id(noCache[1])) : call('enableNoCache', id(noCache[1]), { purge: body.purge !== false }));
      // Setting alerts up needs the Telegram bot token, so only turning them off is routed here.
      const alertsOff = url.pathname.match(/^\/api\/accounts\/([^/]+)\/alerts\/off$/);
      if (alertsOff) return handle(res, () => call('disableAlerts', id(alertsOff[1])));
      const revoke = url.pathname.match(/^\/api\/accounts\/([^/]+)\/access-clients\/revoke$/);
      if (revoke) return handle(res, () => call('revokeAccessClient', id(revoke[1]), body.id));
      const dnsCheck = url.pathname.match(/^\/api\/projects\/([^/]+)\/dns-check$/);
      if (dnsCheck) return handle(res, () => call('checkProjectDns', id(dnsCheck[1])));
      const tools = url.pathname.match(/^\/api\/projects\/([^/]+)\/(diagnostics|cleanup-connections)$/);
      if (tools) return handle(res, () => tools[2] === 'diagnostics' ? call('collectDiagnostics', id(tools[1])) : call('cleanupConnections', id(tools[1])));
      const management = url.pathname.match(/^\/api\/projects\/([^/]+)\/(relink|remove-local|settings|update|delete)$/);
      if (management) {
        const projectId = id(management[1]);
        return handle(res, () => management[2] === 'relink' ? service.relinkProject(projectId, body.path) : management[2] === 'settings' ? call('updateProjectSettings', projectId, body) : management[2] === 'update' ? call('updateProject', projectId, body) : management[2] === 'delete' ? call('deleteProject', projectId) : service.removeLocal(projectId));
      }
      if (url.pathname === '/api/plan') {
        const config = body.config ?? {}; return handle(res, async () => ({ plan: config.operation === 'quick' ? await service.prepareQuick({ projectPath: config.projectRoot ?? process.cwd(), ...config }) : await service.prepareNamed({ projectPath: config.projectRoot ?? process.cwd(), ...config }) }));
      }
    }
    return json(res, { error: 'Not found.' }, 404);
  });
}
function containsCredentialField(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsCredentialField);
  return Object.entries(value).some(([key, nested]) => /(secret|token|password|credential|private[_-]?key|cert)/i.test(key) || containsCredentialField(nested));
}

function validMutationRequest(req: IncomingMessage, token: string): boolean {
  const received = String(req.headers['x-confirmation-token'] ?? '');
  if (received.length !== token.length || !crypto.timingSafeEqual(Buffer.from(received), Buffer.from(token))) return false;
  const host = String(req.headers.host ?? ''); if (!LOOPBACK_HOST.test(host)) return false;
  const origin = String(req.headers.origin ?? ''); return !origin || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
}
function readBody(req: IncomingMessage, limit: number): Promise<string> { return new Promise((resolve, reject) => { let data = '', size = 0; req.on('data', chunk => { size += chunk.length; if (size > limit) { const error: any = new Error('Request body is too large.'); error.code = 'BODY_TOO_LARGE'; reject(error); req.destroy(); return; } data += chunk; }); req.on('end', () => resolve(data || '{}')); req.on('error', reject); }); }
async function handle(res: ServerResponse, operation: () => Promise<any>) { try { return json(res, (await operation()) ?? {}); } catch (error) { return json(res, { error: error instanceof Error ? error.message : String(error), issues: (error as any)?.issues }, 400); } }
function secureHeaders(res: ServerResponse) { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store'); }
function html(res: ServerResponse, value: string) { res.statusCode = 200; res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(value); }
function json(res: ServerResponse, value: unknown, status = 200) { res.statusCode = status; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(value)); }
