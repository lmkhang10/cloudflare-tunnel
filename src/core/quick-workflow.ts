import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Profile } from './types.js';
import { applyTlsOptions, quickOriginFlags, type OriginOptions } from './origin-options.js';
import { readQuickTunnelHostname } from '../providers/connector-metrics.js';
import { validateTunnelConfig } from './validation.js';
import { checkOrigin, type OriginCheckResult } from './origin-check.js';
import { WorkflowRunner } from './workflow.js';
import type { StateStore } from '../persistence/store.js';
import type { ProcessSupervisor } from '../providers/process-supervisor.js';

const QUICK_URL = /https:\/\/[-a-z0-9]+\.trycloudflare\.com/i;
type QuickInput = { projectPath: string; displayName?: string; profile: Profile; localUrl: string; origin?: OriginOptions; allowedEmails?: string[] };

const activeConnectorError = { code: 'CONNECTOR_ALREADY_RUNNING', reason: 'A Quick Tunnel connector is already running for this project.', fix: 'Stop or restart the project instead of starting it again.' };

export class QuickTunnelWorkflow {
  private readonly store: StateStore;
  private readonly supervisor: ProcessSupervisor;
  private readonly executable: () => string;
  private readonly baseArgs: string[];
  private readonly runArgs: () => string[];
  private readonly env?: NodeJS.ProcessEnv;
  private readonly originCheck: (url: string) => Promise<OriginCheckResult>;
  private readonly metricsAddress?: () => Promise<string | undefined>;
  private readonly logFileFor?: (projectId: string) => string | undefined;
  private readonly isolatedConfig?: string;

  /**
   * `metricsAddress` gives each connector its own `--metrics` listener; `isolatedConfig` is an app-owned config
   * file passed with `--config`, so a `~/.cloudflared/config.yml` with ingress rules cannot turn every request into a 404.
   */
  constructor(options: { store: StateStore; supervisor: ProcessSupervisor; executable?: string | (() => string); baseArgs?: string[]; runArgs?: () => string[]; env?: NodeJS.ProcessEnv; originCheck?: (url: string) => Promise<OriginCheckResult>; metricsAddress?: () => Promise<string | undefined>; logFileFor?: (projectId: string) => string | undefined; isolatedConfig?: string }) {
    const executable = options.executable ?? 'cloudflared';
    this.store = options.store; this.supervisor = options.supervisor; this.executable = typeof executable === 'function' ? executable : () => executable;
    this.baseArgs = options.baseArgs ?? []; this.runArgs = options.runArgs ?? (() => []); this.env = options.env; this.originCheck = options.originCheck ?? (url => checkOrigin(url));
    this.metricsAddress = options.metricsAddress; this.logFileFor = options.logFileFor; this.isolatedConfig = options.isolatedConfig;
  }

  /** Arguments for `cloudflared`, without the executable. */
  connectorArgs(input: { localUrl: string; origin?: OriginOptions; allowedEmails?: string[] }, metrics?: string): string[] {
    return [
      ...this.baseArgs, 'tunnel', ...this.runArgs(),
      ...(this.isolatedConfig ? ['--config', this.ensureIsolatedConfig()] : []),
      ...(metrics ? ['--metrics', metrics] : []),
      ...quickOriginFlags(input.origin),
      ...(input.allowedEmails ?? []).flatMap(email => ['--allowed-mail', email]),
      '--url', input.localUrl,
    ];
  }

