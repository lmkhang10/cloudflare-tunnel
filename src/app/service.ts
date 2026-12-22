import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { replicaFiles } from '../core/replica.js';
import { installedPackage, packageNameCheck } from './package-info.js';
import qrcode from 'qrcode-generator';
import type Database from 'better-sqlite3';
import { appPathsFor, resolveAppPaths } from './paths.js';
import { openStateDatabase } from '../persistence/database.js';
import { StateStore } from '../persistence/store.js';
import { ProcessSupervisor } from '../providers/process-supervisor.js';
import { CloudflaredAdapter } from '../providers/cloudflared.js';
import { CloudflareDnsClient } from '../providers/cloudflare-dns.js';
import { QuickTunnelWorkflow } from '../core/quick-workflow.js';
import { NamedTunnelWorkflow } from '../core/named-workflow.js';
import { AccountService } from './accounts.js';
import { AccessManager } from './access.js';
import { AlertsManager } from './alerts.js';
import { EdgeManager } from './edge.js';
import { ActivityFeed } from './activity.js';
import { resolveSettings, validateSettingsPatch, settingDefinitions, defaultSettings, type AppSettings } from './settings.js';
import { createAutostartBackend, type AutostartBackend } from '../providers/autostart/index.js';
import { findExecutable, withCommonBinDirs } from '../providers/executables.js';
import { UpdateService } from './updates.js';
import { validateTunnelConfig } from '../core/validation.js';
import { checkLocalDns, type LocalDnsResult } from '../core/local-dns.js';
import { flushDnsCache, type DnsFlushResult } from '../providers/dns-cache.js';
import { runtimeStatus } from '../desktop/runtime.js';
import { CLOUDFLARED_FEATURES, normalizeAllowedEmails, normalizeOriginOptions, versionAtLeast, type OriginOptions } from '../core/origin-options.js';
import { metricsAddress, readConnectorId, readReady, type ReadyState } from '../providers/connector-metrics.js';
import { runCommand } from '../providers/command-runner.js';
import { connectCommand, isTcpOrigin } from '../core/tcp-origin.js';
import { normalizeRouteCidr, warpExcludeOverlaps, type HostnameRoute, type NetworkRoute } from '../core/private-network.js';
import { deepChecks, type DoctorCheck } from './doctor.js';
import { checkOrigin } from '../core/origin-check.js';
import type { DnsRecordCheck } from '../providers/cloudflare-dns.js';

const PLAN_TTL_MS = 10 * 60_000;

function normalizeFolder(value: unknown): string {
  if (typeof value !== 'string') throw groupingError('folder', 'Folder must be a string.');
  return value.trim();
}

function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) throw groupingError('tags', 'Tags must be a list of strings.');
  const tags = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== 'string') throw groupingError('tags', 'Tags must be a list of strings.');
    const tag = item.trim();
    if (!tag) continue;
    if ([...tag].length > 32) throw groupingError('tags', 'Each tag must be at most 32 characters.');
    const key = tag.toLowerCase();
    if (!tags.has(key)) tags.set(key, tag);
  }
  if (tags.size > 10) throw groupingError('tags', 'A project can have at most 10 tags.');
  return [...tags.values()];
}

function groupingError(field: string, reason: string): Error {
  return Object.assign(new Error(reason), { issues: [{ field, reason }] });
}

interface PreparedPlan { id: string; kind: 'quick' | 'named'; input: any; effects: string[]; warnings: string[]; confirmations: string[]; createdAt: number; }

/** Shown before every start: a tunnel URL is reachable by anyone who has it unless it is protected. */
const PUBLIC_WARNING = 'Anyone who has the URL can reach this app. Do not share admin panels or data you would not publish.';
const QUICK_LIMITS = 'Quick Tunnels allow up to 200 requests in flight, do not support Server-Sent Events (SSE), and get a new URL on every start.';
/** Where the running CLI lives; used to register launch-at-login and to verify updates. */
export interface RuntimeInfo { nodePath: string; cliPath: string; logsDir: string; desktopRuntimeDir?: string; env?: Record<string, string>; }

export class TunnelKitService {
  private readonly plans = new Map<string, PreparedPlan>();
  private readonly store: any; private readonly supervisor: any; private readonly quickWorkflow: any; private readonly namedWorkflow: any; private readonly cloudflare: any;
  readonly accounts?: AccountService; readonly access?: AccessManager; readonly alerts?: AlertsManager; readonly edge?: EdgeManager; readonly autostart?: AutostartBackend; readonly updates?: UpdateService; readonly feed: ActivityFeed = new ActivityFeed();
  /** The npm name this install updates under (the old name for installs from before the rename). */
  readonly packageName: string;
  private readonly runtime?: RuntimeInfo; private readonly cloudflaredExecutable?: string;
  private activeWorkflows = 0;
  private readonly starting = new Set<string>();
  private readonly localDns = new Map<string, { result?: LocalDnsResult }>();
  private readonly dnsCheck?: (hostname: string) => Promise<LocalDnsResult>; private readonly dnsFlush?: () => Promise<DnsFlushResult>;
  private readonly dnsRecord?: (accountId: string | undefined, hostname: string, tunnelId: string) => Promise<DnsRecordCheck>; private readonly originProbe?: (url: string) => Promise<any>;
  private readonly zoneFor?: (accountId?: string) => Promise<string | undefined>; private readonly zones = new Map<string, string>();
  /** Where each project's connector log is kept on disk, if anywhere. */
  readonly logFileFor?: (projectId: string) => string;
  private readonly diagnosticsDir?: string;
  constructor(options: { store: any; supervisor: any; quickWorkflow: any; namedWorkflow: any; cloudflare: any; database?: Database.Database; accounts?: AccountService; access?: AccessManager; alerts?: AlertsManager; edge?: EdgeManager; autostart?: AutostartBackend; updates?: UpdateService; feed?: ActivityFeed; runtime?: RuntimeInfo; cloudflaredExecutable?: string; dnsCheck?: (hostname: string) => Promise<LocalDnsResult>; dnsFlush?: () => Promise<DnsFlushResult>; zoneFor?: (accountId?: string) => Promise<string | undefined>; dnsRecord?: (accountId: string | undefined, hostname: string, tunnelId: string) => Promise<DnsRecordCheck>; originProbe?: (url: string) => Promise<any>; logFileFor?: (projectId: string) => string; diagnosticsDir?: string; packageName?: string }) {
    this.packageName = options.packageName ?? installedPackage().name;
    Object.assign(this, options); this.database = options.database;
  }
  private readonly database?: Database.Database;

  get busy(): boolean { return this.activeWorkflows > 0; }

  getSettings(): AppSettings { return typeof this.store?.getSettings === 'function' ? resolveSettings(this.store.getSettings()) : { ...defaultSettings }; }
  settingsView() {
    const desktopRuntimeDir = this.runtime?.desktopRuntimeDir;
    return {
      values: this.getSettings(), definitions: settingDefinitions,
      capabilities: {
        platform: process.platform,
        desktopInstalled: Boolean(desktopRuntimeDir && runtimeStatus(desktopRuntimeDir).installed),
        connectorPath: findExecutable(this.executable(), { pathEnv: withCommonBinDirs() }),
      },
    };
  }
  updateSettings(patch: unknown): ReturnType<TunnelKitService['settingsView']> {
    const values = validateSettingsPatch(patch);
    if (values.defaultAccountId) this.store.getAccount(values.defaultAccountId);
    if (values.cloudflaredPath) {
      const executable = findExecutable(values.cloudflaredPath, { pathEnv: withCommonBinDirs() });
      if (!executable) throw new Error('cloudflared was not found at that path, or it is not executable.');
      values.cloudflaredPath = path.resolve(executable);
    }
    this.store.saveSettings(values); return this.settingsView();
  }

  /** The cloudflared binary to run: explicit option, then the settings override, then PATH. */
  executable(): string {
    // Apps opened from the Dock or Finder get a minimal PATH, so also look where Homebrew and installers put cloudflared.
    return this.cloudflaredExecutable ?? (this.getSettings().cloudflaredPath || findExecutable('cloudflared', { pathEnv: withCommonBinDirs() }) || 'cloudflared');
  }
  connectorArgs(kind: 'quick' | 'named'): string[] {
    const settings = this.getSettings();
    // Quick Tunnels announce their URL at info level, so a quieter level would hide it.
    return [...(settings.noAutoupdate ? ['--no-autoupdate'] : []), ...(settings.protocol !== 'auto' ? ['--protocol', settings.protocol] : []), ...(kind === 'named' ? ['--loglevel', settings.logLevel] : [])];
  }

