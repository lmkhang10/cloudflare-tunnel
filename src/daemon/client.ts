import { spawn } from 'node:child_process';
import { findDaemon, type DaemonInfo } from './lock.js';

export class DaemonClient {
  constructor(readonly info: DaemonInfo) {}

  async get(pathname: string): Promise<any> { return this.request('GET', pathname); }
  async post(pathname: string, body: unknown = {}): Promise<any> { return this.request('POST', pathname, body); }

  private async request(method: string, pathname: string, body?: unknown): Promise<any> {
    const response = await fetch(`${this.info.url}${pathname}`, {
      method, headers: { 'content-type': 'application/json', 'x-confirmation-token': this.info.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json().catch(() => ({ error: 'Invalid response from the background service.' }));
    if (!response.ok) throw new Error(value.error ?? `Background service request failed (${response.status}).`);
    return value;
  }
}

/** The TunnelKitService surface used by the CLI and wizard, served by the background daemon. */
export function remoteService(client: DaemonClient): any {
  const project = (id: string, action: string) => client.post(`/api/projects/${encodeURIComponent(id)}/${action}`);
  return {
    remote: true,
    listProjects: async () => (await client.get('/api/projects')).projects,
    getProject: (id: string) => client.get(`/api/projects/${encodeURIComponent(id)}`),
    doctor: (options: { deep?: boolean; projectId?: string } = {}) => client.get(`/api/doctor${options.deep ? `?deep=1${options.projectId ? `&project=${encodeURIComponent(options.projectId)}` : ''}` : ''}`),
    prepareQuick: (input: any) => client.post('/api/plans/quick', input),
    prepareNamed: (input: any) => client.post('/api/plans/named', input),
    execute: (planId: string, confirmations: string[]) => client.post('/api/execute', { planId, confirmations }),
    start: (id: string) => project(id, 'start'), stop: (id: string) => project(id, 'stop'),
    startAll: async (filter: { folder?: string }) => (await client.post('/api/projects/start-all', filter)).results,
    stopAll: (filter: { folder?: string }) => client.post('/api/projects/stop-all', filter),
    restart: (id: string) => project(id, 'restart'), retry: (id: string) => project(id, 'retry'), replaceDns: (id: string) => project(id, 'replace-dns'),
    checkProjectDns: (id: string) => project(id, 'dns-check'), flushDnsCache: () => client.post('/api/dns/flush'),
    resolveProjectId: async (reference: string) => (await client.get(`/api/resolve?ref=${encodeURIComponent(reference)}`)).projectId,
    projectLogs: async (id: string, options: { lines?: number } = {}) => (await client.get(`/api/projects/${encodeURIComponent(id)}/logs?lines=${options.lines ?? 200}`)).logs,
    publicUrlQr: (id: string) => client.get(`/api/projects/${encodeURIComponent(id)}/qr`),
    updateProject: (id: string, input: unknown) => client.post(`/api/projects/${encodeURIComponent(id)}/update`, input),
    deleteProject: (id: string) => project(id, 'delete'), removeLocal: (id: string) => project(id, 'remove-local'),
    updateProjectSettings: (id: string, input: unknown) => client.post(`/api/projects/${encodeURIComponent(id)}/settings`, input),
    connectors: (id: string) => client.get(`/api/projects/${encodeURIComponent(id)}/connectors`),
    collectDiagnostics: (id: string) => project(id, 'diagnostics'), cleanupConnections: (id: string) => project(id, 'cleanup-connections'),
    close: () => undefined,
  };
}

export async function connectDaemon(dataDir: string): Promise<DaemonClient | undefined> {
  const info = await findDaemon(dataDir);
  return info ? new DaemonClient(info) : undefined;
}

/** Waits for the operating system to start the detached child before reporting success. */
export function spawnDetached(executable: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: 'ignore', env });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

/** Starts `cftk daemon run` detached from the terminal and waits until it answers. */
export async function spawnDaemon(options: { nodePath: string; cliPath: string; dataDir: string; args?: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<DaemonClient> {
  await spawnDetached(options.nodePath, [options.cliPath, 'daemon', 'run', ...(options.args ?? [])], options.env);
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    const client = await connectDaemon(options.dataDir);
    if (client) return client;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('The background service did not start. Check the log in the app data folder (logs/daemon.log).');
}