  /** cloudflared logs an error for an empty file, so the file sets one option to its default value. */
  private ensureIsolatedConfig(): string {
    const file = this.isolatedConfig!;
    try { mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, '# Owned by Cloudflare Tunnel Kit. Keeps ~/.cloudflared/config.yml away from Quick Tunnels.\nmetrics-update-freq: 5s\n', { mode: 0o600, flag: 'wx' }); } catch {}
    return file;
  }

  async run(input: QuickInput): Promise<any> {
    const validation = validateTunnelConfig({ profile: input.profile, operation: 'quick', localUrl: input.localUrl, projectRoot: input.projectPath, allowPrivateNetwork: input.origin?.allowPrivateNetwork });
    if (!validation.ok) return { state: 'failed', error: validation.issues[0], issues: validation.issues };
    const projectPath = path.resolve(input.projectPath);
    const saved = this.store.listProjects().find(project => project.path === projectPath);
    if (saved && this.store.getTunnelForProject(saved.id)?.kind === 'named') {
      const error = { code: 'PROJECT_TUNNEL_KIND_CONFLICT', reason: 'This folder already has a saved custom-domain project.', fix: 'Choose a different project folder or manage the existing project.' };
      return { state: 'failed', projectId: saved.id, error };
    }
    if (saved && this.connectorIsActive(`quick:${saved.id}`)) return { state: 'failed', projectId: saved.id, error: activeConnectorError };
    const project = this.store.saveProject({ displayName: input.displayName ?? path.basename(input.projectPath), path: projectPath, profile: input.profile });
    this.store.saveTunnel({ projectId: project.id, kind: 'quick', localUrl: input.localUrl, origin: input.origin, allowedEmails: input.allowedEmails });
    const run = this.store.createWorkflow({ projectId: project.id, kind: 'quick' });
    const runner = new WorkflowRunner(this.store, run.id);
    const origin = applyTlsOptions(await this.originCheck(input.localUrl), input.origin);
    if (!origin.reachable) {
      runner.fail('origin', origin.error);
      return { state: 'failed', projectId: project.id, runId: run.id, error: origin.error };
    }
    await runner.step('origin', async () => ({ state: origin.warning ? 'warning' : 'succeeded', value: origin, effects: ['Verified the local application is reachable.'] }));
    const sessionKey = `quick:${project.id}`;
    if (this.connectorIsActive(sessionKey)) {
      runner.fail('connector', activeConnectorError);
      return { state: 'failed', projectId: project.id, runId: run.id, error: activeConnectorError };
    }
    try {
      const metrics = await this.metricsAddress?.().catch(() => undefined);
      const session = await this.supervisor.start({ key: sessionKey, executable: this.executable(), args: this.connectorArgs(input, metrics), env: this.env, metricsAddress: metrics, logFile: this.logFileFor?.(project.id) });
      const publicUrl = await this.waitForUrl(session, metrics);
      await runner.step('connector', async () => ({ value: { publicUrl }, effects: [`Started Quick Tunnel at ${publicUrl}.`] }));
      this.store.saveSession({ projectId: project.id, processKey: sessionKey, pid: session.pid, state: 'running', ephemeralUrl: publicUrl, executable: this.executable() });
      this.store.completeWorkflow(run.id, 'succeeded');
      return { state: 'succeeded', projectId: project.id, runId: run.id, sessionKey, publicUrl };
    } catch (error) {
      await this.supervisor.stop(sessionKey);
      const safe = { code: 'QUICK_URL_NOT_RECEIVED', reason: error instanceof Error ? error.message : String(error), fix: 'Check cloudflared connectivity and retry.' };
      runner.fail('connector', safe);
      return { state: 'failed', projectId: project.id, runId: run.id, error: safe };
    }
  }

  /** Reads the hostname from the metrics server, falling back to the URL cloudflared prints in its log. */
  private async waitForUrl(session: { logs(): string; state: string; waitForOutput(pattern: RegExp, timeoutMs: number): Promise<string> }, metrics: string | undefined, timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    const fromLogs = session.waitForOutput(QUICK_URL, timeoutMs).then(logs => logs.match(QUICK_URL)?.[0]);
    if (!metrics) { const url = await fromLogs; if (!url) throw new Error('Quick Tunnel URL was not received.'); return url; }
    let failure: unknown; fromLogs.catch(error => { failure = error; });
    while (Date.now() < deadline) {
      const hostname = await readQuickTunnelHostname(metrics);
      if (hostname) return `https://${hostname}`;
      const logged = session.logs().match(QUICK_URL)?.[0];
      if (logged) return logged;
      if (failure || ['stopped', 'failed'].includes(session.state)) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const logged = session.logs().match(QUICK_URL)?.[0];
    if (logged) return logged;
    throw failure instanceof Error ? failure : new Error('Quick Tunnel URL was not received.');
  }

  private connectorIsActive(sessionKey: string): boolean {
    return ['starting', 'running', 'stopping'].includes(this.supervisor.status(sessionKey).state);
  }

  async stop(projectId: string): Promise<void> {
    const saved = this.store.getLatestSession(projectId);
    await this.supervisor.stop(saved.processKey);
    this.store.stopSession(saved.id);
  }

  async restart(projectId: string): Promise<any> {
    const project = this.store.getProject(projectId); const tunnel = this.store.getTunnelForProject(projectId);
    if (!tunnel?.localUrl) throw new Error('Saved Quick Tunnel settings are incomplete.');
    return this.run({ projectPath: project.path, displayName: project.displayName, profile: project.profile, localUrl: tunnel.localUrl, origin: tunnel.origin, allowedEmails: tunnel.allowedEmails });
  }
}
