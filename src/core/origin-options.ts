import type { ValidationIssue } from './types.js';
import type { OriginCheckResult } from './origin-check.js';

/**
 * Per-project options for how cloudflared talks to the local app (ingress `originRequest`).
 * Quick Tunnels pass the same options as `--url` flags.
 */
export interface OriginOptions {
  /** Host header sent to the local app, for dev servers that reject unknown hosts (Vite, Valet, Herd). */
  httpHostHeader?: string;
  /** Hostname expected on the local HTTPS certificate, for `https://myapp.test` style origins. */
  originServerName?: string;
  /** Accept any certificate from the local app. The link to Cloudflare stays encrypted. */
  noTLSVerify?: boolean;
  /** Allow origins other than loopback, such as `myapp.test`, `host.docker.internal` or a LAN address. */
  allowPrivateNetwork?: boolean;
}

const HOST = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*(:\d{1,5})?$/i;
const EMAIL = /^(\*|[a-z0-9.!#$%&'*+/=?^_`{|}~-]+)@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function issue(code: string, field: string, reason: string, fix: string): ValidationIssue { return { code, field, reason, fix }; }

/** Validates raw input into stored options. Empty values are dropped so the stored JSON stays minimal. */
export function normalizeOriginOptions(raw: unknown): { options: OriginOptions; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []; const options: OriginOptions = {};
  if (raw === undefined || raw === null || raw === '') return { options, issues };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { options, issues: [issue('INPUT_INVALID_ORIGIN_OPTIONS', 'origin', 'Origin options must be an object.', 'Pass options such as {"httpHostHeader":"myapp.test"}.')] };
  const input = raw as Record<string, unknown>;
  for (const key of ['httpHostHeader', 'originServerName'] as const) {
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!HOST.test(text)) { issues.push(issue('INPUT_INVALID_ORIGIN_HOST', key, `${key} must be a hostname such as myapp.test.`, 'Use a hostname without a scheme or path.')); continue; }
    options[key] = text;
  }
  for (const key of ['noTLSVerify', 'allowPrivateNetwork'] as const) {
    const value = input[key];
    if (value === undefined || value === null || value === '' || value === false || value === 'false') continue;
    if (value === true || value === 'true' || value === 'on') options[key] = true;
    else issues.push(issue('INPUT_INVALID_ORIGIN_FLAG', key, `${key} must be true or false.`, 'Use true or false.'));
  }
  return { options, issues };
}

/** Accepts a list or a comma/space separated string. `*@company.com` allows a whole domain. */
export function normalizeAllowedEmails(raw: unknown): { emails: string[]; issues: ValidationIssue[] } {
  if (raw === undefined || raw === null || raw === '') return { emails: [], issues: [] };
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,;]+/) : null;
  if (!values) return { emails: [], issues: [issue('INPUT_INVALID_ALLOWED_EMAILS', 'allowedEmails', 'Allowed emails must be a list.', 'Enter email addresses separated by commas.')] };
  const emails = [...new Set(values.map(value => String(value).trim().toLowerCase()).filter(Boolean))];
  const bad = emails.filter(email => !EMAIL.test(email));
  if (bad.length) return { emails: [], issues: [issue('INPUT_INVALID_ALLOWED_EMAILS', 'allowedEmails', `Not a valid email: ${bad[0]}.`, 'Use addresses such as alice@example.com, or *@example.com for a whole domain.')] };
  if (emails.length > 20) return { emails: [], issues: [issue('INPUT_INVALID_ALLOWED_EMAILS', 'allowedEmails', 'At most 20 email entries are allowed.', 'Use *@example.com to allow a whole domain.')] };
  return { emails, issues: [] };
}

export function hasOriginOptions(options?: OriginOptions): boolean { return Boolean(options && Object.keys(options).length); }

/** The ingress `originRequest` block for config.yml, indented under a rule. Empty when nothing is set. */
export function originRequestYaml(options: OriginOptions | undefined, indent = '    '): string {
  const lines: string[] = [];
  if (options?.httpHostHeader) lines.push(`httpHostHeader: ${JSON.stringify(options.httpHostHeader)}`);
  if (options?.originServerName) lines.push(`originServerName: ${JSON.stringify(options.originServerName)}`);
  if (options?.noTLSVerify) lines.push('noTLSVerify: true');
  return lines.length ? `${indent}originRequest:\n${lines.map(line => `${indent}  ${line}`).join('\n')}\n` : '';
}

/** The same options as Quick Tunnel flags, which only apply with `--url`. */
export function quickOriginFlags(options: OriginOptions | undefined): string[] {
  return [
    ...(options?.httpHostHeader ? ['--http-host-header', options.httpHostHeader] : []),
    ...(options?.originServerName ? ['--origin-server-name', options.originServerName] : []),
    ...(options?.noTLSVerify ? ['--no-tls-verify'] : []),
  ];
}

/** cloudflared skips verification when asked, so a self-signed local certificate is only a warning then. */
export function applyTlsOptions(result: OriginCheckResult, options: OriginOptions | undefined): OriginCheckResult {
  if (result.reachable || result.error.code !== 'ORIGIN_TLS_INVALID' || !options?.noTLSVerify) return result;
  return { reachable: true, warning: { code: 'ORIGIN_TLS_UNVERIFIED', reason: 'The local HTTPS certificate is not trusted, and certificate checks are off for this project.', fix: 'Prefer originServerName with a trusted local certificate (mkcert, Herd, Valet).' } };
}

/** Compares cloudflared versions such as 2026.9.2. Unknown versions count as too old. */
export function versionAtLeast(version: string | undefined, minimum: string): boolean {
  const parse = (value: string) => value.replace(/^v/, '').split(/[.-]/).map(part => Number.parseInt(part, 10) || 0);
  if (!version || !/^\d/.test(version.replace(/^v/, ''))) return false;
  const a = parse(version), b = parse(minimum);
  for (let index = 0; index < Math.max(a.length, b.length); index++) { const diff = (a[index] ?? 0) - (b[index] ?? 0); if (diff) return diff > 0; }
  return true;
}

/** Minimum cloudflared versions for features the kit uses. */
export const CLOUDFLARED_FEATURES = { allowedMail: '2026.9.2' } as const;
