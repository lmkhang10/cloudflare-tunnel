import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { redact } from '../core/redact.js';

const LOG_ROTATE_BYTES = 1024 * 1024;

export type ManagedProcessState = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export class ManagedSession {
  state: ManagedProcessState = 'starting';
  readonly startedAt = new Date().toISOString();
  readonly pid?: number;
  private logText = '';
  private readonly events = new EventEmitter();

  constructor(readonly key: string, readonly child: ChildProcess, private readonly maxLogBytes: number, readonly metricsAddress?: string, private readonly logFile?: string) {
    this.pid = child.pid;
    if (logFile) { try { mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 }); this.appendFile(`--- connector started ${this.startedAt} ---\n`); } catch {} }
  }

  markExited(): void { this.events.emit('exit'); }

  append(value: string): void {
    const safe = redact(value);
    this.logText = Buffer.from(this.logText + safe).subarray(-this.maxLogBytes).toString('utf8');
    this.appendFile(safe);
    this.events.emit('output', this.logText);
  }

  /** Keeps logs across restarts of the background service; rotates to `.1` at 1 MB. */
  private appendFile(text: string): void {
    if (!this.logFile) return;
    try {
      try { if (statSync(this.logFile).size > LOG_ROTATE_BYTES) renameSync(this.logFile, `${this.logFile}.1`); } catch {}
      appendFileSync(this.logFile, text, { mode: 0o600 });
    } catch { /* A full disk must not stop the connector. */ }
  }

  logs(): string { return this.logText; }

  waitForOutput(pattern: RegExp, timeoutMs: number): Promise<string> {
    if (pattern.test(this.logText)) return Promise.resolve(this.logText);
    return new Promise((resolve, reject) => {
      const output = (logs: string) => {
        if (!pattern.test(logs)) return;
        cleanup(); resolve(logs);
      };
      const exited = () => { cleanup(); reject(new Error('The process exited before producing the expected output.')); };
      const timeout = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for process output: ${pattern}`)); }, timeoutMs);
      const cleanup = () => { clearTimeout(timeout); this.events.off('output', output); this.events.off('exit', exited); };
      this.events.on('output', output);
      if (['stopped', 'failed'].includes(this.state)) return exited();
      this.events.once('exit', exited);
    });
  }
}

export interface ConnectorExit { key: string; state: ManagedProcessState; code: number | null; expected: boolean; }

export class ProcessSupervisor {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly maxLogBytes: number;
  private readonly events = new EventEmitter();

  /** Fires after a connector exits; `expected` is false when nobody asked it to stop. */
  onExit(listener: (exit: ConnectorExit) => void): () => void { this.events.on('exit', listener); return () => this.events.off('exit', listener); }

  runningKeys(): string[] { return [...this.sessions.values()].filter(session => ['starting', 'running'].includes(session.state)).map(session => session.key); }

  async stopAll(graceMs?: number): Promise<void> { await Promise.all(this.runningKeys().map(key => this.stop(key, graceMs))); }

  constructor(options: { maxLogBytes?: number } = {}) { this.maxLogBytes = options.maxLogBytes ?? 256 * 1024; }

  /** `metricsAddress` is where this connector's `--metrics` server listens; `logFile` keeps its output on disk. */
  async start(options: { key: string; executable: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string; metricsAddress?: string; logFile?: string }): Promise<ManagedSession> {
    const existing = this.sessions.get(options.key);
    if (existing && ['starting', 'running', 'stopping'].includes(existing.state)) throw new Error(`A connector is already running for ${options.key}.`);
    const child = spawn(options.executable, options.args, { cwd: options.cwd, env: options.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const session = new ManagedSession(options.key, child, this.maxLogBytes, options.metricsAddress, options.logFile);
    this.sessions.set(options.key, session);
    child.stdout?.on('data', chunk => session.append(chunk.toString('utf8')));
    child.stderr?.on('data', chunk => session.append(chunk.toString('utf8')));
    child.on('close', code => {
      const expected = session.state === 'stopping';
      session.state = code === 0 || expected ? 'stopped' : 'failed'; session.markExited();
      if (this.sessions.get(options.key) === session) this.events.emit('exit', { key: options.key, state: session.state, code, expected });
    });
    return new Promise((resolve, reject) => {
      child.once('spawn', () => { session.state = 'running'; resolve(session); });
      child.once('error', error => { session.state = 'failed'; session.append(error.message); reject(error); });
    });
  }

  status(key: string): { state: ManagedProcessState; pid?: number; logs: string; metricsAddress?: string; startedAt?: string } {
    const session = this.sessions.get(key);
    return session ? { state: session.state, pid: session.pid, logs: session.logs(), metricsAddress: session.metricsAddress, startedAt: session.startedAt } : { state: 'stopped', logs: '' };
  }

  async stop(key: string, graceMs = 2_000): Promise<{ stopped: boolean; forceRequired: boolean }> {
    const session = this.sessions.get(key);
    if (!session || ['stopped', 'failed'].includes(session.state)) return { stopped: true, forceRequired: false };
    session.state = 'stopping';
    session.child.kill('SIGTERM');
    const stopped = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), graceMs);
      session.child.once('close', () => { clearTimeout(timer); resolve(true); });
    });
    if (stopped) session.state = 'stopped';
    if (stopped) return { stopped: true, forceRequired: false };
    session.child.kill('SIGKILL');
    const forceStopped = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), graceMs);
      session.child.once('close', () => { clearTimeout(timer); resolve(true); });
    });
    if (forceStopped) session.state = 'stopped';
    return { stopped: forceStopped, forceRequired: true };
  }
}
