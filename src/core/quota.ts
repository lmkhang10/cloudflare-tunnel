/**
 * Cloudflare limits that cftunnel's edge features use up. Only Free plan numbers are listed: they come from
 * Cloudflare's docs and were checked against a live Free zone. Other plans show what is used, without a limit.
 */
export const FREE_ZONE_LIMITS = { customRules: 5, rateLimitRules: 1, cacheRules: 10 } as const;
export const WORKERS_FREE_DAILY_REQUESTS = 100_000;
/** Share of a limit at which the dashboard starts warning. */
export const QUOTA_WARNING_SHARE = 0.8;

export interface RuleUsage { used: number; ours: number; limit?: number; }

/** Rules cftunnel made are named "cftunnel: …"; everything else belongs to the person or another tool. */
export function ruleUsage(rules: Array<{ description: string }> | undefined, limit: number | undefined): RuleUsage {
  const list = rules ?? [];
  return { used: list.length, ours: list.filter(rule => rule.description.startsWith('cftunnel:')).length, limit };
}

export function zoneLimits(plan: string | undefined): Partial<typeof FREE_ZONE_LIMITS> {
  return plan === 'free' ? FREE_ZONE_LIMITS : {};
}

/** Plain-language warnings for a zone: full rule lists block new cftunnel rules, nearly full ones are worth knowing. */
export function ruleWarnings(zone: string, usage: { customRules: RuleUsage; rateLimitRules: RuleUsage; cacheRules: RuleUsage }): string[] {
  const names = { customRules: ['WAF custom rules', 'WAF presets (block scanners, countries)'], rateLimitRules: ['rate limiting rules', 'the login limit'], cacheRules: ['Cache Rules', 'No cache'] } as const;
  const warnings: string[] = [];
  for (const key of ['customRules', 'rateLimitRules', 'cacheRules'] as const) {
    const { used, ours, limit } = usage[key];
    if (limit === undefined) continue;
    const [kind, feature] = names[key];
    // A rule cftunnel already has is reused, so a full list only blocks features that are not on yet.
    if (used >= limit && !ours) warnings.push(`${zone} uses all ${limit} ${kind}, so ${feature} cannot be turned on there until one is deleted in Cloudflare.`);
    else if (used >= limit) warnings.push(`${zone} uses all ${limit} ${kind}; cftunnel's own rule is one of them and keeps working.`);
    else if (limit > 1 && used / limit >= QUOTA_WARNING_SHARE) warnings.push(`${zone} uses ${used} of ${limit} ${kind}.`);
  }
  return warnings;
}

export function workersWarning(requests: number): string | undefined {
  if (requests >= WORKERS_FREE_DAILY_REQUESTS) return `Workers have used today's ${WORKERS_FREE_DAILY_REQUESTS.toLocaleString('en-US')} free requests: hostnames with the offline page show error 1027 until midnight UTC, unless their route fails open.`;
  if (requests / WORKERS_FREE_DAILY_REQUESTS >= QUOTA_WARNING_SHARE) return `Workers have used ${Math.round(requests / WORKERS_FREE_DAILY_REQUESTS * 100)}% of today's free requests (${requests.toLocaleString('en-US')} of ${WORKERS_FREE_DAILY_REQUESTS.toLocaleString('en-US')}).`;
  return undefined;
}
