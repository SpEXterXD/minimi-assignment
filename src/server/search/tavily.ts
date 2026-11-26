import { createHash } from 'node:crypto';
import { classifyHttpFailure, redactSecrets } from '../../providers/classify.ts';
import type { TimeRange } from './normalize.ts';

/**
 * Tavily Search transport — the one search endpoint (brief §7). Documented
 * request mapping (official docs, accessed 2026-11-14:
 * https://docs.tavily.com/documentation/api-reference/endpoint/search):
 * POST https://api.tavily.com/search, `Authorization: Bearer <key>`,
 * `search_depth: 'basic'` (1 credit), `include_answer: false`,
 * `auto_parameters: false` (explicit — no automatic parameter/depth selection),
 * `max_results` (app bound), `include_domains`, `time_range`
 * ('day'|'week'|'month'|'year'), `include_published_date`, `include_usage`.
 * No Extract endpoint, no separate URL fetcher, no retries, no depth upgrade.
 */

export const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';

/** App-side response bounds (constants, not decorative configuration). */
export const MAX_RESULTS_PER_QUERY = 5;
export const CAPTURED_CONTENT_CHARS = 8000;
export const EXCERPT_CHARS = 700;

export interface SearchQuery {
  query: string;
  includeDomains: string[];
  timeRange: TimeRange | null;
}

export interface SourceCandidate {
  url: string;
  title: string | null;
  capturedContent: string;
  excerpt: string;
  publishedAt: string | null;
  retrievedAtUtc: string;
  truncated: boolean;
  contentHash: string;
}

export type QueryOutcome =
  | { status: 'ok'; query: string; sources: SourceCandidate[]; creditsUsed: number; responseTimeMs: number }
  | { status: 'failed'; query: string; error: { category: string; message: string } };

export interface SearchExecutor {
  /**
   * Execute a batch of normalized queries with bounded concurrency under a
   * shared signal. Per-query failures are returned alongside successes —
   * never retried or hidden.
   */
  execute(queries: readonly SearchQuery[], signal: AbortSignal, concurrency: number): Promise<QueryOutcome[]>;
}

interface TavilyResponse {
  results?: Array<{ title?: unknown; url?: unknown; content?: unknown; published_date?: unknown }>;
  response_time?: unknown;
  usage?: { credits?: unknown } | null;
}

function truncate(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export class TavilySearchExecutor implements SearchExecutor {
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(apiKey: string, deps?: { fetchImpl?: typeof fetch }) {
    this.apiKey = apiKey;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
  }

  async execute(
    queries: readonly SearchQuery[],
    signal: AbortSignal,
    concurrency: number,
  ): Promise<QueryOutcome[]> {
    const outcomes: QueryOutcome[] = new Array(queries.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < queries.length && !signal.aborted) {
        const index = nextIndex++;
        const query = queries[index];
        if (query === undefined) continue;
        outcomes[index] = await this.executeOne(query, signal);
      }
    };
    const workers = Array.from({ length: Math.min(Math.max(concurrency, 1), queries.length) }, () => worker());
    await Promise.all(workers);
    // Signal-cancelled slots get an honest failed outcome instead of undefined.
    return queries.map((query, index) => {
      const outcome = outcomes[index];
      if (outcome !== undefined) return outcome;
      return {
        status: 'failed' as const,
        query: query.query,
        error: { category: signal.aborted ? 'aborted' : 'internal', message: signal.aborted ? 'Search cancelled before dispatch' : 'Search produced no outcome' },
      };
    });
  }

  private async executeOne(query: SearchQuery, signal: AbortSignal): Promise<QueryOutcome> {
    const secrets = [this.apiKey];
    const body: Record<string, unknown> = {
      query: query.query,
      search_depth: 'basic',
      include_answer: false,
      auto_parameters: false,
      max_results: MAX_RESULTS_PER_QUERY,
      include_published_date: true,
      include_usage: true,
      ...(query.includeDomains.length > 0 ? { include_domains: query.includeDomains } : {}),
      ...(query.timeRange !== null ? { time_range: query.timeRange } : {}),
    };
    let response: Response;
    try {
      response = await this.fetchImpl(TAVILY_SEARCH_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      const aborted = signal.aborted || (error instanceof Error && error.name === 'AbortError');
      const message = error instanceof Error ? redactSecrets(error.message, secrets) : String(error);
      return {
        status: 'failed',
        query: query.query,
        error: { category: aborted ? 'aborted' : 'transient', message },
      };
    }

    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        // classify from status alone
      }
      const classified = classifyHttpFailure(response.status, response.headers, bodyText, secrets);
      const category =
        response.status === 432 || response.status === 433
          ? 'allowance-exhausted'
          : response.status === 434
            ? 'capacity'
            : classified.category;
      return { status: 'failed', query: query.query, error: { category, message: classified.message } };
    }

    let payload: TavilyResponse;
    try {
      payload = (await response.json()) as TavilyResponse;
    } catch (error) {
      const message = error instanceof Error ? redactSecrets(error.message, secrets) : String(error);
      return { status: 'failed', query: query.query, error: { category: 'protocol', message } };
    }

    const retrievedAtUtc = new Date().toISOString();
    const sources: SourceCandidate[] = [];
    for (const raw of Array.isArray(payload.results) ? payload.results : []) {
      const url = safeHttpUrl(raw.url);
      const content = typeof raw.content === 'string' ? raw.content : '';
      if (url === null || content.length === 0) continue;
      const captured = truncate(content, CAPTURED_CONTENT_CHARS);
      const excerpt = truncate(content, EXCERPT_CHARS);
      sources.push({
        url,
        title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : null,
        capturedContent: captured.text,
        excerpt: excerpt.text,
        publishedAt: typeof raw.published_date === 'string' && raw.published_date.length > 0 ? raw.published_date : null,
        retrievedAtUtc,
        truncated: captured.truncated || excerpt.truncated,
        contentHash: createHash('sha256').update(content).digest('hex'),
      });
    }
    const creditsRaw = payload.usage?.credits;
    // Documented usage.credits when supplied; conservative default of one
    // basic-depth credit otherwise. Never presented as the provider's
    // authoritative balance.
    const creditsUsed = typeof creditsRaw === 'number' && Number.isFinite(creditsRaw) && creditsRaw >= 0 ? creditsRaw : 1;
    const responseTimeRaw = payload.response_time;
    const responseTimeMs =
      typeof responseTimeRaw === 'number' && Number.isFinite(responseTimeRaw) ? Math.round(responseTimeRaw * 1000) : 0;
    return { status: 'ok', query: query.query, sources, creditsUsed, responseTimeMs };
  }
}
