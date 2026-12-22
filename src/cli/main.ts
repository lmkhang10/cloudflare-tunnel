#!/usr/bin/env node
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, unwatchFile, watchFile } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import path from 'node:path';
import { createServer } from '../ui/server.js';
import { launchBrowser } from '../providers/browser.js';
import { createTunnelKitService } from '../app/service.js';
import { appPathsFor, resolveDataDir } from '../app/paths.js';
import { compareVersions } from '../app/updates.js';
import { chooseLauncher, runWizard } from './wizard.js';
import { connectDaemon, remoteService, spawnDaemon, type DaemonClient } from '../daemon/client.js';
import { pidAlive } from '../daemon/lock.js';
import { installRuntime, launchTray, runtimeStatus, ELECTRON_VERSION } from '../desktop/runtime.js';
import { appBundleBinary, bundleIsCurrent, installAppBundle, removeLegacyAppBundle, syncAppBundle } from '../desktop/bundle.js';
import { createAutostartBackend } from '../providers/autostart/index.js';
import { withSystemResolver } from '../providers/executables.js';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { accessTcpArgs, clientHint, sshConfigSnippet } from '../core/tcp-origin.js';
import { formatBytes } from '../core/offline-page.js';
import { isRouteHostname } from '../core/private-network.js';

const args = process.argv.slice(2); const command = args[0] ?? 'launch';
// Foreground commands spawn cloudflared too; give it the system resolver like the daemon does.
process.env.GODEBUG = withSystemResolver();
const packageVersion = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const cliPath = fileURLToPath(import.meta.url); const nodePath = process.execPath;
let dataDir = resolveDataDir(); let paths = appPathsFor(dataDir);
const value = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const flag = (name: string) => args.includes(name);
const print = (result: unknown) => console.log(JSON.stringify(result, null, 2));
function printWorkflowResult(result: any): void {
  if (result?.state === 'failed') process.exitCode = 1;
  print(result ?? { ok: true });
}

function help() { console.log(`cloudflare-tool-kit ${packageVersion}

Usage from an installed project:
  npx cf-tunnel
  npx cf-tunnel ui [--port PORT]

Everyday:
  cftk                        Choose: menu bar app, browser dashboard, or terminal wizard
  cftk init                   Terminal wizard
  cftk ui                     Open the dashboard (menu bar window if installed, else browser)
  cftk tray                   Install/start the menu bar app (downloads Electron ${ELECTRON_VERSION} once)
                              On macOS this also creates ~/Applications/Cloudflare Tool Kit.app for the Dock
                              (--reinstall-app rebuilds it)
  cftk daemon start|stop|restart|status
                              Background service that keeps tunnels running after the terminal closes
  cftk autostart enable|disable|status
                              Launch the background service at login (macOS)
  cftk account list|discover|import <file|--all>|login|verify|rename|remove|default
                              Manage Cloudflare accounts (one certificate per account)
  cftk account token set|status|clear [ACCOUNT]
                              Save the API token that Access, alerts, offline pages, no cache, WAF and traffic numbers need
                              (read from the terminal, kept in a 0600 file).
                              CLOUDFLARE_API_TOKEN, when set, takes precedence.
  cftk settings [get [KEY] | set KEY VALUE]
  cftk update [--check]       Check for or install a new cftk version
  cftk dns check --project ID | flush
                              Check that this computer resolves a custom domain, or clear the DNS cache

Projects (PROJECT is an id, an id prefix, a name, or a folder; inside a project folder it can be left out):
  cftk list [--folder NAME] [--tag TAG] [--json]
                              Saved projects with status and URL
  cftk folder PROJECT NAME | cftk folder PROJECT --clear
  cftk tag PROJECT add|remove TAG... | cftk tag PROJECT --clear
  cftk start|stop --all [--folder NAME]
                              Use --folder "" for ungrouped projects
  cftk start|stop|restart|status|retry [PROJECT]
  cftk url [PROJECT] [--qr]
                              Print the public URL (for scripts), or a QR code to open it on a phone
  cftk logs [PROJECT] [-f] [--lines N]
                              Connector log, kept across restarts; -f follows new lines
  cftk edit [PROJECT] [--url URL] [--hostname HOST] [--project-name NAME] [origin options]
  cftk delete [PROJECT] [--local-only] [--yes]
                              Deletes the project; custom domains also lose their tunnel and DNS record unless --local-only
  cftk access status|off [PROJECT]
  cftk access protect [PROJECT] [--allow-email LIST] [--allow-token ID,...]
                              Custom domains: put the hostname behind Cloudflare Access (email one-time PIN,
                              or service tokens for CI and other machines)
  cftk access tokens [--account ID]
  cftk access token create NAME [--duration 8760h] | rotate ID | revoke ID
                              Service tokens; the secret is printed once and never saved
  cftk alerts telegram [--chat ID] | status | off [--account ID]
                              Cloudflare sends tunnel health changes (Healthy, Degraded, Down, Inactive) to Telegram,
                              even when this computer is off. The bot token goes to Cloudflare and is never saved here.
  cftk offline on [PROJECT] [--title TEXT] [--message TEXT] | off | status
                              Custom domains: show your own "back soon" page instead of a Cloudflare error whenever the
                              tunnel or the app is down, even with this computer asleep. Runs as a Cloudflare Worker.
  cftk replica [PROJECT] [--out DIR] [--origin URL] [--force]
                              Write what a second machine needs to run this tunnel too (Docker Compose or systemd),
                              so the hostname stays up while this computer sleeps. The folder holds the tunnel's
                              credentials: copy it over SSH, never through chat or git.
  cftk connectors [PROJECT] [--json]
                              List the connectors Cloudflare sees for the tunnel: this computer and any replicas.
  cftk quota [--json]            What custom domains use of Cloudflare's limits: WAF and Cache Rules per zone,
                              Worker requests today (the offline page). Read only.
  cftk waf status|off|repair [PROJECT]
  cftk waf set [PROJECT] [--scanners on|off] [--countries VN,SG|off] [--login-limit on|off] [--login-paths /login,...] [--login-requests 10]
                              Custom domains: block vulnerability scanners, allow only some countries, and limit login attempts
                              (one shared custom rule and one rate limiting rule per zone; your other WAF rules are never changed)
  cftk cache on [PROJECT] [--no-purge] | off | status
                              Custom domains: stop Cloudflare caching the hostname while you develop (adds one Cache Rule
                              and purges what was cached), so CSS and JS changes show up at once
  cftk stats [PROJECT] [--hours 1-24] [--json]
                              Requests, visits, errors and data for a custom domain, from Cloudflare's analytics
  cftk doctor [PROJECT] [--deep] [--json]
                              Check this computer; --deep (or a PROJECT) also asks Cloudflare about accounts, API token,
                              tunnels, DNS records, Access apps, alerts, service tokens, offline pages, no-cache rules and network routes. Read only.
  cftk network list|add|remove [PROJECT] [CIDR|HOSTNAME] [--vnet NAME] [--allow-public]
                              Send a private network (such as 192.168.1.0/24) or a private name (such as nas.office.internal)
                              through a custom-domain tunnel, so devices signed in to WARP for this Zero Trust organization
                              can reach it. Names need an API token with Cloudflare Tunnel → Edit and must resolve on this
                              computer. remove takes a CIDR, hostname or route id.
  cftk connect HOSTNAME [--port PORT]
                              Reach a TCP custom domain (create one with --url ssh://127.0.0.1:22, tcp://127.0.0.1:5432,
                              rdp://...) on a local port through Cloudflare. --ssh-config prints an ~/.ssh/config entry instead.
  cftk diag [PROJECT]         Collect a cloudflared diagnostics zip from the running connector
  cftk cleanup [PROJECT]      Remove stale Cloudflare connections of a custom-domain tunnel

Origin options (quick, create, edit):
  --host-header HOST          Host header sent to the local app (Vite, Valet, Herd, Docker)
  --tls-name HOST             Server name on the local HTTPS certificate (https://myapp.test)
  --no-tls-verify             Accept any local certificate (prefer --tls-name); --tls-verify turns it back on
  --allow-private-network     Allow origins other than localhost, such as myapp.test or host.docker.internal
  --allow-email LIST          Quick Tunnels only: only these emails (or *@domain) can open the URL, via a one-time PIN.
                              Needs cloudflared 2026.9.2+. Pass "" with edit to remove it.

Commands: init create quick start stop restart status retry list url logs edit delete diag cleanup doctor ui tray daemon autostart account access alerts offline cache stats connect network settings update dns
Options: --replace-dns (with retry: replace an existing DNS record) --url URL --name NAME --hostname HOST --path DIR --project-name NAME --profile custom|laravel --account ID --project PROJECT --port PORT --dry-run --yes --json --no-open --browser --foreground
UI port precedence: --port, CLOUDFLARE_TOOL_KIT_UI_PORT, the uiPort setting, automatic
The UI always binds to 127.0.0.1.

Built by Field Tech Vietnam, web and system development to Japanese standards: https://field.vn`); }
function interactiveRequired(): never { console.error('[INTERACTIVE_INPUT_REQUIRED] This command needs wizard input, but the terminal is not interactive.\nRun `npx cf-tunnel ui` or provide all required flags with `--yes`.'); process.exit(2); }
function resolveUiPort(): number | undefined { const raw = value('--port') ?? process.env.CLOUDFLARE_TOOL_KIT_UI_PORT; if (raw === undefined || raw === '') return undefined; const port = Number(raw); if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid UI port "${raw}". Use an integer from 0 to 65535.`); return port; }
async function confirm(question: string): Promise<boolean> {
  if (flag('--yes')) return true;
  if (!stdin.isTTY) interactiveRequired();
  const rl = createInterface({ input: stdin, output: stdout });
  try { return ['y', 'yes'].includes((await rl.question(`${question} [y/N]: `)).trim().toLowerCase()); } finally { rl.close(); }
}
/** Origin options from flags. Only flags that were passed are included, so `edit` changes nothing else. */
function originFlags(current: Record<string, unknown> = {}): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...current }; let touched = false;
  const set = (key: string, raw: unknown) => { touched = true; if (raw === undefined || raw === '' || raw === false) delete next[key]; else next[key] = raw; };
  if (args.includes('--host-header')) set('httpHostHeader', value('--host-header'));
  if (args.includes('--tls-name')) set('originServerName', value('--tls-name'));
  if (flag('--no-tls-verify')) set('noTLSVerify', true);
  if (flag('--tls-verify')) set('noTLSVerify', false);
  if (flag('--allow-private-network')) set('allowPrivateNetwork', true);
  if (flag('--loopback-only')) set('allowPrivateNetwork', false);
  return touched ? next : undefined;
}
function allowedEmailsFlag(): string | undefined { return args.includes('--allow-email') ? value('--allow-email') ?? '' : args.includes('--allow-emails') ? value('--allow-emails') ?? '' : undefined; }
const VALUE_FLAGS = new Set(['--folder', '--tag', '--url', '--name', '--hostname', '--path', '--project-name', '--profile', '--account', '--project', '--port', '--lines', '--host-header', '--tls-name', '--allow-email', '--allow-emails', '--label', '--delay', '--allow-token', '--duration', '--chat', '--vnet', '--title', '--message', '--hours', '--scanners', '--countries', '--login-limit', '--login-paths', '--login-requests', '--out', '--origin']);
/** The project named by --project or the first positional argument, else the project saved for this folder. */
async function projectRef(service: any, options: { required?: boolean } = {}): Promise<string | undefined> {
  let reference = value('--project');
  if (!reference) for (let index = 1; index < args.length; index++) { if (args[index].startsWith('-')) { if (VALUE_FLAGS.has(args[index])) index++; continue; } reference = args[index]; break; }
  if (reference) {
    try { return await service.resolveProjectId(reference); }
    catch (error) {
      // A background service from an older version cannot resolve names; it still accepts ids.
      if (/not available in this mode|^Not found\.$/.test(error instanceof Error ? error.message : '')) return reference;
      throw error;
    }
  }
  try { return await service.resolveProjectId(process.cwd()); } catch {}
  if (options.required) throw new Error('No project is saved for this folder. Pass a project id, name, or folder (see `cftk list`).');
  return undefined;
}
/** The running background service when there is one, so status and URLs are live; otherwise the saved state. */
async function readService(): Promise<any> { const running = await connectCurrentDaemon(); return running ? remoteService(running) : localService(); }

function pad(text: string, width: number): string { return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width); }
function groupingFlag(name: '--folder' | '--tag'): string | undefined {
  if (!flag(name)) return undefined;
  const input = value(name);
  if (input === undefined || input.startsWith('--')) throw new Error(`Provide a value for ${name}.`);
  return input.trim();
}

async function groupingCommand() {
  const [reference, action, ...tags] = positionals(1);
  const clear = flag('--clear');
  if (!reference || (clear ? action !== undefined : !action || (command === 'folder' ? tags.length > 0 : !['add', 'remove'].includes(action) || !tags.length))) {
    throw new Error(command === 'folder' ? 'Usage: cftk folder PROJECT NAME | --clear' : 'Usage: cftk tag PROJECT add|remove TAG... | --clear');
  }
  const service = await readService();
  try {
    const id = await service.resolveProjectId(reference);
    if (command === 'folder') return print(await service.updateProjectSettings(id, { folder: clear ? '' : action }));
    if (clear) return print(await service.updateProjectSettings(id, { tags: [] }));
    return print(await service.updateProjectSettings(id, { tags, tagAction: action }));
  } finally { service.close(); }
}

async function listCommand() {
  const folder = groupingFlag('--folder');
  const tag = groupingFlag('--tag')?.toLowerCase();
  const service = await readService();
  try {
    const projects = (await service.listProjects()).filter((p: any) =>
      (folder === undefined || (p.folder ?? '') === folder) &&
      (tag === undefined || p.tags?.some((label: string) => label.toLowerCase() === tag)));
    if (flag('--json')) return print(projects.map((p: any) => ({ id: p.id, name: p.displayName, kind: p.kind, status: p.status, edge: p.edge, publicUrl: p.publicUrl, hostname: p.hostname, localUrl: p.localUrl, path: p.path, autoStart: p.autoStart, protected: p.protected, folder: p.folder, tags: p.tags ?? [] })));
    if (!projects.length && (folder !== undefined || tag !== undefined)) return console.log('No matching projects.');
    if (!projects.length) return console.log('No projects yet. Create one with `cftk quick --url http://127.0.0.1:8000` or `cftk`.');
    console.log(`${pad('ID', 9)} ${pad('NAME', 20)} ${pad('KIND', 7)} ${pad('STATUS', 22)} ${pad('PUBLIC', 44)} LOCAL`);
    for (const p of projects) {
      const grouping = [p.folder && `Folder: ${p.folder}`, p.tags?.length && `Tags: ${p.tags.join(', ')}`].filter(Boolean).join(' · ');
      const status = p.status === 'Running' && p.edge && p.edge !== 'connected' ? `Running (${p.edge})` : p.status;
      console.log(`${pad(p.id.slice(0, 8), 9)} ${pad(p.displayName, 20)} ${pad(p.kind === 'named' ? 'domain' : 'quick', 7)} ${pad(status, 22)} ${pad(p.publicUrl ?? (p.hostname ? `(${p.hostname})` : '-'), 44)} ${p.localUrl ?? p.path}${grouping ? `  ${grouping}` : ''}`);
    }
  } finally { service.close(); }
}