  async listProjects(): Promise<any[]> {
    const labels = new Map<string, string>((this.accounts ? this.store.listAccounts() : []).map((account: any) => [account.id, account.label]));
    const rows = await Promise.all(this.store.listProjects().map(async (project: any) => {
      const tunnel = this.store.getTunnelForProject(project.id);
      let session: any; try { session = this.store.getLatestSession(project.id); } catch {}
      const observed = session ? this.supervisor.status(session.processKey) : { state: 'stopped', logs: '' };
      // Whether the connector holds a connection to Cloudflare, read from its own metrics server.
      const edge: ReadyState | undefined = observed.state === 'running' && observed.metricsAddress ? await readReady(observed.metricsAddress, 500) : undefined;
      const status = this.starting.has(project.id) ? 'Starting' : !existsSync(project.path) ? 'Needs attention' : observed.state === 'running' ? 'Running' : 'Stopped';
      const dns = observed.state === 'running' ? this.localDns.get(project.id)?.result : undefined;
      const dnsWarning = dns && dns.hostname === tunnel?.hostname ? dns.issue : undefined;
      const tcp = tunnel?.kind === 'named' && isTcpOrigin(tunnel.localUrl);
      return { ...project, status, kind: tunnel?.kind, hostname: tunnel?.hostname, tunnelName: tunnel?.name, localUrl: tunnel?.localUrl, transport: tcp ? new URL(tunnel!.localUrl!).protocol.slice(0, -1) : 'http', connect: tcp && tunnel?.hostname ? connectCommand(tunnel.hostname) : undefined, publicUrl: session?.ephemeralUrlExpired ? undefined : session?.ephemeralUrl ?? (observed.state === 'running' && tunnel?.hostname && !tcp ? `https://${tunnel.hostname}` : undefined), processState: observed.state, edge: edge?.state, edgeConnections: edge?.connections, accountId: tunnel?.accountId, accountLabel: tunnel?.accountId ? labels.get(tunnel.accountId) : undefined, hasTunnel: Boolean(tunnel?.uuid), dnsWarning, protected: Boolean(tunnel?.allowedEmails?.length || tunnel?.access), offlinePage: Boolean(tunnel?.offline), noCache: Boolean(tunnel?.noCache), waf: Boolean(tunnel?.waf), origin: tunnel?.origin };
    }));
    return rows;
  }

  /** Accepts an id, a unique id prefix, a display name, or a project folder. */
  resolveProjectId(reference: string): string {
    const value = String(reference ?? '').trim(); if (!value) throw new Error('Name a project: its id, name, or folder.');
    const projects = this.store.listProjects() as any[];
    const exact = projects.find(project => project.id === value); if (exact) return exact.id;
    // Workflows save path.resolve() and relink saves realpath(), so compare both spellings of the folder.
    const folders = new Set([path.resolve(value)]); try { folders.add(realpathSync(path.resolve(value))); } catch {}
    const byPath = projects.filter(project => folders.has(project.path) || (() => { try { return folders.has(realpathSync(project.path)); } catch { return false; } })());
    if (byPath.length === 1) return byPath[0].id;
    if (byPath.length > 1) throw new Error(`The folder "${value}" has more than one project. Use the id or name from \`cftk list\`.`);
    const byName = projects.filter(project => project.displayName.toLowerCase() === value.toLowerCase()); if (byName.length === 1) return byName[0].id;
    const byPrefix = value.length >= 4 ? projects.filter(project => project.id.startsWith(value)) : [];
    if (byPrefix.length === 1) return byPrefix[0].id;
    if (byName.length > 1 || byPrefix.length > 1) throw new Error(`"${value}" matches more than one project. Use the id from \`cftk list\`.`);
    throw new Error(`No project matches "${value}". Run \`cftk list\` to see projects.`);
  }

  async getProject(id: string): Promise<any> {
    const project = this.store.getProject(id); const tunnel = this.store.getTunnelForProject(id);
    let session; try { session = this.store.getLatestSession(id); } catch {}
    const observed = session ? this.supervisor.status(session.processKey) : { state: 'stopped', logs: '' };
    const edge = observed.state === 'running' ? await readReady(observed.metricsAddress) : undefined;
    // Not running, or no metrics server (an older start): report what is known instead of guessing.
    const cloudflareConnector = !edge ? (observed.state === 'running' ? 'unknown' : 'stopped') : edge.state === 'connected' ? `connected (${edge.connections} connection${edge.connections === 1 ? '' : 's'})` : edge.state === 'connecting' ? 'connecting' : 'not responding';
    const events = typeof this.store.listEvents === 'function' ? this.store.listEvents({ projectId: id, limit: 20 }) : [];
    return { ...project, tunnel, session, health: { localProcess: observed.state, cloudflareConnector, edgeConnections: edge?.connections ?? 0, metricsAddress: observed.metricsAddress }, logs: observed.logs || this.projectLogs(id, { lines: 200 }), logFile: this.logFileFor?.(id), events };
  }

  /** The last lines of a project's connector log on disk (kept across service restarts). */
  projectLogs(id: string, options: { lines?: number } = {}): string {
    const file = this.logFileFor?.(id); if (!file || !existsSync(file)) return '';
    const size = statSync(file).size; const length = Math.min(size, 512 * 1024); const buffer = Buffer.alloc(length);
    const fd = openSync(file, 'r'); try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
    const lines = buffer.toString('utf8').split('\n'); if (length < size) lines.shift();
    return lines.slice(-(options.lines ?? 200) - 1).join('\n');
  }

