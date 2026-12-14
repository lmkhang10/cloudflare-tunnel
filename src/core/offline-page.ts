import crypto from 'node:crypto';
import type { TrafficDetails, TrafficGroup, TrafficTotals } from '../providers/cloudflare-edge.js';

/** What Cloudflare answers when the tunnel has no connector (1033 → 530) or cloudflared cannot reach the app (502, 504). */
export const OFFLINE_STATUSES = [502, 504, 530];
export const DEFAULT_OFFLINE_TITLE = 'Back soon';
export const DEFAULT_OFFLINE_MESSAGE = 'This site is offline for a moment. Please try again shortly.';
const MAX_TITLE = 80; const MAX_MESSAGE = 500;

export interface OfflinePageText { title: string; message: string; }

/** One Worker per hostname, named so it is recognizable in the Cloudflare dashboard and fits the 63-character limit. */
export function offlineScriptName(hostname: string): string {
  const slug = hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const name = `cftunnel-offline-${slug}`;
  if (name.length <= 63) return name;
  const hash = crypto.createHash('sha256').update(hostname.toLowerCase()).digest('hex').slice(0, 8);
  return `${name.slice(0, 54).replace(/-+$/, '')}-${hash}`;
}

/** Plain text only: no control characters, bounded length. HTML is escaped when the page is built. */
export function normalizeOfflineText(input: { title?: unknown; message?: unknown }, previous?: OfflinePageText): OfflinePageText {
  const clean = (value: unknown, fallback: string, max: number, label: string) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string') throw new Error(`The offline page ${label} must be text.`);
    const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
    if (!text) return fallback;
    if (text.length > max) throw new Error(`The offline page ${label} can be at most ${max} characters.`);
    return text;
  };
  return {
    title: clean(input.title, previous?.title ?? DEFAULT_OFFLINE_TITLE, MAX_TITLE, 'title').replace(/\n/g, ' '),
    message: clean(input.message, previous?.message ?? DEFAULT_OFFLINE_MESSAGE, MAX_MESSAGE, 'message'),
  };
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

