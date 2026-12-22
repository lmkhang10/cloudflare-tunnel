import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { createTunnelKitService, type TunnelKitService } from '../app/service.js';
import { appPathsFor } from '../app/paths.js';
import { createServer } from '../ui/server.js';
import { findDaemon, removeDaemonInfo, writeDaemonInfo } from './lock.js';
import { spawnDetached } from './client.js';
import { createFileLogger, type Logger } from './logger.js';
import { ConnectorHealthMonitor, ConnectorWatchdog } from './watchdog.js';
import { TRAFFIC_CHECK_MS, TrafficMonitor } from './traffic-monitor.js';
import { readReady } from '../providers/connector-metrics.js';
import { launchTray, runtimeStatus } from '../desktop/runtime.js';
import { syncAppBundle } from '../desktop/bundle.js';
import { withCommonBinDirs, withSystemResolver } from '../providers/executables.js';

export interface DaemonOptions { dataDir: string; version: string; nodePath: string; cliPath: string; port?: number; tray?: boolean; echo?: boolean; }

const RESUME_TTL_MS = 10 * 60_000;
const UPDATE_SETTINGS_POLL_MS = 30_000;
const MILLIS_PER_HOUR = 3_600_000;
const HEALTH_CHECK_MS = 30_000;

interface DaemonResume { projectIds: string[]; savedAt: string; uiPort?: number; }

/**
 * Runs the background service: owns every cloudflared connector, serves the UI/API on loopback,
 * restores auto-start projects, restarts crashed connectors, and checks for updates.
 * Resolves with the exit code once shut down.
 */
export async function runDaemon(options: DaemonOptions): Promise<number> {
  const paths = appPathsFor(options.dataDir);
  const log = createFileLogger(paths.logsDir, { echo: options.echo });
  // Keep the ownership lock separate from the state DB, which the CLI also needs to access.
  // SQLite releases the lock if the daemon dies, including when it cannot clean up daemon.json.
  const ownership = new Database(path.join(paths.dataDir, 'daemon-lock.db'), { timeout: 0 });
  const releaseOwnership = () => { if (ownership.open) ownership.close(); };
  try {
    try { ownership.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error;
      log('info', 'Another process already owns the background service.');
      return 0;
    }
    return await runOwnedDaemon(options, paths, log, releaseOwnership);
  } finally { releaseOwnership(); }
}

type Shutdown = (code?: number, reason?: string, afterStopped?: () => Promise<void>) => Promise<number>;