async function urlCommand() {
  const service = await readService();
  try {
    const id = (await projectRef(service, { required: true }))!;
    if (flag('--qr')) { const qr = await service.publicUrlQr(id); if (flag('--json')) return print({ url: qr.url }); console.log(qr.text); return console.log(`\n${qr.url}`); }
    const project = (await service.listProjects()).find((item: any) => item.id === id);
    if (project?.connect) { if (flag('--json')) return print({ hostname: project.hostname, connect: project.connect }); return console.log(project.connect); }
    if (!project?.publicUrl) { process.exitCode = 1; return console.error('This project is not running, so it has no public URL. Start it with `cftk start`.'); }
    if (flag('--json')) return print({ url: project.publicUrl });
    console.log(project.publicUrl);
  } finally { service.close(); }
}

/** Reads the connector log file directly, so it works with or without the background service. */
async function logsCommand() {
  const service = localService();
  let id: string; try { id = (await projectRef(service, { required: true }))!; } finally { service.close(); }
  const file = path.join(paths.logsDir, 'connectors', `${id}.log`);
  const lines = Number(value('--lines') ?? 100) || 100;
  if (!existsSync(file)) { if (!flag('-f') && !flag('--follow')) { console.log('No connector log yet. Logs are kept from the next start of this project.'); return; } }
  else { const text = readFileSync(file, 'utf8').split('\n'); console.log(text.slice(-lines - 1).join('\n').replace(/\n$/, '')); }
  if (!flag('-f') && !flag('--follow')) return;
  let offset = existsSync(file) ? statSync(file).size : 0;
  watchFile(file, { interval: 500 }, current => {
    if (current.size < offset) offset = 0; // Rotated or recreated.
    if (current.size === offset) return;
    const fd = openSync(file, 'r'); const buffer = Buffer.alloc(current.size - offset);
    try { readSync(fd, buffer, 0, buffer.length, offset); } finally { closeSync(fd); }
    offset = current.size; process.stdout.write(buffer.toString('utf8'));
  });
  process.once('SIGINT', () => { unwatchFile(file); process.exit(0); });
  await new Promise(() => undefined);
}

async function editCommand() {
  const running = await connectCurrentDaemon(); const service = running ? remoteService(running) : localService();
  try {
    const id = (await projectRef(service, { required: true }))!;
    const current = await service.getProject(id);
    const input: Record<string, unknown> = {};
    if (value('--project-name')) input.displayName = value('--project-name');
    if (value('--url')) input.localUrl = value('--url');
    if (value('--hostname')) input.hostname = value('--hostname');
    if (value('--name')) input.tunnelName = value('--name');
    const origin = originFlags(current.tunnel?.origin ?? {}); if (origin) input.origin = origin;
    const emails = allowedEmailsFlag(); if (emails !== undefined) input.allowedEmails = emails;
    if (!Object.keys(input).length) throw new Error('Nothing to change. Pass --url, --hostname, --project-name, or an origin option (see `cftk help`).');
    const result = await service.updateProject(id, input);
    for (const warning of result.warnings ?? []) console.error(`Warning: ${warning}`);
    printWorkflowResult(result.result ?? { ok: true, project: result.project });
  } finally { service.close(); }
}