export function offlinePageHtml(text: OfflinePageText): string {
  const paragraphs = text.message.split(/\n{2,}/).map(part => `<p>${escapeHtml(part).replace(/\n/g, '<br>')}</p>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(text.title)}</title>`
    + '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f7f9;color:#1d2430}'
    + 'main{max-width:34rem;padding:2rem;text-align:center}h1{font-size:1.6rem;margin:0 0 .75rem}p{margin:.5rem 0;color:#4a5363}small{display:block;margin-top:1.5rem;color:#8a93a3}'
    + '@media (prefers-color-scheme:dark){body{background:#14171c;color:#e8ebf0}p{color:#b4bccb}small{color:#7d8696}}</style></head>'
    + `<body><main><h1>${escapeHtml(text.title)}</h1>${paragraphs}<small>This page reloads by itself when the site is back.</small></main>`
    + '<script>setTimeout(function(){location.reload()},30000)</script></body></html>';
}

/**
 * Passes every request through to the tunnel, and answers with the offline page only when Cloudflare reports the
 * tunnel or the app as unreachable. So it also covers a computer that is asleep or switched off, when nothing
 * local can react. Browsers get HTML; API clients get a short text body. Always 503 with Retry-After.
 */
export function offlineWorkerSource(text: OfflinePageText): string {
  // JSON.stringify makes a valid JS string literal; also escape "<" so the source never contains a literal "</script".
  const page = JSON.stringify(offlinePageHtml(text)).replace(/</g, '\\u003c');
  return `// Created by cftunnel. Shows an offline page when the tunnel behind this hostname is down.
const PAGE = ${page};
const DOWN = new Set(${JSON.stringify(OFFLINE_STATUSES)});

export default {
  async fetch(request) {
    let response;
    try { response = await fetch(request); } catch { return offline(request); }
    return DOWN.has(response.status) ? offline(request) : response;
  },
};

function offline(request) {
  const html = (request.headers.get('accept') || '').includes('text/html');
  return new Response(html ? PAGE : 'Service temporarily offline. Try again shortly.\\n', {
    status: 503,
    headers: { 'content-type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'retry-after': '60', 'cache-control': 'no-store', 'x-cftunnel-offline': '1' },
  });
}
`;
}

export function routePattern(hostname: string): string { return `${hostname.toLowerCase()}/*`; }

export interface TrafficSummary {
  hostname: string; since: string; until: string; hours: number;
  requests: number; visits: number; bytes: number;
  /** Requests by status class: 2xx, 3xx, 4xx, 5xx (and "other" for status 0 or 1xx). */
  classes: Record<'2xx' | '3xx' | '4xx' | '5xx' | 'other', number>;
  /** Share of requests that ended in 5xx or 4xx, 0..1. */
  serverErrorRate: number; clientErrorRate: number;
  topErrors: Array<{ status: number; count: number }>;
  /** One entry per hour of the window, oldest first, zero-filled. */
  hourly: Array<{ hour: string; count: number }>;
  /** Missing when Cloudflare could not give the breakdowns; the totals above still stand. */
  details?: TrafficDetailsSummary;
}

export interface TrafficDetailsSummary {
  /** The paths that failed most, with their status. */
  errorPaths: Array<{ path: string; status: number; count: number; share: number }>;
  countries: Array<{ country: string; count: number; share: number }>;
  /** Share of cacheable requests served from Cloudflare's cache, 0..1; undefined when nothing was cacheable. */
  cacheHitRate?: number;
  cache: Array<{ status: string; count: number }>;
  bots: { total: number; categories: Array<{ category: string; count: number }> };
  origin?: { p50: number; p95: number };
  /** Plain-language findings worth acting on, most important first. */
  findings: string[];
}

const CACHE_HITS = new Set(['hit', 'stale', 'updating', 'revalidated']);
const CACHE_LOOKUPS = new Set([...CACHE_HITS, 'miss', 'expired']);

/**
 * Turns the raw breakdowns into shares and a few findings. A finding names something specific to do,
 * such as a path that keeps failing, so the numbers lead somewhere.
 */
export function summarizeTrafficDetails(details: TrafficDetails, requests: number, errors: number, byStatus: TrafficGroup[] = []): TrafficDetailsSummary {
  const statusCount = (...statuses: number[]) => byStatus.filter(group => statuses.includes(group.status ?? 0)).reduce((sum, group) => sum + group.count, 0);
  const share = (count: number, of: number) => of ? count / of : 0;
  const errorPaths = details.errorPaths.map(item => ({ ...item, share: share(item.count, errors) }));
  const countries = details.countries.map(item => ({ ...item, share: share(item.count, requests) }));
  const lookups = details.cache.filter(item => CACHE_LOOKUPS.has(item.status)).reduce((sum, item) => sum + item.count, 0);
  const hits = details.cache.filter(item => CACHE_HITS.has(item.status)).reduce((sum, item) => sum + item.count, 0);
  const bots = { total: details.bots.reduce((sum, item) => sum + item.count, 0), categories: details.bots };
  const findings: string[] = [];
  const percent = (rate: number) => `${Math.round(rate * 100)}%`;
  // One path behind a large part of the errors is almost always one thing to fix.
  const byPath = new Map<string, number>();
  for (const item of details.errorPaths) byPath.set(item.path, (byPath.get(item.path) ?? 0) + item.count);
  const [worstPath, worstCount] = [...byPath.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  if (errors >= 20 && worstCount / errors >= 0.3) {
    const statuses = details.errorPaths.filter(item => item.path === worstPath).map(item => item.status);
    const notFound = statuses.includes(404);
    findings.push(`${worstPath} caused ${percent(worstCount / errors)} of the errors (${statuses.join(', ')})${notFound ? ': something keeps asking for a file the app does not have, such as an old service worker, favicon or script' : ''}.`);
  }
  const down = statusCount(502, 530);
  if (down >= 20) findings.push(`${down.toLocaleString('en-US')} requests got 502 or 530 because the tunnel or app was down. The offline page can answer them instead.`);
  const timedOut = statusCount(504);
  if (timedOut >= 20) findings.push(`${timedOut.toLocaleString('en-US')} requests timed out (504): the app took too long to answer, or the tunnel could not reach it.`);
  if (bots.total && requests && bots.total / requests >= 0.2) findings.push(`${percent(bots.total / requests)} of the requests come from verified bots such as search engines.`);
  if (details.origin && details.origin.p95 >= 2000) findings.push(`The app is slow for some requests: 1 in 20 took ${(details.origin.p95 / 1000).toFixed(1)} s or more.`);
  return { errorPaths, countries, cacheHitRate: lookups ? hits / lookups : undefined, cache: details.cache, bots, origin: details.origin, findings };
}

export function summarizeTraffic(input: { hostname: string; since: Date; until: Date; totals: TrafficTotals; byStatus: TrafficGroup[]; byHour: TrafficGroup[]; details?: TrafficDetails }): TrafficSummary {
  const classes = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
  for (const group of input.byStatus) {
    const status = group.status ?? 0;
    const key = status >= 200 && status < 600 ? `${Math.floor(status / 100)}xx` as keyof typeof classes : 'other';
    classes[key] += group.count;
  }
  // The totals row counts everything even if byStatus was cut at its limit; prefer the larger of the two.
  const requests = Math.max(input.totals.requests, Object.values(classes).reduce((sum, count) => sum + count, 0));
  const counts = new Map(input.byHour.map(group => [new Date(group.hour ?? '').toISOString().slice(0, 13), group.count] as const).filter(([hour]) => hour.length === 13));
  const hourly: TrafficSummary['hourly'] = [];
  const start = new Date(input.since); start.setUTCMinutes(0, 0, 0);
  for (let time = start.getTime(); time < input.until.getTime(); time += 3_600_000) {
    const key = new Date(time).toISOString().slice(0, 13);
    hourly.push({ hour: `${key}:00:00Z`, count: counts.get(key) ?? 0 });
  }
  const hours = Math.round((input.until.getTime() - input.since.getTime()) / 3_600_000);
  return {
    hostname: input.hostname, since: input.since.toISOString(), until: input.until.toISOString(), hours,
    requests, visits: input.totals.visits, bytes: input.totals.bytes, classes,
    serverErrorRate: requests ? classes['5xx'] / requests : 0, clientErrorRate: requests ? classes['4xx'] / requests : 0,
    topErrors: input.byStatus.filter(group => (group.status ?? 0) >= 400).sort((a, b) => b.count - a.count).slice(0, 5).map(group => ({ status: group.status!, count: group.count })),
    hourly,
    details: input.details ? summarizeTrafficDetails(input.details, requests, classes['4xx'] + classes['5xx'], input.byStatus) : undefined,
  };
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']; let value = bytes; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
