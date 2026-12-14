import type { ActivityFeed } from '../app/activity.js';
import type { TrafficSummary } from '../core/offline-page.js';

/** How often Cloudflare's analytics are read for running custom domains. Analytics lag a few minutes anyway. */
export const TRAFFIC_CHECK_MS = 30 * 60_000;
/** Below this many requests in the hour, a high error rate is noise, not a problem. */
const MIN_ERRORS = 20;

export interface TrafficMonitorDeps {
  /** Running custom-domain projects whose account has an API token. */
  projects(): Array<{ projectId: string; name: string }>;
  traffic(projectId: string): Promise<TrafficSummary>;
  /** Accounts with an offline page in use, and their Worker requests today. */
  workers(): Promise<Array<{ accountId: string; label: string; warning?: string }>>;
  settings(): { notifyOnTrafficProblems: boolean; trafficAlertErrorRate: number };
  feed: ActivityFeed;
  log(level: 'info' | 'warn', message: string): void;
}

/**
 * Reads the last hour of each running custom domain from Cloudflare and notifies once when its errors rise,
 * when one path causes most of them, or when Worker requests near the daily limit. A problem is not repeated
 * while it lasts; when it clears, a quiet "back to normal" entry goes to the activity feed.
 */
export class TrafficMonitor {
  private readonly active = new Map<string, { title: string; projectId?: string }>();
  private running = false;
  constructor(private readonly deps: TrafficMonitorDeps) {}

  async check(): Promise<void> {
    const settings = this.deps.settings();
    if (!settings.notifyOnTrafficProblems || this.running) return;
    this.running = true;
    try {
      const seen = new Set<string>();
      for (const { projectId, name } of this.deps.projects()) {
        let summary: TrafficSummary;
        try { summary = await this.deps.traffic(projectId); }
        catch (error) { this.deps.log('warn', `Traffic check for ${name} failed: ${error instanceof Error ? error.message : String(error)}`); for (const key of this.active.keys()) if (key.startsWith(`${projectId}:`)) seen.add(key); continue; }
        for (const problem of trafficProblems(summary, settings.trafficAlertErrorRate)) {
          const key = `${projectId}:${problem.key}`; seen.add(key);
          if (this.active.has(key)) continue;
          const title = `${name}: ${problem.title}`;
          this.active.set(key, { title, projectId });
          this.deps.feed.push({ type: 'traffic-alert', title, message: problem.message, projectId, notify: true });
        }
      }
      try {
        for (const account of await this.deps.workers()) {
          if (!account.warning) continue;
          const key = `account:${account.accountId}:workers`; seen.add(key);
          if (this.active.has(key)) continue;
          const title = `${account.label}: Worker requests near the daily limit`;
          this.active.set(key, { title });
          this.deps.feed.push({ type: 'traffic-alert', title, message: account.warning, notify: true });
        }
      } catch (error) {
        this.deps.log('warn', `Worker usage check failed: ${error instanceof Error ? error.message : String(error)}`);
        for (const key of this.active.keys()) if (key.startsWith('account:')) seen.add(key);
      }
      for (const [key, problem] of [...this.active]) {
        if (seen.has(key)) continue;
        this.active.delete(key);
        this.deps.feed.push({ type: 'traffic-alert', title: problem.title.replace(/: .*$/, ': back to normal'), message: 'The problem reported earlier is gone in the last hour of Cloudflare\'s numbers.', projectId: problem.projectId, notify: false });
      }
    } finally { this.running = false; }
  }
}

/** Problems in an hour of traffic worth a notification. `key` stays the same while the same problem lasts. */
export function trafficProblems(summary: TrafficSummary, errorRatePercent: number): Array<{ key: string; title: string; message: string }> {
  const problems: Array<{ key: string; title: string; message: string }> = [];
  const n = (value: number) => value.toLocaleString('en-US');
  const errors5xx = summary.classes['5xx'];
  if (errors5xx >= MIN_ERRORS && summary.serverErrorRate * 100 >= errorRatePercent) {
    const top = summary.topErrors.filter(item => item.status >= 500).slice(0, 3).map(item => `${item.status} ×${n(item.count)}`).join(', ');
    const finding = summary.details?.findings.find(text => /502 or 530|timed out/.test(text));
    problems.push({ key: '5xx', title: 'many failed requests', message: `${Math.round(summary.serverErrorRate * 100)}% of requests to ${summary.hostname} in the last hour failed (${top}).${finding ? ` ${finding}` : ''}` });
  }
  const path = summary.details?.findings.find(text => / caused \d+% of the errors/.test(text));
  const errors = errors5xx + summary.classes['4xx'];
  if (path && errors >= MIN_ERRORS * 2) {
    const name = path.split(' caused ')[0];
    problems.push({ key: `path:${name}`, title: `errors from ${name}`, message: `${path} ${n(errors)} errors on ${summary.hostname} in the last hour.` });
  }
  return problems;
}