async function deleteCommand() {
  const running = await connectCurrentDaemon(); const service = running ? remoteService(running) : localService();
  try {
    const id = (await projectRef(service, { required: true }))!;
    const project = await service.getProject(id); const named = project.tunnel?.kind === 'named' && project.tunnel?.uuid;
    const local = flag('--local-only') || !named;
    const what = local ? `Remove ${project.displayName} from this computer${named ? ' (its Cloudflare tunnel and DNS record are kept)' : ''}?` : `Delete ${project.displayName}, its Cloudflare tunnel ${project.tunnel.name}, and the DNS record for ${project.tunnel.hostname}? This cannot be undone.`;
    if (!await confirm(what)) return console.log('Cancelled.');
    if (local) { try { await service.stop(id); } catch {} await service.removeLocal(id); return print({ removed: true }); }
    const result = await service.deleteProject(id);
    for (const warning of result.warnings ?? []) console.error(`Warning: ${warning}`);
    print(result);
  } finally { service.close(); }
}

async function toolCommand(name: 'diag' | 'cleanup') {
  const running = await connectCurrentDaemon();
  if (!running) throw new Error('The background service is not running, so no connector is running. Start the project first.');
  const service = remoteService(running);
  try {
    const id = (await projectRef(service, { required: true }))!;
    if (name === 'diag') { if (!flag('--json')) console.log('Collecting diagnostics (this can take a minute)...'); const result = await service.collectDiagnostics(id); return flag('--json') ? print(result) : console.log(`Diagnostics saved to ${result.file}`); }
    print(await service.cleanupConnections(id));
  } finally { service.close(); }
}

const localService = () => createTunnelKitService({ dataDir, version: packageVersion, runtime: { nodePath, cliPath, env: process.env.CLOUDFLARE_TOOL_KIT_DATA_DIR ? { CLOUDFLARE_TOOL_KIT_DATA_DIR: dataDir } : undefined } });

/** Connects to the background service, starting it (through launchd when registered) if needed. */
/** `tray: false` when this command opens the tray itself, so the service does not open a second one. */
/**
 * The running background service, replaced first when it is older than this CLI: updating from the
 * terminal swaps the files but leaves the old service running the old code until it restarts.
 */