  /** An SVG QR code for the project's current public URL, for opening it on a phone. */
  async publicUrlQr(id: string): Promise<{ url: string; svg: string; text: string }> {
    const project = (await this.listProjects()).find(item => item.id === id);
    if (!project) throw new Error(`Project not found: ${id}`);
    if (!project.publicUrl) throw new Error('Start the project first; it has no public URL yet.');
    const qr = qrcode(0, 'M'); qr.addData(project.publicUrl); qr.make();
    return { url: project.publicUrl, svg: qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }), text: qrText(qr) };
  }

  async prepareQuick(input: any): Promise<PreparedPlan> {
    input = this.checkInput('quick', input);
    if (input.allowedEmails?.length) await this.requireFeature('allowedMail', 'Email-protected Quick Tunnels');
    const effects = [`Start a temporary Quick Tunnel to ${input.localUrl}.`, ...originEffects(input.origin)];
    if (input.allowedEmails?.length) effects.push(`Only ${input.allowedEmails.join(', ')} can open the URL, after a one-time PIN sent by email.`);
    return this.savePlan('quick', input, effects, ['start-connector'], [...(input.allowedEmails?.length ? [] : [PUBLIC_WARNING]), QUICK_LIMITS, ...originWarnings(input.origin)]);
  }
  async prepareNamed(input: any): Promise<PreparedPlan> {
    input = this.checkInput('named', input);
    delete input.allowedEmails;
    const accountId = (input.accountId ?? this.getSettings().defaultAccountId) || undefined;
    const account = accountId && this.accounts ? this.store.getAccount(accountId) : undefined;
    const where = account ? ` in Cloudflare account ${account.label}` : accountId ? '' : ' using the system login';
    const tcp = isTcpOrigin(input.localUrl);
    const warnings = tcp
      ? [`Anyone with cloudflared can connect to ${input.hostname} unless it is protected. Run \`cftk access protect --allow-email LIST\` after setup. Visitors connect with \`${connectCommand(input.hostname)}\`.`]
      : [`${PUBLIC_WARNING} To require a login, run \`cftk access protect --allow-email LIST\` after setup.`, ...originWarnings(input.origin)];
    if (tcp && input.origin && Object.keys(input.origin).some(key => key !== 'allowPrivateNetwork')) warnings.push('Host header and TLS options apply to HTTP only, so they are ignored for this TCP service.');
    if (input.hostname.split('.').length > 3) warnings.push(`${input.hostname} is more than one level below its domain. Cloudflare's free Universal SSL certificate only covers one level (like app.example.com), so browsers may show a certificate error unless the zone has an advanced certificate.`);
    return this.savePlan('named', { ...input, accountId }, [`Create or reuse tunnel ${input.tunnelName}${where}.`, `Create DNS route ${input.hostname}.`, `Start a connector to ${input.localUrl}.`, ...originEffects(input.origin)], ['cloudflare-resources', 'start-connector'], warnings);
  }
  private async requireFeature(feature: keyof typeof CLOUDFLARED_FEATURES, label: string): Promise<void> {
    const version = await this.cloudflare.version();
    const current = version.ok ? version.value.version : undefined;
    if (!versionAtLeast(current, CLOUDFLARED_FEATURES[feature])) {
      throw Object.assign(new Error(`${label} need cloudflared ${CLOUDFLARED_FEATURES[feature]} or newer${current ? ` (this computer has ${current})` : ''}. Update cloudflared, for example with \`brew upgrade cloudflared\`.`), { issues: [{ code: 'CLOUDFLARED_TOO_OLD', field: 'allowedEmails', reason: `cloudflared ${CLOUDFLARED_FEATURES[feature]} or newer is required.`, fix: 'Update cloudflared.' }] });
    }
  }
  /** Rejects invalid settings before the review step, so a failed run never leaves a half-created project behind. */
  private checkInput(kind: 'quick' | 'named', raw: any): any {
    const input = { ...raw, localUrl: String(raw?.localUrl ?? '').trim(), tunnelName: typeof raw?.tunnelName === 'string' ? raw.tunnelName.trim().toLowerCase() : raw?.tunnelName, hostname: typeof raw?.hostname === 'string' ? raw.hostname.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '') : raw?.hostname };
    const issues = [];
    const origin = normalizeOriginOptions(raw?.origin); issues.push(...origin.issues);
    const allowed = normalizeAllowedEmails(raw?.allowedEmails); issues.push(...allowed.issues);
    input.origin = Object.keys(origin.options).length ? origin.options : undefined; input.allowedEmails = allowed.emails.length ? allowed.emails : undefined;
    if (!String(input.projectPath ?? '').trim()) issues.push({ code: 'INPUT_PROJECT_PATH_REQUIRED', field: 'projectPath', reason: 'A project folder is required.', fix: 'Enter the folder of the local project.' });
    const validation = validateTunnelConfig({ profile: input.profile ?? 'custom', operation: kind === 'named' ? 'create' : 'quick', localUrl: input.localUrl, tunnelName: input.tunnelName, hostname: input.hostname, projectRoot: input.projectPath, allowPrivateNetwork: input.origin?.allowPrivateNetwork });
    issues.push(...validation.issues);
    if (issues.length) throw Object.assign(new Error(`${issues[0].reason} ${issues[0].fix}`), { issues });
    return {
      ...input, hostname: validation.normalized?.hostname,
      folder: input.folder === undefined ? undefined : normalizeFolder(input.folder),
      tags: input.tags === undefined ? undefined : normalizeTags(input.tags),
    };
  }

  private savePlan(kind: 'quick' | 'named', input: any, effects: string[], confirmations: string[], warnings: string[] = []): PreparedPlan {
    for (const [id, saved] of this.plans) if (Date.now() - saved.createdAt > PLAN_TTL_MS) this.plans.delete(id);
    const plan = { id: crypto.randomUUID(), kind, input, effects, warnings, confirmations, createdAt: Date.now() }; this.plans.set(plan.id, plan); return plan;
  }

  async execute(id: string, confirmations: string[]): Promise<any> {
    const plan = this.plans.get(id); if (!plan) throw new Error('Plan not found or expired.');
    if (Date.now() - plan.createdAt > PLAN_TTL_MS) { this.plans.delete(id); throw new Error('Plan expired. Review the settings again.'); }
    if (!Array.isArray(confirmations)) throw new Error('Confirmations must be a list of confirmed operations.');
    const missing = plan.confirmations.filter(item => !confirmations.includes(item));
    if (missing.length) throw new Error(`Confirmation required for: ${missing.join(', ')}`);
    this.plans.delete(id);
    const result = await this.track(plan.kind, () => plan.kind === 'quick' ? this.quickWorkflow.run(plan.input) : this.namedWorkflow.run(plan.input));
    if (result?.projectId) this.recordResult(result.projectId, result);
    return plan.kind === 'named' ? this.withLocalDns(result) : result;
  }

  /** Runs the full setup again: checks the account, the tunnel and the DNS route, then starts the connector. */
  async retry(projectId: string): Promise<any> { return this.launch(projectId, 'retry'); }
  async stop(projectId: string): Promise<void> {
    this.localDns.delete(projectId); const tunnel = this.store.getTunnelForProject(projectId);
    await (tunnel?.kind === 'named' ? this.namedWorkflow.stop(projectId) : this.quickWorkflow.stop(projectId));
    this.record(projectId, 'project-stopped', 'Stopped', 'The connector was stopped.');
  }
  /** Starts a saved project. A custom domain that was set up before skips the Cloudflare checks and starts in a second or two. */
  async start(projectId: string): Promise<any> { return this.launch(projectId, 'start'); }
  private async launch(projectId: string, mode: 'start' | 'retry'): Promise<any> {
    const tunnel = this.store.getTunnelForProject(projectId); const kind = tunnel?.kind === 'named' ? 'named' : 'quick';
    this.starting.add(projectId);
    try {
      const run = () => kind === 'quick' ? this.quickWorkflow.restart(projectId) : mode === 'start' && typeof this.namedWorkflow.start === 'function' ? this.namedWorkflow.start(projectId) : this.namedWorkflow.retry(projectId);
      const result = await this.track(kind, run);
      this.recordResult(projectId, result);
      return kind === 'named' ? await this.withLocalDns(result) : result;
    } finally { this.starting.delete(projectId); }
  }
  private recordResult(projectId: string, result: any): void {
    if (result?.state === 'failed') this.record(projectId, 'project-start-failed', 'Could not start', result.error?.reason ?? result.error?.summary ?? result.error?.title ?? 'The start failed.', 'error');
    else if (result?.state === 'succeeded') this.record(projectId, 'project-started', 'Started', result.publicUrl ?? 'The connector started.');
  }
  /** Project history only; the tray's notifications come from the activity feed. */
  private record(projectId: string, type: string, title: string, message: string, severity = 'info'): void {
    try { this.store.addEvent?.({ projectId, severity, type, title, message }); } catch {}
  }
  /** Points the hostname at this project's tunnel even when another DNS record exists. Only called after the user confirms. */
  async replaceDns(projectId: string): Promise<any> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named') throw new Error('Only custom-domain projects have a DNS record.');
    return this.withLocalDns(await this.track('named', () => this.namedWorkflow.retry(projectId, { replaceDns: true })));
  }
  /** Deletes a leftover Cloudflare tunnel that has this project's tunnel name, then creates a fresh one. Only called after the user confirms. */
  async replaceTunnel(projectId: string): Promise<any> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named') throw new Error('Only custom-domain projects have a Cloudflare tunnel.');
    return this.withLocalDns(await this.track('named', () => this.namedWorkflow.retry(projectId, { replaceTunnel: true })));
  }
  async restart(projectId: string): Promise<any> { try { await this.stop(projectId); } catch {} return this.start(projectId); }

  private async track(kind: 'quick' | 'named', operation: () => Promise<any>): Promise<any> {
    this.activeWorkflows++;
    try {
      const result = await operation();
      if (kind === 'quick' && result?.state === 'succeeded' && result.publicUrl) this.feed.push({ type: 'quick-url', title: 'Quick Tunnel URL assigned', message: result.publicUrl, projectId: result.projectId, notify: this.getSettings().notifyOnQuickUrl });
      return result;
    } finally { this.activeWorkflows--; }
  }

  /** Adds the local DNS check to a successful custom-domain start, so the dashboard can warn about a stale cache. */
  private async withLocalDns(result: any): Promise<any> {
    if (result?.state !== 'succeeded' || !result.projectId || !this.dnsCheck) return result;
    const localDns = await this.checkProjectDns(result.projectId).catch(() => undefined);
    return localDns ? { ...result, localDns } : result;
  }
  /** Checks whether this computer resolves the project's hostname the way public DNS does. */
  async checkProjectDns(projectId: string): Promise<LocalDnsResult> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.hostname) throw new Error('Only custom-domain projects have a hostname to check.');
    if (!this.dnsCheck) throw new Error('DNS checks are not available.');
    // Each request owns its entry, so an earlier lookup cannot replace a newer result.
    const check = { result: this.localDns.get(projectId)?.result };
    this.localDns.set(projectId, check);
    check.result = await this.dnsCheck(tunnel.hostname);
    return check.result;
  }
  /** Clears the operating system DNS cache (macOS asks for an administrator password), then checks the running custom domains again. */
  async flushDnsCache(): Promise<any> {
    if (!this.dnsFlush) throw new Error('Clearing the DNS cache is not available.');
    const flushed = await this.dnsFlush();
    const results = [];
    for (const id of this.runningProjectIds()) if (this.store.getTunnelForProject(id)?.kind === 'named') results.push(await this.checkProjectDns(id).catch(() => undefined));
    const stale = results.filter(result => result?.state === 'stale-cache');
    return { ...flushed, results, warnings: stale.length ? [`${stale.map(result => result!.hostname).join(', ')} still cannot be resolved here. Restart the browser, or wait a few minutes.`] : [] };
  }

  runningProjectIds(): string[] { return this.store.listProjects().filter((project: any) => { try { return this.supervisor.status(this.store.getLatestSession(project.id).processKey).state === 'running'; } catch { return false; } }).map((project: any) => project.id); }
  async startAll(filter: { folder?: string } = {}): Promise<any[]> {
    const folder = filter.folder === undefined ? undefined : normalizeFolder(filter.folder);
    const running = new Set(this.runningProjectIds());
    const results = [];
    for (const project of this.store.listProjects()) {
      if (running.has(project.id) || this.starting.has(project.id)) continue;
      if (folder !== undefined && (project.folder ?? '') !== folder) continue;
      results.push({ projectId: project.id, result: await this.start(project.id).catch((error: Error) => ({ state: 'failed', error: { reason: error.message } })) });
    }
    return results;
  }

  async stopAll(filter: { folder?: string } = {}): Promise<void> {
    const folder = filter.folder === undefined ? undefined : normalizeFolder(filter.folder);
    const running = new Set(this.runningProjectIds());
    for (const project of this.store.listProjects()) {
      if (running.has(project.id) && (folder === undefined || (project.folder ?? '') === folder)) await this.stop(project.id).catch(() => undefined);
    }
    if (folder === undefined) await this.supervisor.stopAll?.();
  }

  /** Sessions recorded as running by a previous process are closed, since that process took its connectors with it. */
  reconcileSessions(): number {
    let closed = 0;
    for (const session of this.store.listOpenSessions()) if (this.supervisor.status(session.processKey).state !== 'running') { this.store.stopSession(session.id); closed++; }
    return closed;
  }

  async updateProjectSettings(projectId: string, input: { autoStart?: unknown; accountId?: unknown; confirmNewTunnel?: unknown; folder?: unknown; tags?: unknown; tagAction?: unknown }): Promise<any> {
    this.store.getProject(projectId);
    const folder = input.folder === undefined ? undefined : normalizeFolder(input.folder) || null;
    const tags = input.tags === undefined ? undefined : normalizeTags(input.tags);
    if (input.tagAction !== undefined && (!tags || (input.tagAction !== 'add' && input.tagAction !== 'remove'))) {
      throw groupingError('tags', 'A tag action must be add or remove and include tags.');
    }
    if (input.tagAction !== undefined && (input.autoStart !== undefined || input.accountId !== undefined)) {
      throw groupingError('tags', 'Save tag actions separately from connector settings.');
    }
    if (input.autoStart !== undefined && typeof input.autoStart !== 'boolean') throw new Error('autoStart must be true or false.');
    if (input.accountId !== undefined) {
      const accountId = input.accountId === '' || input.accountId === null ? undefined : String(input.accountId);
      if (accountId) this.store.getAccount(accountId);
      const tunnel = this.store.getTunnelForProject(projectId);
      if (!tunnel || tunnel.kind !== 'named') throw new Error('Only custom-domain projects use a Cloudflare account.');
      if ((tunnel.accountId ?? undefined) !== accountId) {
        if (this.runningProjectIds().includes(projectId)) throw new Error('Stop the connector before moving this project to another account.');
        // A tunnel belongs to one account, so switching means the next start creates a new tunnel there.
        if (tunnel.uuid && input.confirmNewTunnel !== true) throw new Error('This project already has a tunnel in its current account. Confirm that a new tunnel and DNS route should be created in the selected account.');
        this.store.saveTunnel({ ...tunnel, accountId, uuid: undefined, credentialsPath: undefined });
      }
    }
    if (input.autoStart !== undefined) this.store.setProjectAutoStart(projectId, input.autoStart as boolean);
    if (input.tagAction === 'add') {
      this.store.setProjectGrouping(projectId, { folder, tags: (current: string[]) => normalizeTags([...current, ...tags!]) });
    } else if (input.tagAction === 'remove') {
      const removed = new Set(tags!.map(tag => tag.toLowerCase()));
      this.store.setProjectGrouping(projectId, { folder, tags: (current: string[]) => current.filter(tag => !removed.has(tag.toLowerCase())) });
    } else if (folder !== undefined || tags !== undefined) {
      this.store.setProjectGrouping(projectId, { folder, tags });
    }
    return (await this.listProjects()).find(project => project.id === projectId);
  }

  async relinkProject(projectId: string, nextPath: string): Promise<void> {
    if (!nextPath?.trim()) throw new Error('A new project folder is required.');
    let resolved: string;
    try { resolved = realpathSync(nextPath); } catch { throw new Error('The new project path must be an existing project directory.'); }
    if (!statSync(resolved).isDirectory()) throw new Error('The new project path must be an existing project directory.');
    this.store.relinkProject(projectId, resolved);
  }
  /**
   * Edits a saved project. Cloudflare cannot rename a tunnel, so the tunnel name only changes before the tunnel exists.
   * A running connector restarts with the new settings; a replaced hostname has its old DNS record removed.
   */
  async updateProject(projectId: string, raw: { displayName?: unknown; localUrl?: unknown; hostname?: unknown; tunnelName?: unknown; origin?: unknown; allowedEmails?: unknown }): Promise<any> {
    const project = this.store.getProject(projectId); const tunnel = this.store.getTunnelForProject(projectId);
    const text = (value: unknown) => typeof value === 'string' ? value.trim() : undefined;
    const displayName = text(raw.displayName);
    if (raw.displayName !== undefined && (!displayName || displayName.length > 80)) throw Object.assign(new Error('A project name of 1-80 characters is required.'), { issues: [{ code: 'INPUT_DISPLAY_NAME_REQUIRED', field: 'displayName', reason: 'A project name of 1-80 characters is required.', fix: 'Enter a short name.' }] });
    const named = tunnel?.kind === 'named';
    const localUrl = text(raw.localUrl) ?? tunnel?.localUrl ?? '';
    let hostname = named ? (text(raw.hostname)?.toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '') ?? tunnel?.hostname) : undefined;
    const tunnelName = named ? (text(raw.tunnelName)?.toLowerCase() ?? tunnel?.name) : undefined;
    if (named && tunnel?.uuid && tunnelName !== tunnel.name) throw Object.assign(new Error('Cloudflare cannot rename an existing tunnel. Keep the tunnel name, or delete the project and create it again.'), { issues: [{ code: 'TUNNEL_RENAME_UNSUPPORTED', field: 'tunnelName', reason: 'Cloudflare cannot rename an existing tunnel.', fix: 'Keep the current tunnel name.' }] });
    let origin: OriginOptions | undefined = tunnel?.origin; let allowedEmails: string[] | undefined = tunnel?.allowedEmails;
    if (raw.origin !== undefined) { const parsed = normalizeOriginOptions(raw.origin); if (parsed.issues.length) throw Object.assign(new Error(`${parsed.issues[0].reason} ${parsed.issues[0].fix}`), { issues: parsed.issues }); origin = Object.keys(parsed.options).length ? parsed.options : undefined; }
    if (raw.allowedEmails !== undefined) {
      if (named) throw new Error('Email protection applies to Quick Tunnels. Protect a custom domain with `cftk access protect --allow-email LIST`.');
      const parsed = normalizeAllowedEmails(raw.allowedEmails); if (parsed.issues.length) throw Object.assign(new Error(`${parsed.issues[0].reason} ${parsed.issues[0].fix}`), { issues: parsed.issues });
      allowedEmails = parsed.emails.length ? parsed.emails : undefined;
      if (allowedEmails?.length && !sameList(allowedEmails, tunnel?.allowedEmails)) await this.requireFeature('allowedMail', 'Email-protected Quick Tunnels');
    }
    if (tunnel) {
      const validation = validateTunnelConfig({ profile: project.profile, operation: named ? 'create' : 'quick', localUrl, tunnelName, hostname, projectRoot: project.path, allowPrivateNetwork: origin?.allowPrivateNetwork });
      if (!validation.ok) throw Object.assign(new Error(`${validation.issues[0].reason} ${validation.issues[0].fix}`), { issues: validation.issues });
      hostname = validation.normalized?.hostname;
    }
    if (displayName && displayName !== project.displayName) this.store.renameProject(projectId, displayName);
    const changed = Boolean(tunnel) && (localUrl !== tunnel!.localUrl || hostname !== tunnel!.hostname || tunnelName !== tunnel!.name || JSON.stringify(origin ?? {}) !== JSON.stringify(tunnel!.origin ?? {}) || !sameList(allowedEmails, tunnel!.allowedEmails));
    const warnings: string[] = []; let result: any; let dns: any;
    if (changed) {
      this.store.saveTunnel({ ...tunnel!, localUrl, hostname, name: tunnelName, origin, allowedEmails });
      if (this.runningProjectIds().includes(projectId)) result = await this.restart(projectId);
      if (named && tunnel?.uuid && tunnel.hostname && hostname !== tunnel.hostname) {
        if (result && result.state !== 'succeeded') {
          warnings.push(`The previous DNS record for ${tunnel.hostname} was kept. Remove it in Cloudflare after verifying the new hostname.`);
        } else {
          dns = await this.namedWorkflow.deleteDnsRecord(tunnel.accountId, tunnel.hostname, tunnel.uuid);
          if (dns.state === 'failed' || dns.state === 'skipped') warnings.push(dns.detail);
        }
      }
      if (named && tunnel?.access && hostname !== tunnel.hostname && this.access) { const moved = await this.access.followHostname(projectId); if (moved) warnings.push(moved); }
      if (named && (tunnel?.offline || tunnel?.noCache || tunnel?.waf) && hostname !== tunnel.hostname && this.edge) { const moved = await this.edge.followHostname(projectId); if (moved) warnings.push(moved); }
    }
    return { project: (await this.listProjects()).find(item => item.id === projectId), restarted: Boolean(result), result, dns, warnings };
  }

  /** Stops the connector, deletes the Cloudflare tunnel and its DNS record, then removes the local project. */
  async deleteProject(projectId: string): Promise<any> {
    this.store.getProject(projectId);
    if (this.runningProjectIds().includes(projectId)) await this.stop(projectId);
    const tunnel = this.store.getTunnelForProject(projectId);
    const warnings: string[] = []; let cloudflare: any;
    if (tunnel?.access && this.access) { const kept = await this.access.removeForProject(projectId); if (kept) warnings.push(kept); }
    // The edge also deletes the tunnel's hostname routes, so named tunnels always go through it.
    if ((tunnel?.offline || tunnel?.noCache || tunnel?.waf || (tunnel?.kind === 'named' && tunnel.uuid)) && this.edge) { const kept = await this.edge.removeForProject(projectId); if (kept) warnings.push(kept); }
    if (tunnel?.kind === 'named' && tunnel.uuid) { const kept = await this.removeNetworkRoutes(projectId); if (kept) warnings.push(kept); }
    if (tunnel?.kind === 'named' && tunnel.uuid) {
      cloudflare = await this.track('named', () => this.namedWorkflow.removeResources(projectId));
      if (cloudflare.dns && ['failed', 'skipped'].includes(cloudflare.dns.state)) warnings.push(cloudflare.dns.detail);
      if (cloudflare.state === 'failed') {
        const error = cloudflare.error ?? {};
        throw Object.assign(new Error(`Could not delete the Cloudflare tunnel: ${error.summary ?? error.reason ?? error.code ?? 'unknown error'}. The project was kept. Try again, or use Remove local only.`), { code: error.code });
      }
    }
    this.store.removeProject(projectId);
    this.localDns.delete(projectId);
    return { deleted: true, tunnelDeleted: Boolean(cloudflare?.tunnelDeleted), dns: cloudflare?.dns, warnings };
  }

  async removeLocal(projectId: string): Promise<void> {
    let session; try { session = this.store.getLatestSession(projectId); } catch {}
    if (session && this.supervisor.status(session.processKey).state === 'running') throw new Error('Stop the connector before removing this project from the local dashboard.');
    this.store.removeProject(projectId);
    this.localDns.delete(projectId);
  }
  /** What Delete removes in Cloudflare, so a caller can show it before asking for confirmation. */
  async prepareCloudflareCleanup(projectId: string): Promise<any> {
    const tunnel = this.store.getTunnelForProject(projectId);
    const enabled = tunnel?.kind === 'named' && Boolean(tunnel.uuid);
    return { enabled, resources: tunnel ? { tunnelUuid: tunnel.uuid, hostname: tunnel.hostname, configPath: tunnel.configPath } : {}, message: enabled ? `Delete removes tunnel ${tunnel!.name} and the DNS record for ${tunnel!.hostname} in Cloudflare.` : 'This project has no Cloudflare tunnel to remove.' };
  }

  /** Runs `cloudflared tunnel diag` against the project's running connector and returns the zip it writes. */
  async collectDiagnostics(projectId: string): Promise<{ file: string; output: string }> {
    this.store.getProject(projectId);
    let session; try { session = this.store.getLatestSession(projectId); } catch {}
    const observed = session ? this.supervisor.status(session.processKey) : undefined;
    if (observed?.state !== 'running' || !observed.metricsAddress) throw new Error('Start the project first. Diagnostics are read from its running connector.');
    if (!this.diagnosticsDir) throw new Error('Diagnostics are not available in this mode.');
    const dir = path.join(this.diagnosticsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}`); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const result = await runCommand({ executable: this.executable(), args: ['tunnel', 'diag', '--metrics', observed.metricsAddress], cwd: dir, timeoutMs: 180_000 });
    const zip = readdirSync(dir).find(name => name.endsWith('.zip'));
    if (!zip) throw new Error(`cloudflared did not write a diagnostics file${result.stderr ? `: ${result.stderr.trim().split('\n').at(-1)}` : '.'}`);
    return { file: path.join(dir, zip), output: (result.stdout + result.stderr).trim().split('\n').slice(-5).join('\n') };
  }

  /** Private network routes of a custom-domain project, read from Cloudflare. */
  async listNetworkRoutes(projectId: string): Promise<{ routes: NetworkRoute[] }> {
    const { tunnel, adapter } = this.routeContext(projectId);
    return { routes: routeValue(await adapter.listRoutes!(tunnel.uuid)) };
  }

  /**
   * Sends a private CIDR through the project's tunnel. WARP clients enrolled in the account's Zero Trust
   * organization can then reach it, through this computer, while the connector runs.
   */
  async addNetworkRoute(projectId: string, cidr: string, options: { vnet?: string; allowPublic?: boolean } = {}): Promise<any> {
    const { tunnel, adapter } = this.routeContext(projectId);
    const network = normalizeRouteCidr(cidr, { allowPublic: options.allowPublic });
    if (options.vnet !== undefined && !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,99}$/.test(options.vnet)) throw new Error('--vnet must be a virtual network name or id.');
    routeValue(await adapter.addRoute!(network, tunnel.uuid, { vnet: options.vnet, comment: `cftunnel: ${this.store.getProject(projectId).displayName}`.slice(0, 100) }), true);
    this.record(projectId, 'service', 'Added network route', `${network} now goes through this tunnel for WARP clients.`);
    const excluded = warpExcludeOverlaps(network);
    const warnings = [
      'Every device enrolled in this Zero Trust organization can reach this network through this computer. Limit it with a Gateway network policy if that is too wide.',
      ...(excluded.length ? [`WARP leaves ${excluded.join(', ')} out of the tunnel by default. Remove the range from Split Tunnels in the device profile (Zero Trust → Settings → WARP Client), or switch Split Tunnels to Include mode with ${network}.`] : []),
      ...(this.runningProjectIds().includes(projectId) ? [] : ['The connector is not running, so the route works only after `cftk start`.']),
    ];
    return { network, vnet: options.vnet, warnings };
  }

  /** Private hostnames sent through the project's tunnel to WARP clients. Needs an API token. */
  async listHostnameRoutes(projectId: string): Promise<{ routes: HostnameRoute[] }> { return { routes: await this.requireEdge().hostnameRoutes(projectId) }; }
  async addHostnameRoute(projectId: string, hostname: string): Promise<any> {
    const result = await this.requireEdge().addHostnameRoute(projectId, hostname);
    this.record(projectId, 'service', 'Added hostname route', `${result.route.hostname} now goes through this tunnel for WARP clients.`);
    if (!this.runningProjectIds().includes(projectId)) result.warnings.push('The connector is not running, so the route works only after `cftk start`.');
    return result;
  }
  async removeHostnameRoute(projectId: string, target: string): Promise<any> {
    const removed = await this.requireEdge().removeHostnameRoute(projectId, target);
    this.record(projectId, 'service', 'Removed hostname route', `${removed.hostname} no longer goes through this tunnel.`);
    return { removed };
  }

  /** Removes a route by CIDR or route id. */
  async removeNetworkRoute(projectId: string, target: string): Promise<any> {
    const { adapter } = this.routeContext(projectId);
    const { routes } = await this.listNetworkRoutes(projectId);
    let normalized: string | undefined; try { normalized = normalizeRouteCidr(target, { allowPublic: true }); } catch { normalized = undefined; }
    const matches = routes.filter(route => route.id === target || route.network === target || route.network === normalized);
    if (!matches.length) throw new Error(`This project has no route ${target}. See \`cftk network list\`.`);
    if (matches.length > 1) throw new Error(`${target} is routed in several virtual networks. Remove it by route id instead.`);
    routeValue(await adapter.deleteRoute!(matches[0].id), true);
    this.record(projectId, 'service', 'Removed network route', `${matches[0].network} no longer goes through this tunnel.`);
    return { removed: matches[0] };
  }

  /** Deletes every route of the project's tunnel; returns a warning when some are kept. */
  private async removeNetworkRoutes(projectId: string): Promise<string | undefined> {
    try {
      const { routes } = await this.listNetworkRoutes(projectId);
      const { adapter } = this.routeContext(projectId);
      const failed: string[] = [];
      for (const route of routes) { const result = await adapter.deleteRoute!(route.id); if (!result.ok) failed.push(route.network); }
      return failed.length ? `Could not delete the network routes ${failed.join(', ')}. Remove them in Zero Trust → Networks → Routes.` : undefined;
    } catch (error) {
      return /not available/.test(String(error)) ? undefined : `Could not check the tunnel's network routes (${error instanceof Error ? error.message : String(error)}). Check Zero Trust → Networks → Routes.`;
    }
  }

  private routeContext(projectId: string): { tunnel: { uuid: string; accountId?: string }; adapter: any } {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.uuid) throw new Error('Network routes need a custom-domain project whose tunnel has been created. Quick Tunnels cannot carry them.');
    const adapter = this.namedWorkflow.adapterFor?.(tunnel.accountId);
    if (!adapter?.listRoutes || !adapter.addRoute || !adapter.deleteRoute) throw new Error('Network routes are not available.');
    return { tunnel: { uuid: tunnel.uuid, accountId: tunnel.accountId }, adapter };
  }

  /** The connectors Cloudflare lists for the project's tunnel; `here` marks the one this computer runs. */
  async connectors(projectId: string): Promise<{ connectors: any[] }> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.uuid) throw new Error('Only custom-domain projects have connectors in Cloudflare.');
    const adapter = this.namedWorkflow.adapterFor?.(tunnel.accountId);
    if (!adapter?.connectors) throw new Error('Listing connectors is not available.');
    const result = await adapter.connectors(tunnel.uuid);
    if (!result.ok) throw Object.assign(new Error(result.error.summary ?? result.error.title ?? 'cloudflared could not read the tunnel.'), { code: result.error.code });
    let localId: string | undefined;
    try { const observed = this.supervisor.status(this.store.getLatestSession(projectId).processKey); if (observed.state === 'running') localId = await readConnectorId(observed.metricsAddress); } catch { /* not running here */ }
    return { connectors: result.value.map((connector: any) => ({ ...connector, here: connector.id === localId })) };
  }

  /**
   * Writes what a second machine needs to run this tunnel too: config.yml, credentials.json, a Docker Compose
   * file and a systemd unit. CLI only: credentials.json runs the tunnel, so it never leaves this computer otherwise.
   */
  async writeReplica(projectId: string, dir: string, options: { origin?: string; force?: boolean } = {}): Promise<any> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.uuid || !tunnel.hostname || !tunnel.localUrl) throw new Error('A replica runs a custom-domain tunnel. Quick Tunnels get a new address on each start and cannot have one.');
    const origin = options.origin?.trim() || tunnel.localUrl;
    let parsed: URL; try { parsed = new URL(origin); } catch { throw new Error(`--origin must be a URL such as http://127.0.0.1:3000, not ${origin}.`); }
    if (!['http:', 'https:', 'ssh:', 'tcp:', 'rdp:', 'smb:'].includes(parsed.protocol)) throw new Error('--origin must start with http://, https://, ssh://, tcp://, rdp:// or smb://.');
    const target = path.resolve(dir);
    if (existsSync(target) && readdirSync(target).length && !options.force) throw new Error(`${target} is not empty. Pick another folder, or pass --force to overwrite the replica files in it.`);
    const adapter = this.namedWorkflow.adapterFor?.(tunnel.accountId);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const credentials = path.join(target, 'credentials.json');
    if (tunnel.credentialsPath && existsSync(tunnel.credentialsPath)) copyFileSync(tunnel.credentialsPath, credentials);
    else {
      if (!adapter?.writeCredentials) throw new Error('The tunnel credentials file is missing and cannot be fetched here.');
      const result = await adapter.writeCredentials(tunnel.uuid, credentials);
      if (!result.ok) throw new Error(result.error.summary ?? result.error.title ?? 'cloudflared could not fetch the tunnel credentials.');
    }
    chmodSync(credentials, 0o600);
    const version = adapter?.version ? await adapter.version().then((result: any) => result.ok ? result.value.version : undefined, () => undefined) : undefined;
    const files = replicaFiles({ name: tunnel.name ?? this.store.getProject(projectId).displayName, uuid: tunnel.uuid, hostname: tunnel.hostname, origin, originOptions: tunnel.origin, cloudflaredVersion: version });
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(target, name), content, { mode: 0o644 });
    this.record(projectId, 'service', 'Exported replica files', `Files to run this tunnel on another machine were written to ${target}.`);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    const warnings = [
      'credentials.json runs this tunnel anywhere. Copy the folder over SSH or a USB stick, never through chat or a git repository.',
      ...(loopback ? [`The replica sends requests to ${origin} on the other machine, so the app must run there too. Pass --origin to point it somewhere else.`] : []),
    ];
    return { dir: target, files: [...Object.keys(files), 'credentials.json'], origin, warnings };
  }

  /** Removes connections Cloudflare still lists for this tunnel (for example after a crash). A running connector reconnects by itself. */
  async cleanupConnections(projectId: string): Promise<any> {
    const tunnel = this.store.getTunnelForProject(projectId);
    if (tunnel?.kind !== 'named' || !tunnel.uuid) throw new Error('Only custom-domain projects have Cloudflare connections to clean up.');
    const adapter = this.namedWorkflow.adapterFor?.(tunnel.accountId);
    if (!adapter?.cleanup) throw new Error('Cleaning up connections is not available.');
    const result = await adapter.cleanup(tunnel.uuid);
    if (!result.ok) throw Object.assign(new Error(result.error.summary ?? result.error.title ?? 'cloudflared could not clean up the connections.'), { code: result.error.code });
    this.record(projectId, 'service', 'Cleaned up connections', 'Removed stale Cloudflare connections for this tunnel.');
    return { cleaned: true };
  }

  listAccounts(): any { return { accounts: this.requireAccounts().list(this.getSettings().defaultAccountId), defaultAccountId: this.getSettings().defaultAccountId || undefined }; }
  discoverAccounts(): any { return { candidates: this.requireAccounts().discover() }; }
  importAccount(input: { candidateId?: unknown; label?: unknown }): any {
    if (typeof input.candidateId !== 'string') throw new Error('Choose a certificate to import.');
    const account = this.requireAccounts().importCandidate(input.candidateId, typeof input.label === 'string' ? input.label : undefined);
    if (!this.getSettings().defaultAccountId) this.store.saveSettings({ defaultAccountId: account.id });
    return account;
  }
  startAccountLogin(input: { label?: unknown; accountId?: unknown }): any { return this.requireAccounts().startLogin({ label: typeof input.label === 'string' ? input.label : undefined, accountId: typeof input.accountId === 'string' ? input.accountId : undefined }); }
  getAccountLogin(jobId: string): any {
    const job = this.requireAccounts().getLogin(jobId);
    if (job.state === 'succeeded' && job.accountId && !this.getSettings().defaultAccountId) this.store.saveSettings({ defaultAccountId: job.accountId });
    return job;
  }
  verifyAccount(id: string): Promise<any> { return this.requireAccounts().verify(id); }
  renameAccount(id: string, label: unknown): any { if (typeof label !== 'string') throw new Error('A label is required.'); return this.requireAccounts().rename(id, label); }
  removeAccount(id: string): void { this.requireAccounts().remove(id); if (this.getSettings().defaultAccountId === id) this.store.saveSettings({ defaultAccountId: '' }); }
  /** The domain of an account's certificate, so the setup form only asks for a subdomain. Empty when it cannot be read. */
  async accountZone(accountId?: string): Promise<{ zone?: string }> {
    const key = accountId || '';
    if (key) this.store.getAccount(key);
    if (!this.zones.has(key)) { const zone = await this.zoneFor?.(key || undefined); if (zone) this.zones.set(key, zone); }
    return { zone: this.zones.get(key) };
  }
  setDefaultAccount(id: string): any { this.store.getAccount(id); this.store.saveSettings({ defaultAccountId: id }); return this.listAccounts(); }
  /** Cloudflare Access for custom-domain projects. Secrets (API token, service token secret) never pass through HTTP. */
  accessStatus(projectId: string): any { return this.requireAccess().status(projectId); }
  async protectProject(projectId: string, input: { emails?: unknown; clients?: unknown } = {}): Promise<any> {
    const result = await this.requireAccess().protect(projectId, input);
    this.record(projectId, 'service', 'Access protection on', `${result.hostname} now requires ${describeRules(result.emails, result.clients)}.`);
    return result;
  }
  async unprotectProject(projectId: string): Promise<any> {
    const result = await this.requireAccess().unprotect(projectId);
    if (result.removed) this.record(projectId, 'service', 'Access protection off', `${result.hostname} is public again.`);
    return result;
  }
  listAccessClients(accountId?: string): Promise<any> { return this.requireAccess().listClients(accountId || undefined); }
  revokeAccessClient(accountId: string | undefined, id: unknown): Promise<any> { return this.requireAccess().revokeClient(accountId || undefined, id); }
  /** CLI only: returns a client secret once. */
  createAccessClient(accountId: string | undefined, name: unknown, duration?: unknown): Promise<any> { return this.requireAccess().createClient(accountId || undefined, name, duration ?? '8760h'); }
  /** CLI only: returns a client secret once. */
  rotateAccessClient(accountId: string | undefined, id: unknown): Promise<any> { return this.requireAccess().rotateClient(accountId || undefined, id); }
  /**
   * CLI only: the token is read from the terminal, checked against each feature that uses it, and written to a 0600
   * file when at least one works. Returns which features the token covers.
   */
  async saveAccountToken(accountId: string, token: string): Promise<{ accountId: string; label: string; access: string; alerts: string; workers: string; cache: string; analytics: string; waf: string }> {
    const id = this.requireAccess().resolveAccountId(accountId); const account = this.store.getAccount(id);
    const unavailable = { workers: 'Not available.', cache: 'Not available.', analytics: 'Not available.', waf: 'Not available.' };
    const [access, alerts, edge] = await Promise.all([this.requireAccess().checkToken(id, token), this.alerts ? this.alerts.checkToken(id, token) : Promise.resolve('Not available.'), this.edge ? this.edge.checkFeatures(id, token) : Promise.resolve(unavailable)]);
    if (access && alerts && edge.workers && edge.cache && edge.analytics) throw new Error(`The token works for none of the features.\n- Access: ${access}\n- Alerts: ${alerts}\n- Offline page (Workers): ${edge.workers}\n- No cache (Cache Rules): ${edge.cache}\n- Traffic (Analytics): ${edge.analytics}`);
    this.requireAccounts().setAccessToken(id, token);
    return { accountId: id, label: account.label, access: access ?? 'ready', alerts: alerts ?? 'ready', workers: edge.workers ?? 'ready', cache: edge.cache ?? 'ready', analytics: edge.analytics ?? 'ready', waf: edge.waf ?? 'ready' };
  }
  /** Read only: which features the saved token covers, checked with Cloudflare. */
  async checkAccountToken(accountId?: string): Promise<any> {
    const id = this.requireAccess().resolveAccountId(accountId); const token = this.requireAccounts().accessToken(id);
    if (!token) throw new Error(`No API token is saved for ${this.store.getAccount(id).label}.`);
    const [access, alerts, edge] = await Promise.all([this.requireAccess().checkToken(id, token), this.alerts ? this.alerts.checkToken(id, token) : Promise.resolve('Not available.'), this.edge ? this.edge.checkFeatures(id, token) : Promise.resolve({ workers: 'Not available.', cache: 'Not available.', analytics: 'Not available.', waf: 'Not available.' })]);
    return { ...this.accessTokenStatus(id), access: access ?? 'ready', alerts: alerts ?? 'ready', workers: edge.workers ?? 'ready', cache: edge.cache ?? 'ready', analytics: edge.analytics ?? 'ready', waf: edge.waf ?? 'ready' };
  }
  clearAccessToken(accountId: string): boolean { return this.requireAccounts().clearAccessToken(this.requireAccess().resolveAccountId(accountId)); }
  accessTokenStatus(accountId?: string): any { const id = this.requireAccess().resolveAccountId(accountId); const account = this.store.getAccount(id); return { accountId: id, label: account.label, source: this.requireAccounts().accessTokenSource(id) ?? 'none' }; }
  /** Tunnel health alerts delivered by Cloudflare to Telegram. */
  alertsStatus(accountId?: string, remote = true): Promise<any> { return this.requireAlerts().status(accountId || undefined, { remote }); }
  async disableAlerts(accountId?: string): Promise<any> { return this.requireAlerts().disable(accountId || undefined); }
  /** CLI only: the bot token is part of the webhook URL. */
  telegramChats(botToken: string): Promise<any> { return this.requireAlerts().recentChats(botToken); }
  /** CLI only: the bot token is part of the webhook URL. */
  setupTelegramAlerts(accountId: string | undefined, input: { botToken: string; chatId: string }): Promise<any> { return this.requireAlerts().setupTelegram(accountId || undefined, input); }
  /** An offline page served by a Cloudflare Worker whenever the tunnel or the app is unreachable. */
  offlineStatus(projectId: string): any { return this.requireEdge().offlineStatus(projectId); }
  async enableOfflinePage(projectId: string, input: { title?: unknown; message?: unknown } = {}): Promise<any> {
    const before = this.store.getTunnelForProject(projectId)?.offline;
    const result = await this.requireEdge().enableOffline(projectId, input);
    this.record(projectId, 'service', before ? 'Offline page updated' : 'Offline page on', `${result.hostname} shows "${result.title}" when the tunnel is down.`);
    return result;
  }
  async disableOfflinePage(projectId: string): Promise<any> {
    const result = await this.requireEdge().disableOffline(projectId);
    if (result.removed) this.record(projectId, 'service', 'Offline page off', `${result.hostname} shows Cloudflare's own error again when the tunnel is down.`);
    return result;
  }
  /** A Cache Rule that stops Cloudflare caching the project's hostname, for sites under development. */
  noCacheStatus(projectId: string): any { return this.requireEdge().noCacheStatus(projectId); }
  async enableNoCache(projectId: string, options: { purge?: boolean } = {}): Promise<any> {
    const result = await this.requireEdge().enableNoCache(projectId, options);
    this.record(projectId, 'service', 'No cache on', `Cloudflare no longer caches ${result.hostname}.`);
    return result;
  }
  async disableNoCache(projectId: string): Promise<any> {
    const result = await this.requireEdge().disableNoCache(projectId);
    if (result.removed) this.record(projectId, 'service', 'No cache off', `Cloudflare caches ${result.hostname} normally again.`);
    return result;
  }
  /** Running custom domains the traffic monitor can read: an HTTP hostname and an account with an API token. */
  trafficWatchProjects(): Array<{ projectId: string; name: string }> {
    return this.runningProjectIds().flatMap(projectId => {
      const tunnel = this.store.getTunnelForProject(projectId);
      if (tunnel?.kind !== 'named' || !tunnel.hostname || !tunnel.accountId || isTcpOrigin(tunnel.localUrl) || !this.accounts?.hasAccessToken(tunnel.accountId)) return [];
      return [{ projectId, name: this.store.getProject(projectId).displayName }];
    });
  }
  /** Worker request warnings for accounts with an offline page, which is what uses Workers. */
  async workersWarnings(): Promise<Array<{ accountId: string; label: string; warning?: string }>> {
    if (!this.edge || !this.store.listTunnels().some((tunnel: any) => tunnel.offline)) return [];
    return this.edge.workersWarnings();
  }
  /** What cftk's edge features use of each Cloudflare limit, per account and zone. Read only. */
  async quota(): Promise<any> { return this.requireEdge().quota(); }
  /** WAF presets for the project's hostname: block scanners, allow only some countries, limit login attempts. */
  wafStatus(projectId: string): any { return this.requireEdge().wafStatus(projectId); }
  async setWaf(projectId: string, input: any): Promise<any> {
    const result = await this.requireEdge().setWaf(projectId, input ?? {});
    const on = [result.blockScanners && 'scanner blocking', result.countries.length && `countries ${result.countries.join(', ')}`, result.loginLimit && `login limit ${result.loginLimit.requests} per 10 s`].filter(Boolean);
    this.record(projectId, 'service', 'WAF updated', on.length ? `${result.hostname}: ${on.join(', ')}.` : `No WAF presets for ${result.hostname}.`);
    return result;
  }
  async disableWaf(projectId: string): Promise<any> {
    const result = await this.requireEdge().disableWaf(projectId);
    if (result.removed) this.record(projectId, 'service', 'WAF off', `No WAF presets for ${result.hostname}.`);
    return result;
  }
  async repairWaf(projectId: string): Promise<any> { return this.requireEdge().repairWaf(projectId); }
  /** Requests, errors and bandwidth for the project's hostname, from Cloudflare's analytics. */
  projectTraffic(projectId: string, hours: unknown = 24): Promise<any> { return this.requireEdge().traffic(projectId, hours); }
  private requireEdge(): EdgeManager { if (!this.edge) throw new Error('Edge features are not available in this mode.'); return this.edge; }
  private requireAlerts(): AlertsManager { if (!this.alerts) throw new Error('Alerts are not available in this mode.'); return this.alerts; }
  private requireAccess(): AccessManager { if (!this.access) throw new Error('Cloudflare Access is not available in this mode.'); return this.access; }
  private requireAccounts(): AccountService { if (!this.accounts) throw new Error('Account management is not available.'); return this.accounts; }

  async autostartStatus(): Promise<any> { return this.autostart ? this.autostart.status() : { supported: false, enabled: false, loaded: false, stale: false, detail: 'Launch at login is not available.' }; }
  async setAutostart(enabled: unknown): Promise<any> {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false.');
    if (!this.autostart || !this.runtime) throw new Error('Launch at login is not available.');
    if (!enabled) return this.autostart.disable();
    const cloudflared = findExecutable(this.executable());
    const pathEnv = [...new Set([cloudflared && path.dirname(cloudflared), path.dirname(this.runtime.nodePath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean) as string[])].join(path.delimiter);
    return this.autostart.enable({ nodePath: this.runtime.nodePath, cliPath: this.runtime.cliPath, logDir: this.runtime.logsDir, pathEnv, env: this.runtime.env });
  }

  updateStatus(): any { return this.updates?.snapshot() ?? { available: false, installKind: 'unknown', cloudflared: { available: false } }; }
  async checkForUpdates(): Promise<any> {
    if (!this.updates) throw new Error('Update checks are not available.');
    const before = this.updates.snapshot().latest;
    const state = await this.updates.check();
    if (state.available && state.latest !== before) this.feed.push(state.installKind === 'renamed'
      ? { type: 'update-available', title: 'Cloudflare Tunnel Kit is now Cloudflare Tool Kit', message: `This package no longer gets updates; your projects carry over. Switch with: ${state.installCommand}`, notify: true }
      : { type: 'update-available', title: `cftk ${state.latest} is available`, message: state.installKind === 'global' ? 'Install it from the menu bar or Settings → Updates.' : `Update with: ${state.installCommand}`, notify: true });
    return state;
  }

  listEvents(after = 0): any { return this.feed.list(after); }

  /**
   * Local checks by default (fast, run on every dashboard load). `deep` also asks Cloudflare about each account
   * and custom-domain project; `projectId` limits that to one project. Read only either way.
   */
  async doctor(options: { deep?: boolean; projectId?: string } = {}): Promise<{ ok: boolean; checks: DoctorCheck[]; deep: boolean }> {
    const base = await this.localDoctor();
    if (!options.deep) return { ...base, deep: false };
    const projectId = options.projectId ? this.resolveProjectId(options.projectId) : undefined;
    const accounts = this.accounts;
    const deep = await deepChecks({
      store: this.store,
      listTunnels: accountId => this.namedWorkflow.adapterFor(accountId).listTunnels(),
      listRoutes: async (accountId, tunnelId) => { const adapter = this.namedWorkflow.adapterFor?.(accountId); return adapter?.listRoutes ? adapter.listRoutes(tunnelId) : undefined; },
      dnsRecord: (accountId, hostname, tunnelId) => this.dnsRecord ? this.dnsRecord(accountId, hostname, tunnelId) : Promise.resolve({ state: 'unknown', detail: 'DNS checks are not available.' }),
      originCheck: url => (this.originProbe ?? checkOrigin)(url),
      isRunning: id => this.runningProjectIds().includes(id),
      tokenSource: accountId => accounts?.accessTokenSource(accountId),
      accessToken: accountId => accounts?.accessToken(accountId),
      access: this.access ? { checkToken: (a, t) => this.access!.checkToken(a, t), remoteCheck: id => this.access!.remoteCheck(id), listClients: a => this.access!.listClients(a) } : undefined,
      alerts: this.alerts ? { checkToken: (a, t) => this.alerts!.checkToken(a, t), status: (a, o) => this.alerts!.status(a, o) } : undefined,
      offline: this.edge ? { checkToken: (a, t) => this.edge!.checkToken(a, t), checkFeatures: (a, t) => this.edge!.checkFeatures(a, t), remoteCheck: id => this.edge!.remoteCheck(id), noCacheCheck: id => this.edge!.noCacheCheck(id), wafCheck: id => this.edge!.wafCheck(id) } : undefined,
    }, { projectId });
    const checks = [...(projectId ? [] : base.checks), ...deep];
    return { ok: !checks.some(check => check.state === 'failed'), checks, deep: true };
  }

  private async localDoctor(): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
    const version = await this.cloudflare.version();
    const renamed = packageNameCheck(this.packageName);
    const checks: DoctorCheck[] = [...(renamed ? [renamed] : []), { name: 'Node.js', state: 'passed', detail: process.version }, { name: 'cloudflared', state: version.ok ? (routesNeedNewerCloudflared(version.value.version) ? 'warning' : 'passed') : 'failed', detail: version.ok ? (routesNeedNewerCloudflared(version.value.version) ? `${version.value.version}. Adding or removing network routes needs 2026.10 or later, because Cloudflare retired the route endpoints older versions use.` : version.value.version) : version.error.summary, ...(version.ok && routesNeedNewerCloudflared(version.value.version) ? { fix: 'brew upgrade cloudflared' } : {}) }];
    if (this.accounts) { const count = this.store.listAccounts().length; checks.push({ name: 'Cloudflare accounts', state: count ? 'passed' : 'warning', detail: count ? `${count} connected` : 'None connected yet. Custom domains need one; Quick Tunnels do not.' }); }
    if (version.ok) {
      const current = version.value.version; const minimum = CLOUDFLARED_FEATURES.allowedMail;
      checks.push(versionAtLeast(current, minimum)
        ? { name: 'cloudflared features', state: 'passed', detail: 'Supports email-protected Quick Tunnels (--allowed-mail).' }
        : { name: 'cloudflared features', state: 'warning', detail: `cloudflared ${current} cannot protect Quick Tunnels with email (needs ${minimum}+). Update it, for example with \`brew upgrade cloudflared\`.` });
    }
    if (this.autostart) { const status = await this.autostart.status(); checks.push({ name: 'Launch at login', state: status.stale ? 'warning' : status.enabled ? 'passed' : 'skipped', detail: status.detail }); }
    return { ok: version.ok, checks };
  }
  close(): void { this.database?.close(); }
}

