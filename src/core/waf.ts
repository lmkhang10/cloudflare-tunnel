/**
 * Cloudflare WAF presets for custom domains, built as Rules language expressions.
 *
 * Free zones allow 5 custom rules and 1 rate limiting rule, and Free expressions cannot use regular expressions.
 * So every project in a zone shares one custom rule ("cftunnel: protection") and one rate limiting rule
 * ("cftunnel: login limit"); both are rebuilt from the saved settings whenever one of them changes.
 */

export const PROTECTION_DESCRIPTION = 'cftunnel: protection';
export const LOGIN_LIMIT_DESCRIPTION = 'cftunnel: login limit';
/** Free plan rate limiting: 10-second counting period and 10-second block. */
export const LOGIN_LIMIT_PERIOD = 10;
export const DEFAULT_LOGIN_PATHS = ['/login', '/admin/login'];
export const DEFAULT_LOGIN_REQUESTS = 10;

/**
 * Paths that only automated scanners ask for on a Laravel, Node or static site: WordPress, PHP admin tools and
 * files that must never be public. `/.well-known` stays open (certificates, app links).
 */
export const SCANNER_PREFIXES = ['/wp-', '/wordpress', '/.env', '/.git', '/.svn', '/.aws', '/.ssh', '/.ds_store', '/phpmyadmin', '/pma/', '/myadmin', '/cgi-bin', '/vendor/phpunit', '/server-status'];
export const SCANNER_PATHS = ['/xmlrpc.php', '/wp-login.php', '/config.php', '/info.php', '/phpinfo.php', '/shell.php', '/.htaccess', '/.htpasswd', '/backup.sql', '/database.sql', '/dump.sql'];

export interface WafEntry { hostname: string; blockScanners: boolean; countries?: string[]; }
export interface LoginLimitEntry { hostname: string; paths: string[]; requests: number; }

const quote = (value: string) => JSON.stringify(value);
const PATH = 'lower(http.request.uri.path)';

export function scannerExpression(): string {
  return `(${[...SCANNER_PREFIXES.map(prefix => `starts_with(${PATH}, ${quote(prefix)})`), `${PATH} in {${SCANNER_PATHS.map(quote).join(' ')}}`].join(' or ')})`;
}

export function countryExpression(countries: string[]): string {
  // Verified bots (search engines) keep their access, so blocking a country does not drop the site from search results.
  return `(not ip.src.country in {${countries.map(quote).join(' ')}} and not cf.client.bot)`;
}

/** The shared custom rule for a zone, or undefined when no project in it uses a blocking preset. */
export function protectionExpression(entries: WafEntry[]): string | undefined {
  const parts = [...entries].sort((a, b) => a.hostname.localeCompare(b.hostname)).flatMap(entry => {
    const conditions = [entry.blockScanners && scannerExpression(), entry.countries?.length && countryExpression(entry.countries)].filter(Boolean) as string[];
    return conditions.length ? [`(http.host eq ${quote(entry.hostname.toLowerCase())} and ${conditions.length === 1 ? conditions[0] : `(${conditions.join(' or ')})`})`] : [];
  });
  return parts.length ? parts.join(' or ') : undefined;
}

/**
 * The zone's rate limiting rule. Free rules can only match on the path, not the hostname, so the limit covers
 * these paths on every hostname in the zone; with several projects, the paths are merged and the lowest limit wins.
 */
export function loginLimitRule(entries: LoginLimitEntry[]): { expression: string; requests: number; paths: string[] } | undefined {
  if (!entries.length) return undefined;
  const paths = [...new Set(entries.flatMap(entry => entry.paths))].sort();
  const requests = Math.min(...entries.map(entry => entry.requests));
  return { expression: `(http.request.uri.path in {${paths.map(quote).join(' ')}})`, requests, paths };
}

/** Two-letter ISO country codes, upper case, without duplicates. Cloudflare also uses T1 for Tor. */
export function normalizeCountries(value: unknown): string[] {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/)).map(item => String(item).trim().toUpperCase()).filter(Boolean);
  for (const code of list) if (!/^[A-Z][A-Z0-9]$/.test(code)) throw new Error(`"${code}" is not a two-letter country code such as VN or US.`);
  const unique = [...new Set(list)];
  if (unique.length > 50) throw new Error('List at most 50 countries.');
  return unique;
}

export function normalizeLoginPaths(value: unknown): string[] {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/)).map(item => String(item).trim()).filter(Boolean);
  if (!list.length) throw new Error('Give at least one path to limit, such as /login.');
  for (const path of list) {
    if (!path.startsWith('/') || /[\s"\\*?#]/.test(path) || path.length > 200) throw new Error(`"${path}" is not a plain path such as /login. Paths start with / and match exactly; wildcards are not supported.`);
  }
  const unique = [...new Set(list)];
  if (unique.length > 10) throw new Error('Limit at most 10 paths.');
  return unique;
}

export function normalizeLoginRequests(value: unknown): number {
  const requests = value === undefined || value === '' ? DEFAULT_LOGIN_REQUESTS : Number(value);
  if (!Number.isInteger(requests) || requests < 2 || requests > 1000) throw new Error('The limit must be a whole number of requests from 2 to 1000 per 10 seconds.');
  return requests;
}