async function runOwnedDaemon(options: DaemonOptions, paths: ReturnType<typeof appPathsFor>, log: Logger, releaseOwnership: () => void): Promise<number> {
  const existing = await findDaemon(options.dataDir);
  if (existing) { log('info', `Another background service is already running (pid ${existing.pid}).`); return 0; }

  // launchd starts agents in "/"; the UI suggests the working directory as a project folder.
  try { process.chdir(os.homedir()); } catch {}
  // Started from the Dock or launchd, the service inherits a minimal PATH; every connector it spawns needs the usual folders.
  process.env.PATH = withCommonBinDirs(process.env.PATH);
  process.env.GODEBUG = withSystemResolver();
  const env = process.env.CLOUDFLARE_TOOL_KIT_DATA_DIR ? { CLOUDFLARE_TOOL_KIT_DATA_DIR: process.env.CLOUDFLARE_TOOL_KIT_DATA_DIR } : undefined;
  const service = createTunnelKitService({ dataDir: options.dataDir, version: options.version, runtime: { nodePath: options.nodePath, cliPath: options.cliPath, env } });
  const settings = service.getSettings();
  const resumeFile = path.join(options.dataDir, 'resume.json');
  const resume = readResume(resumeFile);
  const token = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  let shuttingDown: Promise<number> | undefined;
  let watchdog: ConnectorWatchdog | undefined;
  let updateTimer: NodeJS.Timeout | undefined;
  let healthTimer: NodeJS.Timeout | undefined;
  let trafficTimer: NodeJS.Timeout | undefined;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>(resolve => { resolveExit = resolve; });

  const closed = service.reconcileSessions();
  if (closed) log('info', `Closed ${closed} connector session(s) left over from a previous run.`);
  service.accounts?.assignLegacyTunnels();

  const shutdown: Shutdown = (code = 0, reason = 'shutdown requested', afterStopped) => {
    shuttingDown ??= (async () => {
      log('info', `Stopping background service: ${reason}.`);
      watchdog?.dispose(); clearInterval(updateTimer); clearInterval(healthTimer); clearInterval(trafficTimer);
      await service.stopAll().catch(error => log('error', `Stopping connectors failed: ${error.message}`));
      // Dashboards hold Server-Sent Events connections open; close them so the server can stop.
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      removeDaemonInfo(options.dataDir); service.close();
      releaseOwnership();
      await afterStopped?.().catch(error => log('error', `Could not restart the background service: ${error.message}`));
      resolveExit(code); return code;
    })();
    return shuttingDown;
  };

  const server = createServer({
    service, version: options.version, sessionToken: token,
    daemon: {
      pid: process.pid, startedAt,
      // resume: the next service start brings back the tunnels running now (used by `daemon restart`).
      shutdown: async ({ resume = false } = {}) => {
        if (resume) writeResume(resumeFile, service.runningProjectIds());
        setTimeout(() => void shutdown(0), 50); return { stopping: true, resume };
      },
      installUpdate: () => installUpdate(service, options, port, log, shutdown),
    },
  });
  const requestedPort = options.port ?? settings.uiPort;
  // A browser can only reconnect to its current address. Reuse an automatic port after an update.
  const port = await listen(server, requestedPort || resume?.uiPort || 0, log);
  rmSync(resumeFile, { force: true });
  const url = `http://127.0.0.1:${port}`;
  writeDaemonInfo(options.dataDir, { pid: process.pid, port, token, version: options.version, startedAt, url });
  log('info', `Cloudflare Tool Kit v${options.version} background service ready at ${url} (pid ${process.pid}).`);

  watchdog = new ConnectorWatchdog({
    onExit: listener => (service as any).supervisor.onExit(listener),
    projectIdForKey: key => (service as any).store.findProjectIdBySessionKey(key),
    projectName: id => { try { return (service as any).store.getProject(id).displayName; } catch { return 'Project'; } },
    start: id => service.start(id),
    settings: () => service.getSettings(),
    feed: service.feed, log,
  });

  const projectName = (id: string) => { try { return (service as any).store.getProject(id).displayName; } catch { return 'Project'; } };
  const health = new ConnectorHealthMonitor({
    running: () => service.runningProjectIds().map(projectId => { const session = (service as any).store.getLatestSession(projectId); return { projectId, metricsAddress: (service as any).supervisor.status(session.processKey).metricsAddress }; }),
    ready: address => readReady(address, 2_000),
    restart: id => service.restart(id),
    projectName, settings: () => service.getSettings(), feed: service.feed, log,
  });
  healthTimer = setInterval(() => { if (!shuttingDown && !service.busy) void health.check().catch(error => log('warn', `Health check failed: ${error.message}`)); }, HEALTH_CHECK_MS);
  healthTimer.unref();

  const traffic = new TrafficMonitor({
    projects: () => service.trafficWatchProjects(),
    traffic: id => service.projectTraffic(id, 1),
    workers: () => service.workersWarnings(),
    settings: () => service.getSettings(), feed: service.feed,
    log: (level, message) => log(level, message),
  });
  trafficTimer = setInterval(() => { if (!shuttingDown) void traffic.check().catch(error => log('warn', `Traffic check failed: ${error.message}`)); }, TRAFFIC_CHECK_MS);
  trafficTimer.unref();

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void shutdown(0, signal));

  await restoreProjects(service, resume?.projectIds ?? [], log);
  if (shuttingDown) return exited;
  if (options.tray !== false) void startTray(options, paths.runtimeDir, service.getSettings().trayEnabled, log);

  let lastUpdateCheckAt: number | undefined;
  let checkingForUpdates = false;
  // The CLI and UI both persist settings in SQLite. Polling keeps changes responsive and avoids
  // passing multiday intervals beyond Node's maximum timer delay.
  updateTimer = setInterval(async () => {
    if (checkingForUpdates) return;
    try {
      const current = service.getSettings();
      if (!current.checkForUpdates) {
        lastUpdateCheckAt = undefined;
        return;
      }
      const now = Date.now();
      if (lastUpdateCheckAt !== undefined && now - lastUpdateCheckAt < current.updateCheckIntervalHours * MILLIS_PER_HOUR) return;
      lastUpdateCheckAt = now;
      checkingForUpdates = true;
      const state = await service.checkForUpdates();
      if (shuttingDown || !state.available || state.installKind !== 'global' || service.busy) return;
      const { checkForUpdates, autoInstallUpdates } = service.getSettings();
      if (checkForUpdates && autoInstallUpdates) await installUpdate(service, options, port, log, shutdown);
    } catch (error) {
      log('warn', `Update check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      checkingForUpdates = false;
    }
  }, UPDATE_SETTINGS_POLL_MS);
  updateTimer.unref();

  return exited;
}

function listen(server: ReturnType<typeof createServer>, port: number, log: Logger): Promise<number> {
  const attempt = (value: number) => new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(value, '127.0.0.1', () => { server.off('error', reject); resolve((server.address() as { port: number }).port); });
  });
  return attempt(port).catch(error => {
    if (!port) throw error;
    log('warn', `Port ${port} is unavailable (${error.code ?? error.message}); using a free port instead.`);
    return attempt(0);
  });
}

function readResume(file: string): DaemonResume | undefined {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as DaemonResume;
    if (!Array.isArray(saved.projectIds) || !(Date.now() - Date.parse(saved.savedAt) < RESUME_TTL_MS)) return;
    if (saved.uiPort !== undefined && (!Number.isInteger(saved.uiPort) || saved.uiPort < 1 || saved.uiPort > 65535)) delete saved.uiPort;
    return saved;
  } catch {}
}

function writeResume(file: string, projectIds: string[], uiPort?: number): void {
  const resume: DaemonResume = { projectIds, savedAt: new Date().toISOString(), uiPort };
  writeFileSync(file, JSON.stringify(resume), { mode: 0o600 });
}

async function restoreProjects(service: TunnelKitService, projectIds: string[], log: Logger): Promise<void> {
  const ids = new Set(projectIds);
  if (service.getSettings().restoreTunnelsOnLaunch) for (const project of (service as any).store.listProjects()) if (project.autoStart) ids.add(project.id);
  // Projects start in parallel; each named setup spends several seconds on Cloudflare round-trips.
  await Promise.all([...ids].map(async id => {
    // Project ids look like tokens to the log redactor, so log the display name instead.
    let name = 'a project'; try { name = (service as any).store.getProject(id).displayName; } catch {}
    try {
      const result = await service.start(id);
      if (result?.state === 'failed') log('warn', `Could not restore ${name}: ${result.error?.reason ?? result.error?.summary ?? 'unknown error'}`);
      else log('info', `Restored ${name}.`);
    } catch (error) { log('warn', `Could not restore ${name}: ${error instanceof Error ? error.message : String(error)}`); }
  }));
}

/** Repairs the macOS app even when the tray does not start with the service: it can still be opened from the Dock. */
async function startTray(options: DaemonOptions, runtimeDir: string, launch: boolean, log: Logger): Promise<void> {
  const runtime = runtimeStatus(runtimeDir);
  if (!runtime.installed || !runtime.binary) return;
  if (!runtime.current) log('warn', `Desktop runtime ${runtime.version} differs from ${runtime.expected}; run \`cftk tray\` to update it.`);
  const { dataDir, nodePath, cliPath, version } = options;
  let appBinary: string | undefined;
  if (process.platform === 'darwin') {
    try { appBinary = await syncAppBundle({ runtime, config: { version, nodePath, cliPath, dataDir } }); }
    catch (error) { log('warn', `Could not update the macOS app; run \`cftk tray --reinstall-app\`: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (!launch) return;
  try { await launchTray({ binary: runtime.binary, appBinary, dataDir, nodePath, cliPath }); }
  catch (error) { log('warn', `Could not start the menu bar app: ${error instanceof Error ? error.message : String(error)}`); }
}

/**
 * Installs the new version, then hands running projects to a fresh daemon. Any failure before the
 * hand-off leaves the current daemon and its connectors untouched.
 */
async function installUpdate(service: TunnelKitService, options: DaemonOptions, port: number, log: Logger, shutdown: Shutdown): Promise<any> {
  if (!service.updates) throw new Error('Updates are not available.');
  if (service.busy) throw new Error('A tunnel setup is still running. Try again when it finishes.');
  try {
    const { version } = await service.updates.install();
    log('info', `Installed cftk ${version}; restarting the background service.`);
    service.feed.push({ type: 'update-installed', title: `cftk ${version} installed`, message: 'Restarting the background service. Running tunnels will reconnect in a few seconds.', notify: true });
    writeResume(path.join(options.dataDir, 'resume.json'), service.runningProjectIds(), port);
    setTimeout(() => {
      const underLaunchd = process.env.CFTUNNEL_LAUNCHD === '1';
      // launchd restarts the agent after a non-zero exit; otherwise start the replacement ourselves.
      const args = [options.cliPath, 'daemon', 'run'];
      if (options.port !== undefined) args.push('--port', String(options.port));
      if (options.tray === false) args.push('--no-tray');
      void shutdown(underLaunchd ? 75 : 0, `update to ${version}`, underLaunchd ? undefined : () =>
        spawnDetached(options.nodePath, args, { ...process.env, CLOUDFLARE_TOOL_KIT_DATA_DIR: options.dataDir }));
    }, 500);
    return { installed: version, restarting: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log('error', `Update failed: ${message}`);
    service.feed.push({ type: 'update-failed', title: 'Update failed', message, notify: true });
    throw error;
  }
}