function describeRules(emails: string[], clients: string[]): string {
  return [emails.length ? `sign-in by ${emails.join(', ')}` : '', clients.length ? `${clients.length} service token${clients.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' or ');
}
function sameList(a?: string[], b?: string[]): boolean { return JSON.stringify(a ?? []) === JSON.stringify(b ?? []); }
function originEffects(origin?: OriginOptions): string[] {
  if (!origin) return [];
  return [
    ...(origin.httpHostHeader ? [`Send Host: ${origin.httpHostHeader} to the local app.`] : []),
    ...(origin.originServerName ? [`Expect the local HTTPS certificate for ${origin.originServerName}.`] : []),
    ...(origin.allowPrivateNetwork ? ['Allow a non-loopback local address.'] : []),
  ];
}
function originWarnings(origin?: OriginOptions): string[] {
  return origin?.noTLSVerify ? ['Certificate checks to the local app are off. Prefer a trusted local certificate (mkcert, Herd, Valet) with "TLS server name".'] : [];
}
/** Two modules per character row (upper and lower half blocks), so the code stays square in a terminal. */
function qrText(qr: { getModuleCount(): number; isDark(row: number, col: number): boolean }): string {
  const size = qr.getModuleCount(); const margin = 2; const dark = (row: number, col: number) => row >= 0 && col >= 0 && row < size && col < size && qr.isDark(row, col);
  const lines: string[] = [];
  for (let row = -margin; row < size + margin; row += 2) {
    let line = '';
    for (let col = -margin; col < size + margin; col++) { const top = dark(row, col), bottom = dark(row + 1, col); line += top && bottom ? ' ' : top ? '▄' : bottom ? '▀' : '█'; }
    lines.push(line);
  }
  return lines.join('\n');
}

export function createTunnelKitService(options: { dataDir?: string; cloudflaredExecutable?: string; runtime?: Omit<RuntimeInfo, 'logsDir' | 'desktopRuntimeDir'>; version?: string; packageName?: string } = {}): TunnelKitService {
  const paths = options.dataDir ? appPathsFor(options.dataDir) : resolveAppPaths();
  const database = openStateDatabase(paths.database); const store = new StateStore(database); const supervisor = new ProcessSupervisor();
  let service: TunnelKitService | undefined;
  const executable = () => service?.executable() ?? options.cloudflaredExecutable ?? 'cloudflared';
  const adapter = (originCert?: string) => new CloudflaredAdapter({ executable: executable(), originCert });
  const accounts = new AccountService({ store, accountsDir: paths.accountsDir, cloudflaredHome: path.join(os.homedir(), '.cloudflared'), adapterFor: adapter });
  const cloudflare = { version: () => adapter().version() };
  const access = new AccessManager({ store, accounts, defaultAccountId: () => service?.getSettings().defaultAccountId || undefined });
  const alerts = new AlertsManager({ store, accounts, resolveAccountId: accountId => access.resolveAccountId(accountId) });
  const edge = new EdgeManager({ store, accounts });
  const certFor = (accountId?: string) => accounts.certPathFor(accountId) ?? process.env.TUNNEL_ORIGIN_CERT ?? path.join(os.homedir(), '.cloudflared', 'cert.pem');
  const logFileFor = (projectId: string) => path.join(paths.logsDir, 'connectors', `${projectId}.log`);
  const quickWorkflow = new QuickTunnelWorkflow({ store, supervisor, executable, runArgs: () => service?.connectorArgs('quick') ?? [], metricsAddress, logFileFor, isolatedConfig: path.join(paths.projectsDir, 'quick-tunnel.yml') });
  const namedWorkflow = new NamedTunnelWorkflow({
    store, supervisor, projectsDir: paths.projectsDir, executable, runArgs: () => service?.connectorArgs('named') ?? [], metricsAddress, logFileFor,
    cloudflareFor: accountId => adapter(accounts.certPathFor(accountId)),
    credentialsFileFor: (accountId, tunnelName) => accounts.credentialsFileFor(accountId, tunnelName),
    dnsFor: accountId => new CloudflareDnsClient({ certPath: certFor(accountId) }),
  });
  const runtime = options.runtime ? { ...options.runtime, logsDir: paths.logsDir, desktopRuntimeDir: paths.runtimeDir } : undefined;
  const updates = runtime && options.version ? new UpdateService({
    packageName: options.packageName ?? installedPackage().name, currentVersion: options.version, nodePath: runtime.nodePath, cliPath: runtime.cliPath,
    cloudflared: async () => { const found = findExecutable(executable()); const result = await adapter().version(); return { version: result.ok ? result.value.version : undefined, path: found }; },
  }) : undefined;
  const feed = new ActivityFeed(200, event => store.addEvent({ projectId: event.projectId, severity: /failed|gave-up|unhealthy/.test(event.type) ? 'warning' : 'info', type: event.type, title: event.title, message: event.message }));
  service = new TunnelKitService({ packageName: options.packageName, store, supervisor, quickWorkflow, namedWorkflow, cloudflare, database, accounts, access, alerts, edge, feed, logFileFor, diagnosticsDir: path.join(paths.logsDir, 'diagnostics'), autostart: createAutostartBackend(), updates, runtime, cloudflaredExecutable: options.cloudflaredExecutable, dnsCheck: hostname => checkLocalDns(hostname), dnsFlush: () => flushDnsCache(), dnsRecord: (accountId, hostname, tunnelId) => new CloudflareDnsClient({ certPath: certFor(accountId) }).checkTunnelRecord(hostname, tunnelId), zoneFor: accountId => new CloudflareDnsClient({ certPath: certFor(accountId) }).zoneName() });
  return service;
}

function routeValue<T>(result: { ok: true; value: T } | { ok: false; error: any }, change = false): T {
  if (result.ok) return result.value;
  const error = result.error ?? {};
  // Cloudflare removed the CIDR-addressed route endpoints on 2026-10-05; older cloudflared still calls them.
  const hint = change ? ' If cloudflared is older than 2026.10, update it: Cloudflare retired the route endpoints older versions use.' : '';
  throw Object.assign(new Error(`${error.summary ?? error.reason ?? error.title ?? 'cloudflared could not change the network routes.'}${hint}`), { code: error.code, detail: error.stderr });
}

/** Whether a cloudflared version (YYYY.M.P) predates the route API change of 2026-10-05. */
export function routesNeedNewerCloudflared(version: string): boolean {
  const [year, month] = version.split('.').map(Number);
  return Number.isFinite(year) && Number.isFinite(month) && (year < 2026 || (year === 2026 && month < 10));
}