async function connectCurrentDaemon(): Promise<DaemonClient | undefined> {
  const client = await connectDaemon(dataDir);
  const SEMVER = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
  if (!client || !SEMVER.test(client.info.version ?? '') || !SEMVER.test(packageVersion) || compareVersions(packageVersion, client.info.version) <= 0) return client;
  console.error(`Restarting the background service on v${packageVersion} (it was running v${client.info.version}); running tunnels start again.`);
  try {
    await client.post('/api/daemon/shutdown', { resume: true });
    for (let attempt = 0; attempt < 100 && pidAlive(client.info.pid); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  } catch { return client; }
  // Never start a second service beside one that did not stop.
  if (pidAlive(client.info.pid)) return connectDaemon(dataDir);
  dataDir = resolveDataDir(); paths = appPathsFor(dataDir);
  return ensureDaemon();
}

async function ensureDaemon(options: { tray?: boolean } = {}): Promise<DaemonClient> {
  const running = await connectCurrentDaemon(); if (running) return running;
  if (!flag('--json')) console.log('Starting the Cloudflare Tool Kit background service...');
  const port = resolveUiPort();
  const autostart = createAutostartBackend();
  const login = await autostart.status();
  // Launch at login may point to an older install (for example the package before the rename): point it here first.
  if (login.enabled && (login.stale || (login.file && /[\\/]cloudflare-tunnel-kit[\\/]/.test(readFileSync(login.file, 'utf8')) && !cliPath.includes('cloudflare-tunnel-kit')))) {
    const service = localService(); try { await service.setAutostart(true); } catch { /* the service still starts below */ } finally { service.close(); }
  }
  if (port === undefined && login.enabled && await autostart.kickstart()) {
    for (let attempt = 0; attempt < 75; attempt++) { const client = await connectDaemon(dataDir); if (client) return client; await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  return spawnDaemon({ nodePath, cliPath, dataDir, args: [...(port === undefined ? [] : ['--port', String(port)]), ...(options.tray === false ? ['--no-tray'] : [])] });
}

async function startForegroundUi() {
  const port = resolveUiPort() ?? 0;
  console.log('Starting Cloudflare Tool Kit UI on this machine (foreground)...');
  const service = localService(); const server = createServer({ service, version: packageVersion });
  server.once('error', error => { console.error(`Unable to start the local UI: ${error.message}`); console.error('Run `npx cf-tunnel ui` again after checking local server permissions.'); process.exitCode = 1; service.close(); });
  console.log(`Cloudflare Tool Kit v${packageVersion}`);
  server.listen(port, '127.0.0.1', async () => { const address = server.address(); if (!address || typeof address === 'string') return; const url = `http://127.0.0.1:${address.port}`; console.log(`UI ready at ${url}`); console.log('Tunnels stop when this command exits. Run `cftk ui` without --foreground to keep them running in the background.'); if (!flag('--no-open')) console.log((await launchBrowser(url)).message); });
  process.once('SIGINT', () => { server.close(async () => { await service.stopAll(); service.close(); process.exit(130); }); server.closeAllConnections(); });
}

async function openUi(options: { browser?: boolean } = {}) {
  if (flag('--foreground')) return startForegroundUi();
  const browser = options.browser ?? flag('--browser');
  const runtime = runtimeStatus(paths.runtimeDir);
  const client = await ensureDaemon({ tray: browser || flag('--no-open') || !runtime.installed });
  console.log(`Cloudflare Tool Kit v${client.info.version} running in the background at ${client.info.url}`);
  if (!browser && !flag('--no-open') && runtime.installed && runtime.binary) {
    if (process.platform === 'darwin') try { await syncAppBundle({ runtime, config: bundleConfig }); } catch { /* the plain runtime opens below */ }
    try {
      await launchDesktop(runtime.binary, true);
      console.log('Opened the Cloudflare Tool Kit window. Use the menu bar icon to reopen it.');
      return;
    } catch (error) { console.error(`Could not launch the app (${error instanceof Error ? error.message : String(error)}). Opening the browser dashboard.`); }
  }
  if (!runtime.installed) console.log('Tip: run `cftk tray` once to get a menu bar icon and a native settings window.');
  if (!flag('--no-open')) console.log((await launchBrowser(client.info.url)).message);
}

const bundleConfig = { version: packageVersion, nodePath, cliPath, dataDir };

async function launchDesktop(binary: string, openWindow: boolean): Promise<void> {
  const options = { binary, dataDir, nodePath, cliPath, openWindow };
  if (process.platform === 'darwin' && bundleIsCurrent(bundleConfig)) {
    try { await launchTray({ ...options, appBinary: appBundleBinary() }); return; }
    catch { /* Retry with the downloaded runtime. */ }
  }
  await launchTray(options);
}

/** Keeps ~/Applications/Cloudflare Tool Kit.app in sync with this CLI so it can be kept in the Dock. */
async function ensureMacApp(binary: string, force = false): Promise<void> {
  if (process.platform !== 'darwin') return;
  if (!force && bundleIsCurrent(bundleConfig)) return;
  try {
    const target = await installAppBundle({ electronBinary: binary, config: bundleConfig });
    console.log(`Installed ${target}. Open it from Launchpad or Spotlight; while it runs, right-click its Dock icon → Options → Keep in Dock.`);
    if (removeLegacyAppBundle()) console.log('Removed Cloudflare Tunnel Kit.app from before the rename. If it was in the Dock, keep the new app there instead.');
  } catch (error) { console.log(`Could not create the macOS app (${error instanceof Error ? error.message : String(error)}). The menu bar app still works.`); }
}

async function tray() {
  let runtime = runtimeStatus(paths.runtimeDir);
  if (!runtime.current) {
    const reason = runtime.installed ? `The desktop runtime is ${runtime.version}; this version of cftk uses Electron ${ELECTRON_VERSION}.` : `The menu bar app needs the Electron ${ELECTRON_VERSION} runtime (about 100 MB, stored in ${paths.runtimeDir}).`;
    console.log(reason);
    if (!await confirm('Download and install it now?')) { console.log('Cancelled. `cftk ui --browser` opens the dashboard in your browser instead.'); return; }
    runtime = await installRuntime({ runtimeDir: paths.runtimeDir, nodePath });
  }
  await ensureMacApp(runtime.binary!, flag('--reinstall-app'));
  await ensureDaemon({ tray: false });
  const delay = Number(value('--delay') ?? 0); if (delay > 0) await new Promise(resolve => setTimeout(resolve, Math.min(delay, 30_000)));
  await launchDesktop(runtime.binary!, !flag('--background'));
  console.log('Cloudflare Tool Kit is in the menu bar. Closing the window keeps tunnels running.');
}

async function daemon(sub = 'status') {
  if (sub === 'run') {
    const { runDaemon } = await import('../daemon/daemon.js');
    process.exit(await runDaemon({ dataDir, version: packageVersion, nodePath, cliPath, port: resolveUiPort(), tray: !flag('--no-tray'), echo: Boolean(stdout.isTTY) }));
  }
  if (sub === 'start') { const client = await ensureDaemon(); return print({ running: true, pid: client.info.pid, url: client.info.url, version: client.info.version }); }
  if (sub === 'stop' || sub === 'restart') {
    const client = await connectDaemon(dataDir);
    if (client) {
      await client.post('/api/daemon/shutdown', { resume: sub === 'restart' });
      for (let attempt = 0; attempt < 100 && pidAlive(client.info.pid); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
      console.log(sub === 'restart' ? 'Background service stopped; running tunnels will be started again.' : 'Background service stopped. Running tunnels were stopped.');
    } else console.log('The background service is not running.');
    // A service from before the rename kept the old data folder in use; now that it stopped, it can move.
    dataDir = resolveDataDir(); paths = appPathsFor(dataDir);
    if (sub === 'restart') return daemon('start');
    return;
  }
  if (sub === 'status') {
    const client = await connectDaemon(dataDir); const autostart = await createAutostartBackend().status();
    return print(client ? { running: true, pid: client.info.pid, url: client.info.url, version: client.info.version, startedAt: client.info.startedAt, launchAtLogin: autostart.enabled, logs: paths.logsDir } : { running: false, launchAtLogin: autostart.enabled, logs: paths.logsDir });
  }
  throw new Error(`Unknown daemon command "${sub}". Use run, start, stop, restart, or status.`);
}

async function autostart(sub = 'status') {
  const service = localService();
  try {
    if (sub === 'status') return print(await service.autostartStatus());
    if (sub !== 'enable' && sub !== 'disable') throw new Error(`Unknown autostart command "${sub}". Use enable, disable, or status.`);
    const status = await service.setAutostart(sub === 'enable');
    print(status);
    if (sub === 'enable') console.log('The background service now starts at login. If it was already running, it keeps running until you stop it.');
  } finally { service.close(); }
}

async function account(sub = 'list') {
  const service = localService();
  try {
    const id = args[2];
    if (sub === 'list') return print(service.listAccounts());
    if (sub === 'discover') return print(service.discoverAccounts());
    if (sub === 'import') {
      if (flag('--all')) { const imported = service.accounts!.importAll(); if (!service.getSettings().defaultAccountId && imported[0]) service.setDefaultAccount(imported[0].id); return print({ imported }); }
      if (!id) throw new Error('Name a certificate from `cftk account discover` (for example cert.pem.work) or pass --all.');
      return print(service.importAccount({ candidateId: id, label: value('--label') }));
    }
    if (sub === 'login') {
      const job = service.startAccountLogin({ label: value('--label'), accountId: value('--account') });
      console.log('Opening Cloudflare sign-in in your browser. This sign-in does not touch ~/.cloudflared/cert.pem.');
      let shown = false;
      for (;;) {
        const current = service.getAccountLogin(job.id);
        if (!shown && current.loginUrl) { console.log(`If the browser did not open, visit:\n${current.loginUrl}`); shown = true; }
        if (current.state !== 'running') { if (current.state === 'failed') { process.exitCode = 1; return print({ error: current.error }); } return print(service.listAccounts().accounts.find((item: any) => item.id === current.accountId)); }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    if (sub === 'token') return await accountToken(service, args[2] ?? 'status', args[3] ?? value('--account'));
    if (!id) throw new Error(`Pass an account id: cftk account ${sub} <id>. List ids with \`cftk account list\`.`);
    if (sub === 'verify') return print(await service.verifyAccount(id));
    if (sub === 'rename') return print(service.renameAccount(id, args[3]));
    if (sub === 'remove') { service.removeAccount(id); return console.log('Account removed.'); }
    if (sub === 'default') return print(service.setDefaultAccount(id));
    throw new Error(`Unknown account command "${sub}".`);
  } finally { service.close(); }
}

/** The Access API token is read from the terminal (hidden) or stdin, never from an argument that shell history would keep. */
async function accountToken(service: any, action: string, accountId?: string) {
  if (action === 'status') return printTokenFeatures(flag('--offline') ? service.accessTokenStatus(accountId) : await service.checkAccountToken(accountId));
  if (action === 'clear') { const removed = service.clearAccessToken(accountId ?? ''); return console.log(removed ? 'Removed the saved Access API token.' : 'No Access API token was saved for this account.'); }
  if (action !== 'set') throw new Error('Usage: cftk account token set|status|clear [ACCOUNT]');
  console.error('Create a token at https://dash.cloudflare.com/profile/api-tokens with the permissions for what you use:\n  Access (protect custom domains): Access: Apps and Policies → Edit, Access: Service Tokens → Edit\n  Alerts (tunnel health to Telegram): Notifications → Edit\n  Offline page: Workers Scripts → Edit (account), Workers Routes → Edit and Zone → Read (zone)\n  Traffic numbers: Zone → Read and Analytics → Read (zone)\n  No cache: Cache Rules → Edit and Zone → Read, optionally Cache Purge → Purge (zone)\n  WAF: Zone WAF → Edit and Zone → Read (zone)\n  Hostname routes (private names for WARP): Cloudflare Tunnel → Edit, optionally Zero Trust → Read (account)\nThen paste it here. It is checked with Cloudflare and saved only on this computer.');
  const token = await readSecret('API token: ');
  if (!token) throw new Error('No token was entered.');
  const saved = await service.saveAccountToken(accountId ?? '', token);
  console.log(`Saved the API token for ${saved.label}.`);
  printTokenFeatures(saved);
  const status = service.accessTokenStatus(accountId);
  if (status.source === 'env') console.log('Note: CLOUDFLARE_API_TOKEN is set in this shell and takes precedence over the saved token.');
}

function printTokenFeatures(result: any) {
  if (flag('--json') || !('access' in result)) return print(result);
  if (result.source) console.log(`API token for ${result.label}: ${result.source === 'env' ? 'from CLOUDFLARE_API_TOKEN' : 'saved on this computer'}`);
  const line = (name: string, value: string) => console.log(`  ${value === 'ready' ? '✓' : '✗'} ${name}${value === 'ready' ? '' : `: ${value}`}`);
  line('Access', result.access); line('Alerts', result.alerts); line('Offline page (Workers)', result.workers); line('No cache (Cache Rules)', result.cache); if (result.waf !== undefined) line('WAF (custom and rate limiting rules)', result.waf); line('Traffic numbers (Analytics)', result.analytics);
  console.log('  Checked by reading only. Turning a feature on is the first time edit permissions are used: the offline page needs\n  Workers Scripts → Edit and Workers Routes → Edit, no cache needs Cache Rules → Edit, WAF needs Zone WAF → Edit.');
}

async function readSecret(prompt: string): Promise<string> {
  if (!stdin.isTTY) { let data = ''; for await (const chunk of stdin) data += chunk; return data.trim(); }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let input = '';
    const done = (result?: string) => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stderr.write('\n'); result === undefined ? reject(new Error('Cancelled.')) : resolve(result.trim()); };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') return done(input);
        if (char === '\u0003') return done();
        if (char === '\u007f' || char === '\b') input = input.slice(0, -1); else if (char >= ' ') input += char;
      }
    };
    stdin.setRawMode(true); stdin.resume(); stdin.on('data', onData);
  });
}

/** Positional arguments after the subcommand, skipping flags and their values. */
function positionals(start: number): string[] {
  const result: string[] = [];
  for (let index = start; index < args.length; index++) { if (args[index].startsWith('-')) { if (VALUE_FLAGS.has(args[index])) index++; continue; } result.push(args[index]); }
  return result;
}

function printCredentials(created: any, verb: string) {
  if (flag('--json')) return print(created);
  console.log(`${verb} service token "${created.name}" (id ${created.id}).\n`);
  console.log(`CF-Access-Client-Id: ${created.clientId}`);
  console.log(`CF-Access-Client-Secret: ${created.clientSecret}\n`);
  console.log('The secret is shown only this once. Store it in your CI or app secrets now.');
  console.log(`Allow it on a project with: cftk access protect PROJECT --allow-token ${created.id}`);
}

/** Cloudflare Access for custom-domain projects. Runs in this process, so secrets never cross the local HTTP service. */
async function accessCommand(sub = 'status') {
  if (!['status', 'protect', 'off', 'tokens', 'token'].includes(sub)) throw new Error(`Unknown access command "${sub}". Use status, protect, off, tokens, or token.`);
  const service = localService();
  try {
    const account = value('--account');
    if (sub === 'tokens') {
      const { clients } = await service.listAccessClients(account);
      if (flag('--json')) return print(clients);
      if (!clients.length) return console.log('No service tokens yet. Create one with `cftk access token create NAME`.');
      console.log(`${pad('ID', 37)} ${pad('NAME', 24)} ${pad('EXPIRES', 12)} USED BY`);
      for (const item of clients) console.log(`${pad(item.id, 37)} ${pad(item.name, 24)} ${pad(item.expiresAt?.slice(0, 10) ?? '-', 12)} ${item.projects.length ? item.projects.map((id: string) => id.slice(0, 8)).join(', ') : '-'}`);
      return;
    }
    if (sub === 'token') {
      const [action, target] = positionals(2);
      if (action === 'create') return printCredentials(await service.createAccessClient(account, target, value('--duration')), 'Created');
      if (!target || !['rotate', 'revoke'].includes(action)) throw new Error('Usage: cftk access token create NAME | rotate ID | revoke ID [--account ID]');
      if (action === 'rotate') {
        if (!await confirm(`Rotate service token ${target}? Its current secret stops working immediately.`)) return console.log('Cancelled.');
        return printCredentials(await service.rotateAccessClient(account, target), 'Rotated');
      }
      if (!await confirm(`Revoke service token ${target}? Projects that allow it are updated first, then it is deleted in Cloudflare.`)) return console.log('Cancelled.');
      return print(await service.revokeAccessClient(account, target));
    }
    const [reference] = positionals(2);
    const projectId = service.resolveProjectId(reference ?? value('--project') ?? process.cwd());
    if (sub === 'status') return print(service.accessStatus(projectId));
    if (sub === 'protect') {
      const input: Record<string, unknown> = {};
      if (args.includes('--allow-email')) input.emails = value('--allow-email') ?? '';
      if (args.includes('--allow-token')) input.clients = value('--allow-token') ?? '';
      const result = await service.protectProject(projectId, input);
      for (const warning of result.warnings ?? []) console.error(`Warning: ${warning}`);
      return print(result);
    }
    if (sub === 'off') {
      const status = service.accessStatus(projectId);
      if (!status.protected) return console.log('This project is not protected by Cloudflare Access.');
      if (!await confirm(`Remove Access protection from ${status.hostname}? Anyone with the URL can open it again.`)) return console.log('Cancelled.');
      return print(await service.unprotectProject(projectId));
    }
  } finally { service.close(); }
}

/** Tunnel health alerts sent by Cloudflare to Telegram. The bot token is read like a password and never saved here. */
async function alertsCommand(sub = 'status') {
  if (!['status', 'telegram', 'off'].includes(sub)) throw new Error(`Unknown alerts command "${sub}". Use status, telegram, or off.`);
  const service = localService();
  try {
    const account = value('--account');
    if (sub === 'status') {
      const status = await service.alertsStatus(account);
      if (flag('--json')) return print(status);
      if (!status.enabled) return console.log(`Tunnel health alerts are off for ${status.label}. Turn them on with \`cftk alerts telegram\`.`);
      console.log(`Tunnel health alerts for ${status.label}: Telegram chat ${status.chat}, since ${status.createdAt?.slice(0, 10)}.`);
      if (status.remoteError) console.log(`Could not check Cloudflare: ${status.remoteError}`);
      else if (status.remote && !status.remote.policyFound) { process.exitCode = 1; console.log('Cloudflare no longer has this alert. Run `cftk alerts telegram` again.'); }
      else if (status.remote) console.log(`Last delivered: ${status.remote.lastSuccess ?? 'not yet'}${status.remote.lastFailure ? `. Last failure: ${status.remote.lastFailure}` : ''}`);
      return;
    }
    if (sub === 'off') {
      if (!await confirm('Remove the tunnel health alert and its Telegram webhook from Cloudflare?')) return console.log('Cancelled.');
      const result = await service.disableAlerts(account);
      return console.log(result.removed ? `Tunnel health alerts are off for ${result.label}.` : 'No alerts were set up for this account.');
    }
    console.error('1. In Telegram, open @BotFather, send /newbot, and copy the bot token.\n2. Send your bot any message (or add it to a group and post there).\nCloudflare will post Healthy, Degraded, Down and Inactive changes for every tunnel in this account to that chat.');
    const botToken = await readSecret('Bot token: ');
    if (!botToken) throw new Error('No bot token was entered.');
    let chatId = value('--chat');
    if (!chatId) {
      const chats = await service.telegramChats(botToken);
      if (!chats.length) throw new Error('The bot has no messages yet. Send it a message in Telegram, then run this again, or pass --chat CHAT_ID.');
      if (chats.length === 1) chatId = chats[0].id;
      else {
        if (!stdin.isTTY) throw new Error(`The bot is in several chats. Pass one with --chat: ${chats.map((chat: any) => `${chat.id} (${chat.title})`).join(', ')}`);
        chats.forEach((chat: any, index: number) => console.error(`  ${index + 1}. ${chat.title} (${chat.type}, ${chat.id})`));
        const rl = createInterface({ input: stdin, output: process.stderr });
        try { const pick = Number((await rl.question('Send alerts to chat number: ')).trim()); chatId = chats[pick - 1]?.id; } finally { rl.close(); }
        if (!chatId) throw new Error('No chat was chosen.');
      }
      console.error(`Using chat ${chats.find((chat: any) => chat.id === chatId)?.title ?? chatId}.`);
    }
    const status = await service.setupTelegramAlerts(account, { botToken, chatId: chatId! });
    console.log(`Tunnel health alerts for ${status.label} now go to Telegram chat ${status.chat}. A test message was sent there.`);
  } finally { service.close(); }
}

/** `cftk offline on|off|status [PROJECT]`: an offline page served by a Cloudflare Worker while the tunnel is down. */
async function offlineCommand(sub = 'status') {
  if (!['status', 'on', 'off'].includes(sub)) throw new Error(`Unknown offline command "${sub}". Use status, on, or off.`);
  const service = localService();
  try {
    const [reference] = positionals(2);
    const projectId = service.resolveProjectId(reference ?? value('--project') ?? process.cwd());
    if (sub === 'status') {
      const status = service.offlineStatus(projectId);
      if (flag('--json')) return print(status);
      if (status.enabled) return console.log(`${status.hostname} shows "${status.title}" when the tunnel is down (Worker ${status.script}, since ${status.createdAt?.slice(0, 10)}).\nMessage: ${status.message}`);
      return console.log(status.available ? `No offline page for ${status.hostname}. Turn it on with \`cftk offline on\`.` : status.reason);
    }
    if (sub === 'off') {
      const status = service.offlineStatus(projectId);
      if (!status.enabled) return console.log('This project has no offline page.');
      if (!await confirm(`Remove the offline page from ${status.hostname}? Its Worker and route are deleted in Cloudflare.`)) return console.log('Cancelled.');
      const result = await service.disableOfflinePage(projectId);
      return console.log(`Removed the offline page from ${result.hostname}.`);
    }
    const input: Record<string, unknown> = {};
    if (args.includes('--title')) input.title = value('--title') ?? '';
    if (args.includes('--message')) input.message = value('--message') ?? '';
    const before = service.offlineStatus(projectId);
    if (!before.enabled && !await confirm(`Put a Cloudflare Worker in front of ${before.hostname ?? 'this project'}? It passes every request through and shows the offline page only when the tunnel is down.`)) return console.log('Cancelled.');
    const result = await service.enableOfflinePage(projectId, input);
    for (const warning of result.warnings ?? []) console.error(`Note: ${warning}`);
    if (flag('--json')) return print(result);
    console.log(`${before.enabled ? 'Updated' : 'Turned on'} the offline page for ${result.hostname}: "${result.title}".`);
  } finally { service.close(); }
}

/** `cftk cache on|off|status [PROJECT]`: a Cache Rule that bypasses Cloudflare's cache for the hostname. */
async function cacheCommand(sub = 'status') {
  if (!['status', 'on', 'off'].includes(sub)) throw new Error(`Unknown cache command "${sub}". Use status, on, or off.`);
  const service = localService();
  try {
    const [reference] = positionals(2);
    const projectId = service.resolveProjectId(reference ?? value('--project') ?? process.cwd());
    if (sub === 'status') {
      const status = service.noCacheStatus(projectId);
      if (flag('--json')) return print(status);
      if (status.enabled) return console.log(`Cloudflare does not cache ${status.hostname} (since ${status.createdAt?.slice(0, 10)}). Turn caching back on with \`cftk cache off\`.`);
      return console.log(status.available ? `Cloudflare caches ${status.hostname} normally. Turn it off while developing with \`cftk cache on\`.` : status.reason);
    }
    if (sub === 'off') {
      const result = await service.disableNoCache(projectId);
      return console.log(result.removed ? `Removed the no-cache rule; Cloudflare caches ${result.hostname} normally again.` : 'This project has no no-cache rule.');
    }
    const result = await service.enableNoCache(projectId, { purge: !flag('--no-purge') });
    for (const warning of result.warnings ?? []) console.error(`Note: ${warning}`);
    if (flag('--json')) return print(result);
    console.log(`Cloudflare no longer caches ${result.hostname}.`);
  } finally { service.close(); }
}

/** `cftk replica [PROJECT] [--out DIR] [--origin URL] [--force]`: files for a second connector. */
async function replicaCommand() {
  const service = localService();
  try {
    const projectId = service.resolveProjectId(positionals(1)[0] ?? value('--project') ?? process.cwd());
    const project = await service.getProject(projectId);
    const dir = value('--out') ?? path.join(process.cwd(), `cftunnel-replica-${String(project.tunnel?.name ?? 'tunnel').toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`);
    const result = await service.writeReplica(projectId, dir, { origin: value('--origin'), force: flag('--force') });
    if (flag('--json')) return print(result);
    console.log(`Wrote ${result.files.join(', ')} to ${result.dir}`);
    for (const warning of result.warnings) console.log(`! ${warning}`);
    console.log('On the other machine, in that folder: `docker compose up -d`, or follow README.txt for systemd.');
    console.log(`Then \`cftk connectors ${projectId.slice(0, 8)}\` here should list two connectors.`);
  } finally { service.close(); }
}

/** `cftk connectors [PROJECT] [--json]`: connectors Cloudflare sees for a tunnel. */
async function connectorsCommand() {
  // The background service knows which connector runs here; an older one without this API falls back to a local read.
  const running = await connectCurrentDaemon();
  let service = running ? remoteService(running) : localService();
  try {
    const projectId = await service.resolveProjectId(positionals(1)[0] ?? value('--project') ?? process.cwd());
    let connectors: any[]; let unknown = false;
    try { ({ connectors } = await service.connectors(projectId)); }
    catch (error) { if (!service.remote) throw error; service.close(); service = localService(); unknown = true; ({ connectors } = await service.connectors(projectId)); }
    if (flag('--json')) return print(connectors);
    if (!connectors.length) return console.log('No connector is running for this tunnel anywhere.');
    for (const connector of connectors) {
      const where = unknown ? 'connector' : connector.here ? 'this computer' : 'another machine';
      const since = connector.runAt ? `, since ${new Date(connector.runAt).toLocaleString()}` : '';
      console.log(`${pad(where, 16)} ${connector.connections} connection${connector.connections === 1 ? '' : 's'} (${connector.colos.join(', ') || '-'})  cloudflared ${connector.version ?? '?'} ${connector.arch ?? ''}${connector.originIp && !connector.here ? `  from ${connector.originIp}` : ''}${since}`);
    }
    const others = connectors.filter((connector: any) => !connector.here).length;
    if (unknown) console.log('The background service is older than this cftk, so it cannot say which connector is this computer. Restart it after updating.');
    else if (others && !connectors.some((connector: any) => connector.here)) console.log('This computer does not run it right now; the hostname is served by the other machine.');
  } finally { service.close(); }
}

/** `cftk quota [--json]`: Cloudflare limits used per account and zone. */
async function quotaCommand() {
  const service = localService();
  try {
    if (!flag('--json')) console.error('Asking Cloudflare… (read only)');
    const report = await service.quota();
    if (flag('--json')) return print(report);
    if (!report.accounts.length) return console.log('No custom-domain projects yet, so nothing uses Cloudflare limits.');
    const n = (value: number) => value.toLocaleString('en-US');
    const bar = (used: number, limit: number) => { const filled = Math.min(10, Math.round(used / limit * 10)); return `${'■'.repeat(filled)}${'□'.repeat(10 - filled)}`; };
    const rules = (label: string, usage: any) => {
      if (usage.error) return `  ${label.padEnd(20)} could not read: ${usage.error}`;
      const mine = usage.ours ? ` (${usage.ours} by cftk)` : '';
      return usage.limit === undefined ? `  ${label.padEnd(20)} ${usage.used} used${mine}` : `  ${label.padEnd(20)} ${bar(usage.used, usage.limit)} ${usage.used} of ${usage.limit}${mine}`;
    };
    const features = (project: any) => [project.access && 'Access', project.offline && 'offline page', project.noCache && 'no cache', project.waf && 'WAF'].filter(Boolean).join(', ') || '—';
    for (const account of report.accounts) {
      console.log(`\n${account.label}`);
      if (account.error) { console.log(`  ${account.error}`); continue; }
      const workers = account.workers;
      if (workers && 'error' in workers) console.log(`  Worker requests today could not be read: ${workers.error}`);
      else if (workers) console.log(`  Worker requests today ${bar(workers.requests, workers.limit)} ${n(workers.requests)} of ${n(workers.limit)} (Workers Free; resets at midnight UTC)`);
      for (const zone of account.zones) {
        console.log(`\n  ${zone.name}  ${zone.planName ?? zone.plan ?? ''}`);
        console.log(rules('WAF custom rules', zone.customRules).replace(/^ {2}/, '    '));
        console.log(rules('Rate limiting rules', zone.rateLimitRules).replace(/^ {2}/, '    '));
        console.log(rules('Cache Rules', zone.cacheRules).replace(/^ {2}/, '    '));
        if (zone.plan !== 'free') console.log('    Limits depend on the plan; see Cloudflare\'s dashboard.');
        const width = Math.max(...zone.projects.map((project: any) => project.hostname.length));
        for (const project of zone.projects) console.log(`    ${project.hostname.padEnd(width)}  ${features(project)}`);
        for (const warning of zone.warnings) console.log(`    ! ${warning}`);
      }
      for (const project of account.projects) console.log(`  ${project.hostname}  (zone not found)`);
      for (const warning of account.warnings) console.log(`  ! ${warning}`);
    }
  } finally { service.close(); }
}

/** `cftk waf status|set|off|repair [PROJECT]`: WAF presets for a custom domain. */
async function wafCommand(sub = 'status') {
  if (!['status', 'set', 'off', 'repair'].includes(sub)) throw new Error(`Unknown waf command "${sub}". Use status, set, off, or repair.`);
  const service = localService();
  try {
    const [reference] = positionals(2);
    const projectId = service.resolveProjectId(reference ?? value('--project') ?? process.cwd());
    const describe = (status: any) => {
      if (!status.enabled) return status.available ? `No WAF presets for ${status.hostname}. Example: \`cftk waf set --scanners on --login-limit on\`.` : status.reason;
      const lines = [`WAF for ${status.hostname}:`,
        `  Block scanners   ${status.blockScanners ? 'on (/wp-admin, /.env, /.git, /phpmyadmin and similar)' : 'off'}`,
        `  Countries        ${status.countries.length ? `only ${status.countries.join(', ')} (verified bots such as search engines still pass)` : 'all'}`,
        `  Login limit      ${status.loginLimit ? `${status.loginLimit.requests} requests per 10 s per IP to ${status.loginLimit.paths.join(', ')}, then blocked for 10 s` : 'off'}`];
      if (status.loginLimit && status.loginLimitAlsoCovers.length) lines.push(`  The login limit also covers ${status.loginLimitAlsoCovers.join(', ')}: Free rate limits cannot match one hostname.`);
      return lines.join('\n');
    };
    if (sub === 'status') { const status = service.wafStatus(projectId); return flag('--json') ? print(status) : console.log(describe(status)); }
    if (sub === 'off') { const result = await service.disableWaf(projectId); return console.log(result.removed ? `Removed the WAF presets for ${result.hostname}.` : 'This project has no WAF presets.'); }
    if (sub === 'repair') { const result = await service.repairWaf(projectId); return console.log(`Rebuilt the cftk WAF rules for the zone of ${result.hostname}.`); }
    const toggle = (name: string) => { const raw = value(name); if (raw === undefined) return undefined; if (['on', 'true', 'yes'].includes(raw)) return true; if (['off', 'false', 'no'].includes(raw)) return false; throw new Error(`${name} takes on or off.`); };
    const input: any = {};
    const scanners = toggle('--scanners'); if (scanners !== undefined) input.blockScanners = scanners;
    const countries = value('--countries'); if (countries !== undefined) input.countries = ['off', 'all', 'none', ''].includes(countries.toLowerCase()) ? [] : countries;
    const login = toggle('--login-limit');
    if (login === false) input.loginLimit = null;
    else if (login || value('--login-paths') !== undefined || value('--login-requests') !== undefined) input.loginLimit = { paths: value('--login-paths'), requests: value('--login-requests') };
    if (!Object.keys(input).length) throw new Error('Nothing to change. Use --scanners on|off, --countries VN,SG|off, or --login-limit on|off (with --login-paths and --login-requests).');
    const result = await service.setWaf(projectId, input);
    // The status printed below already names the other hostnames the login limit covers.
    for (const warning of (result.warnings ?? []).filter((warning: string) => !warning.startsWith('The login limit also applies'))) console.error(`Note: ${warning}`);
    if (flag('--json')) return print(result);
    console.log(describe(result));
  } finally { service.close(); }
}

/** `cftk stats [PROJECT] [--hours N]`: edge traffic for a custom domain. */
async function statsCommand() {
  const [reference] = positionals(1);
  const service = localService();
  try {
    const projectId = service.resolveProjectId(reference ?? value('--project') ?? process.cwd());
    const stats = await service.projectTraffic(projectId, value('--hours') ?? 24);
    if (flag('--json')) return print(stats);
    const n = (count: number) => count.toLocaleString('en-US');
    const pct = (rate: number) => rate ? ` (${(rate * 100).toFixed(rate < 0.01 ? 2 : 1)}%)` : '';
    console.log(`${stats.hostname}: last ${stats.hours} hour${stats.hours === 1 ? '' : 's'}`);
    if (!stats.requests) return console.log('  No requests reached Cloudflare for this hostname in that time.');
    console.log(`  Requests ${n(stats.requests)}   Visits ${n(stats.visits)}   Data ${formatBytes(stats.bytes)}`);
    console.log(`  2xx ${n(stats.classes['2xx'])} · 3xx ${n(stats.classes['3xx'])} · 4xx ${n(stats.classes['4xx'])}${pct(stats.clientErrorRate)} · 5xx ${n(stats.classes['5xx'])}${pct(stats.serverErrorRate)}`);
    if (stats.topErrors.length) console.log(`  Top errors: ${stats.topErrors.map((item: any) => `${item.status} ×${n(item.count)}`).join(', ')}`);
    console.log(`  Per hour (UTC ${stats.hourly[0]?.hour.slice(11, 16)} → now): ${sparkline(stats.hourly.map((item: any) => item.count))}`);
    const details = stats.details;
    if (details) {
      const share = (rate: number) => rate >= 0.995 ? '100%' : rate >= 0.01 ? `${Math.round(rate * 100)}%` : '<1%';
      if (details.errorPaths.length) {
        console.log('\n  Paths that failed most');
        const width = Math.max(...details.errorPaths.map((item: any) => n(item.count).length));
        for (const item of details.errorPaths.slice(0, 8)) console.log(`    ${item.status}  ${n(item.count).padStart(width)}  ${shorten(item.path, 70)}`);
      }
      console.log('');
      if (details.countries.length) console.log(`  Countries      ${details.countries.map((item: any) => `${item.country || '??'} ${share(item.share)}`).join(' · ')}`);
      if (details.origin) console.log(`  App response   ${n(details.origin.p50)} ms typical, ${n(details.origin.p95)} ms for the slowest 5%`);
      if (details.cacheHitRate !== undefined) console.log(`  Cache          ${share(details.cacheHitRate)} of cacheable requests served by Cloudflare`);
      else if (details.cache.length) console.log('  Cache          nothing was served from Cloudflare\'s cache');
      console.log(`  Verified bots  ${details.bots.total ? `${n(details.bots.total)} (${details.bots.categories.map((item: any) => `${item.category} ${n(item.count)}`).join(', ')})` : 'none'}`);
      for (const finding of details.findings) console.log(`\n  → ${finding}`);
    }
    if (stats.classes['5xx'] && stats.topErrors.some((item: any) => [502, 503, 504, 530].includes(item.status)) && !details?.findings.some((finding: string) => finding.includes('530'))) console.log('  5xx such as 502 or 530 usually mean the app or the tunnel was down. 503 also counts the offline page.');
  } finally { service.close(); }
}

function shorten(text: string, max: number): string { return text.length <= max ? text : `${text.slice(0, max - 1)}…`; }

function sparkline(values: number[]): string {
  const bars = '▁▂▃▄▅▆▇█'; const max = Math.max(...values, 0);
  return values.map(count => !count ? ' ' : bars[Math.min(bars.length - 1, Math.floor((count / max) * (bars.length - 1)))]).join('');
}

/** `cftk doctor [PROJECT] [--deep] [--json]`: local checks, plus Cloudflare checks with --deep or a project. */
async function doctorCommand() {
  const [reference] = positionals(1);
  // Ask the background service when it runs: only it knows which connectors are running, and doctor's
  // "stopped here but Cloudflare lists connections" check would otherwise flag live tunnels as stale.
  const running = await connectCurrentDaemon();
  const service = running ? remoteService(running) : localService();
  try {
    const projectId = reference ? await service.resolveProjectId(reference) : undefined;
    const deep = flag('--deep') || Boolean(projectId);
    if (deep && !flag('--json')) console.error('Asking Cloudflare… (read only)');
    const report = await service.doctor({ deep, projectId });
    if (!report.ok) process.exitCode = 1;
    if (flag('--json')) return print(report);
    const mark: Record<string, string> = { passed: '✓', warning: '!', failed: '✗', skipped: '-' };
    let scope: string | undefined = '';
    for (const check of report.checks) {
      if (check.scope !== scope) { scope = check.scope; console.log(`\n${scope ?? 'This computer'}`); }
      console.log(`  ${mark[check.state] ?? '?'} ${check.name}: ${check.detail}`);
      if (check.fix && check.state !== 'passed') console.log(`      → ${check.fix}`);
    }
    const counts = ['failed', 'warning'].map(state => [state, report.checks.filter((check: any) => check.state === state).length] as const).filter(([, count]) => count);
    console.log(`\n${counts.length ? counts.map(([state, count]) => `${count} ${state === 'failed' ? 'failed' : `warning${count === 1 ? '' : 's'}`}`).join(', ') : 'All checks passed'}.${deep ? '' : ' Run `cftk doctor --deep` to check Cloudflare too.'}`);
  } finally { service.close(); }
}

async function networkCommand(sub = 'list') {
  if (!['list', 'add', 'remove'].includes(sub)) throw new Error(`Unknown network command "${sub}". Use list, add, or remove.`);
  const rest = positionals(2);
  // The CIDR is the last positional; the project is optional and defaults to the current folder.
  const target = sub === 'list' ? undefined : rest.at(-1);
  const reference = sub === 'list' ? rest[0] : rest.length > 1 ? rest[0] : undefined;
  if (sub !== 'list' && !target) throw new Error(`Usage: cftk network ${sub} [PROJECT] ${sub === 'add' ? 'CIDR|HOSTNAME [--vnet NAME] [--allow-public]' : 'CIDR|HOSTNAME|ROUTE_ID'}`);
  const service = localService();
  try {
    const projectId = service.resolveProjectId(reference ?? value('--project') ?? process.cwd());
    if (sub === 'list') {
      const { routes } = await service.listNetworkRoutes(projectId);
      let hostnames: any[] = []; let hostnameNote: string | undefined;
      try { hostnames = (await service.listHostnameRoutes(projectId)).routes; } catch (error) { hostnameNote = error instanceof Error ? error.message : String(error); }
      if (flag('--json')) return print({ routes, hostnames, ...(hostnameNote ? { hostnameError: hostnameNote } : {}) });
      if (!routes.length && !hostnames.length) console.log('No network routes. Add one with `cftk network add CIDR` or `cftk network add HOSTNAME`.');
      if (routes.length) {
        console.log(`${pad('NETWORK', 22)} ${pad('ROUTE ID', 37)} VIRTUAL NETWORK`);
        for (const route of routes) console.log(`${pad(route.network, 22)} ${pad(route.id, 37)} ${route.vnetId ?? '-'}`);
      }
      if (hostnames.length) {
        if (routes.length) console.log('');
        console.log(`${pad('HOSTNAME', 30)} ROUTE ID`);
        for (const route of hostnames) console.log(`${pad(route.hostname, 30)} ${route.id}`);
      }
      if (hostnameNote) console.log(`Hostname routes could not be listed: ${hostnameNote}`);
      return;
    }
    if (sub === 'add' && isRouteHostname(target!)) {
      const result = await service.addHostnameRoute(projectId, target!);
      if (flag('--json')) return print(result);
      console.log(`${result.route.hostname} now goes through this tunnel.`);
      for (const warning of result.warnings) console.log(`! ${warning}`);
      console.log(`On each client: install the Cloudflare One (WARP) app, sign in to your Zero Trust team, then open ${result.route.hostname} directly.`);
      return;
    }
    if (sub === 'add') {
      const result = await service.addNetworkRoute(projectId, target!, { vnet: value('--vnet'), allowPublic: flag('--allow-public') });
      if (flag('--json')) return print(result);
      console.log(`${result.network} now goes through this tunnel.`);
      for (const warning of result.warnings) console.log(`! ${warning}`);
      console.log('On each client: install the Cloudflare One (WARP) app, sign in to your Zero Trust team, then reach the IPs directly.');
      return;
    }
    if (!await confirm(`Remove route ${target}? WARP clients stop reaching it through this computer.`)) return console.log('Cancelled.');
    if (isRouteHostname(target!)) return print(await service.removeHostnameRoute(projectId, target!));
    // A route id could belong to either kind; try the CIDR routes first.
    try { return print(await service.removeNetworkRoute(projectId, target!)); }
    catch (error) {
      if (!/^[0-9a-f-]{36}$/i.test(target!)) throw error;
      return print(await service.removeHostnameRoute(projectId, target!));
    }
  } finally { service.close(); }
}

/** Opens a local port to a TCP custom domain (SSH, RDP, databases) through Cloudflare, with `cloudflared access tcp`. */
async function connectHostCommand() {
  const [hostname] = positionals(1);
  if (!hostname) throw new Error('Usage: cftk connect HOSTNAME [--port PORT] | cftk connect HOSTNAME --ssh-config');
  const service = localService();
  let executable: string; let scheme = 'tcp:';
  try {
    executable = service.executable();
    const project = (await service.listProjects()).find((item: any) => item.hostname === hostname.toLowerCase());
    if (project?.transport) scheme = `${project.transport}:`;
  } finally { service.close(); }
  if (flag('--ssh-config')) { process.stdout.write(`# Add to ~/.ssh/config, then run: ssh USER@${hostname}\n${sshConfigSnippet(hostname, executable)}`); return; }
  const port = value('--port') ? Number(value('--port')) : await freePort();
  const argv = accessTcpArgs(hostname, port);
  console.error(`Listening on 127.0.0.1:${port} → ${argv[3]}. ${clientHint(scheme, port)}.`);
  console.error('If the hostname is protected by Cloudflare Access, a browser opens to sign in (or set TUNNEL_SERVICE_TOKEN_ID and TUNNEL_SERVICE_TOKEN_SECRET). Press Ctrl+C to stop.');
  const child = spawn(executable, argv, { stdio: ['ignore', 'inherit', 'inherit'] });
  const stop = () => child.kill('SIGINT');
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  await new Promise<void>(resolve => {
    child.once('error', error => { console.error(`Could not run cloudflared (${error.message}). Install it, for example with \`brew install cloudflared\`.`); process.exitCode = 1; resolve(); });
    child.once('exit', code => { if (code && code !== 130) process.exitCode = code; resolve(); });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = netServer(); server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
  });
}

async function settings(sub = 'get') {
  const service = localService();
  try {
    if (sub === 'get') {
      const values = service.getSettings() as Record<string, unknown>;
      const key = args[2];
      if (key && !Object.hasOwn(values, key)) throw new Error(`Unknown setting "${key}". Run cftk settings get to list settings.`);
      return print(key ? values[key] : values);
    }
    if (sub === 'set') { if (!args[2] || args[3] === undefined) throw new Error('Usage: cftk settings set KEY VALUE'); return print(service.updateSettings({ [args[2]]: args[3] }).values); }
    throw new Error(`Unknown settings command "${sub}". Use get or set.`);
  } finally { service.close(); }
}

async function update() {
  const service = localService();
  try {
    const state = await service.checkForUpdates();
    print({ current: state.current, latest: state.latest, available: state.available, installKind: state.installKind, cloudflared: state.cloudflared, error: state.error });
    if (flag('--check') || !state.available) return;
    if (state.installKind === 'renamed') return console.log(`Cloudflare Tunnel Kit is now Cloudflare Tool Kit, and this package no longer gets updates. Switch with: ${state.installCommand}`);
    if (state.installKind !== 'global') return console.log(`Update this copy with: ${state.installCommand}`);
    if (!await confirm(`Install cftk ${state.latest} now?`)) return;
    const client = await connectDaemon(dataDir);
    if (client) { print(await client.post('/api/updates/install')); console.log('The background service restarts on the new version and resumes running tunnels.'); }
    else { print(await service.updates!.install()); }
  } finally { service.close(); }
}

/** `cftk` with no arguments: pick the native app, the browser dashboard, or the terminal wizard. */
async function launch() {
  if (!stdin.isTTY) interactiveRequired();
  const running = await connectCurrentDaemon();
  const status = running ? `Background service: running at ${running.info.url}` : 'Background service: not running (it starts automatically)';
  const choice = await chooseLauncher(status);
  if (choice === 'app') return tray();
  if (choice === 'browser') return openUi({ browser: true });
  if (choice === 'terminal') return runWizard(running ? remoteService(running) : remoteService(await ensureDaemon()));
  console.log('Invalid choice. Run `cftk` again and choose 1, 2, or 3.'); process.exitCode = 2;
}

async function dnsCommand(action?: string) {
  const running = await connectCurrentDaemon();
  const service = running ? remoteService(running) : localService();
  try {
    if (action === 'check') { const projectId = value('--project'); if (!projectId) throw new Error('Choose a project with --project ID.'); return print(await service.checkProjectDns(projectId)); }
    if (action === 'flush') {
      if (process.platform === 'darwin' && !flag('--json')) console.log('macOS asks for your password to clear the DNS cache.');
      return print(await service.flushDnsCache());
    }
    console.log('Usage: cftk dns check --project ID | cftk dns flush'); process.exitCode = 2;
  } finally { service.close(); }
}

async function main() {
  if (['help', '--help', '-h'].includes(command)) return help();
  if (command === 'launch') return launch();
  if (['version', '--version', '-v'].includes(command)) return console.log(packageVersion);
  if (command === 'ui') return openUi();
  if (command === 'tray') return tray();
  if (command === 'daemon') return daemon(args[1]);
  if (command === 'autostart') return autostart(args[1]);
  if (command === 'account' || command === 'accounts') return account(args[1]);
  if (command === 'settings') return settings(args[1]);
  if (command === 'access') return accessCommand(args[1]);
  if (command === 'alerts') return alertsCommand(args[1]);
  if (command === 'offline') return offlineCommand(args[1]);
  if (command === 'stats') return statsCommand();
  if (command === 'cache') return cacheCommand(args[1]);
  if (command === 'waf') return wafCommand(args[1]);
  if (command === 'quota') return quotaCommand();
  if (command === 'replica') return replicaCommand();
  if (command === 'connectors') return connectorsCommand();
  if (command === 'connect') return connectHostCommand();
  if (command === 'network') return networkCommand(args[1]);
  if (command === 'update') return update();
  if (command === 'dns') return dnsCommand(args[1]);
  if (command === 'list' || command === 'ls') return listCommand();
  if (command === 'folder' || command === 'tag') return groupingCommand();
  if (command === 'url') return urlCommand();
  if (command === 'logs') return logsCommand();
  if (command === 'edit') return editCommand();
  if (command === 'delete' || command === 'rm') return deleteCommand();
  if (command === 'diag' || command === 'cleanup') return toolCommand(command);
  if (command === 'init' && !stdin.isTTY) interactiveRequired();
  if (command === 'doctor') return doctorCommand();
  // Connectors run inside the background service so they outlive this command.
  const background = async () => remoteService(await ensureDaemon());
  if (command === 'init') return runWizard(flag('--foreground') ? localService() : await background());
  if (command === 'quick' || command === 'create') {
    const mode = command === 'quick' ? 'quick' : 'named';
    const localUrl = value('--url'); const tunnelName = value('--name'); const hostname = value('--hostname');
    const profile = value('--profile') ?? 'custom';
    if (profile !== 'custom' && profile !== 'laravel') throw new Error('Choose --profile custom or laravel.');
    const dryRun = flag('--dry-run');
    if (!localUrl || (mode === 'named' && (!tunnelName || !hostname))) {
      if (dryRun || flag('--yes')) throw new Error(mode === 'quick' ? 'Pass --url URL.' : 'Pass --url URL, --name NAME, and --hostname HOST.');
      if (!stdin.isTTY) interactiveRequired();
      return runWizard(flag('--foreground') ? localService() : await background(), mode);
    }
    if (!dryRun && !flag('--yes') && !stdin.isTTY) interactiveRequired();
    const input = { projectPath: path.resolve(value('--path') ?? '.'), displayName: value('--project-name'), profile, localUrl, tunnelName, hostname, accountId: value('--account'), origin: originFlags(), allowedEmails: allowedEmailsFlag() };
    const service = dryRun || flag('--foreground') ? localService() : await background();
    try {
      const plan = mode === 'quick' ? await service.prepareQuick(input) : await service.prepareNamed(input);
      if (dryRun) return print(plan);
      if (!flag('--yes')) {
        console.log('Review changes:');
        for (const effect of plan.effects) console.log(`  - ${effect}`);
        for (const warning of plan.warnings ?? []) console.log(`  ! ${warning}`);
        if (!await confirm('Confirm and run?')) return;
      }
      return printWorkflowResult(await service.execute(plan.id, plan.confirmations));
    } finally {
      // A foreground connector may still record its exit in the database.
      if (dryRun || !flag('--foreground')) service.close();
    }
  }
  if (['start', 'stop', 'restart', 'status', 'retry'].includes(command)) {
    const bulk = flag('--all') && ['start', 'stop'].includes(command);
    const folder = groupingFlag('--folder');
    if (folder !== undefined && !bulk) throw new Error('--folder requires start or stop with --all.');
    if (bulk && positionals(1).length) throw new Error('Choose either a project or --all.');
    const running = await connectCurrentDaemon();
    const service = running ? remoteService(running) : ['status', 'stop'].includes(command) ? localService() : await background();
    if (bulk) {
      try {
        if (command === 'stop') {
          await service.stopAll({ folder });
          return print({ stopped: true });
        }
        const results = await service.startAll({ folder });
        if (results.some((entry: any) => entry.result?.state === 'failed')) process.exitCode = 1;
        return print({ results });
      } finally { service.close(); }
    }
    let projectId: string | undefined;
    try { projectId = await projectRef(service); } catch (error) { service.close(); throw error; }
    if (!projectId) { service.close(); if (!stdin.isTTY) interactiveRequired(); return runWizard(running ? remoteService(running) : await background()); }
    try {
      const result = command === 'status' ? await service.getProject(projectId)
        : command === 'start' ? await service.start(projectId)
        : command === 'stop' ? await service.stop(projectId)
        : command === 'restart' ? await service.restart(projectId)
        : flag('--replace-dns') ? await service.replaceDns(projectId)
        : await service.retry(projectId);
      printWorkflowResult(result);
    } finally { service.close(); }
    return;
  }
  help(); process.exitCode = 2;
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
