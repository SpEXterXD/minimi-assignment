import { WEB_SEARCH_ARGS_SCHEMA } from '../../shared/web-search-tool.ts';
import type { ToolCall } from '../../providers/types.ts';

export type TimeRange = 'day' | 'week' | 'month' | 'year';

export interface NormalizedQuery {
  /** Trimmed, whitespace-collapsed query text. */
  query: string;
  includeDomains: string[];
  timeRange: TimeRange | null;
  /** Original authorized call IDs that requested this query (first-seen order). */
  callIds: string[];
}

export interface NormalizedQueryPlan {
  /** Deduplicated queries; equivalence includes the filter parameters. */
  queries: NormalizedQuery[];
  /** How many query entries the model requested in total, before dedup. */
  totalRequested: number;
  /** Queries rejected during normalization (empty text or invalid domain forms). */
  invalid: Array<{ callId: string; reason: string }>;
}

// Hostname form only: no schemes, paths, ports, spaces or wildcards.
const DOMAIN_PATTERN = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

function normalizeDomain(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 253) return null;
  if (trimmed.includes('/') || trimmed.includes(':') || trimmed.includes('?')) return null;
  return DOMAIN_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Validate and normalize the queries of authorized web_search calls:
 * trim whitespace, collapse spaces, reject empty queries, validate domain
 * forms, and deduplicate equivalent queries (equivalence includes the filter
 * parameters). Normalization never changes research intent — it only cleans
 * the text the model produced. Results are associated back to every original
 * call ID without charging duplicate requests.
 */
export function normalizeQueryPlan(calls: readonly ToolCall[]): NormalizedQueryPlan {
  const byKey = new Map<string, NormalizedQuery>();
  let totalRequested = 0;
  const invalid: NormalizedQueryPlan['invalid'] = [];

  for (const call of calls) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(call.argumentsJson);
    } catch {
      invalid.push({ callId: call.id, reason: 'arguments are not valid JSON' });
      continue;
    }
    const result = WEB_SEARCH_ARGS_SCHEMA.safeParse(parsed);
    if (!result.success) {
      invalid.push({ callId: call.id, reason: 'arguments failed the strict tool schema' });
      continue;
    }
    for (const requested of result.data.queries) {
      totalRequested += 1;
      const query = requested.query.trim().replace(/\s+/g, ' ');
      if (query.length === 0) {
        invalid.push({ callId: call.id, reason: 'query is empty after trimming' });
        continue;
      }
      const domains: string[] = [];
      let domainValid = true;
      for (const rawDomain of requested.includeDomains ?? []) {
        const domain = normalizeDomain(rawDomain);
        if (domain === null) {
          domainValid = false;
          break;
        }
        domains.push(domain);
      }
      if (!domainValid) {
        invalid.push({ callId: call.id, reason: `invalid includeDomains form: ${rawDomainForLog(requested.includeDomains ?? [])}` });
        continue;
      }
      const key = `${query.toLowerCase()}::${domains.join(',')}::${requested.timeRange ?? ''}`;
      const existing = byKey.get(key);
      if (existing !== undefined) {
        if (!existing.callIds.includes(call.id)) existing.callIds.push(call.id);
        continue;
      }
      byKey.set(key, {
        query,
        includeDomains: domains,
        timeRange: requested.timeRange ?? null,
        callIds: [call.id],
      });
    }
  }

  return { queries: [...byKey.values()], totalRequested, invalid };
}

function rawDomainForLog(domains: string[]): string {
  return domains.map((domain) => domain.trim().slice(0, 30)).join(', ').slice(0, 80);
}
