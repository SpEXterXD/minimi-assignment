import { createHash } from 'node:crypto';
import type { ModelProvider, ProviderErrorCategory, ProviderEvent, TurnRequest } from '../src/providers/types.ts';
import { fixedClock, type Clock } from '../src/server/clock.ts';
import { loadConfig } from '../src/server/config.ts';
import type { AppDatabase } from '../src/server/db/database.ts';
import type { QueryOutcome, SearchExecutor, SearchQuery } from '../src/server/search/tavily.ts';
import { TurnRunner } from '../src/server/turn/runner.ts';
import type { TurnEvent } from '../src/shared/chat-events.ts';

/**
 * Scripted model provider for offline runner/route tests. Records every
 * request (messages, tool, toolChoice) for assertions and supports per-request
 * hooks (e.g. asserting that sources are persisted before synthesis) and
 * gates that can hold a stream open for cancellation tests.
 */
export class FixtureModelProvider implements ModelProvider {
  readonly provider = 'gemini' as const;
  readonly model = 'gemini-3.8-flash';
  readonly requests: TurnRequest[] = [];
  private readonly scripted: Array<ProviderEvent[]>;
  private readonly hooks: Array<(request: TurnRequest, index: number) => void> = [];
  private readonly gates: Array<(index: number) => Promise<void>> = [];

  constructor(
    scripted: Array<ProviderEvent[]>,
    options: {
      hooks?: Array<(request: TurnRequest, index: number) => void>;
      gates?: Array<(index: number) => Promise<void>>;
    } = {},
  ) {
    this.scripted = [...scripted];
    if (options.hooks !== undefined) this.hooks.push(...options.hooks);
    if (options.gates !== undefined) this.gates.push(...options.gates);
  }

  async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const index = this.requests.length;
    this.requests.push(request);
    for (const hook of this.hooks) hook(request, index);
    const gate = this.gates[index];
    if (gate !== undefined) await gate(index);
    const events = this.scripted.shift();
    if (events === undefined) throw new Error('FixtureModelProvider exhausted');
    yield* events;
  }
}

export function textAnswer(text: string): ProviderEvent[] {
  return [
    { type: 'text_delta', text },
    { type: 'done', finishReason: 'stop' },
  ];
}

export function toolCallTurn(
  calls: Array<{ id: string; name?: string; args: unknown; providerState?: { thoughtSignature: string } }>,
  options: { finish?: 'tool_calls' | 'stop' | 'length' | 'other' | 'unresolved'; text?: string; messageSignature?: string } = {},
): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  if (options.text !== undefined) events.push({ type: 'text_delta', text: options.text });
  for (const call of calls) {
    events.push({
      type: 'tool_call_complete',
      index: 0,
      id: call.id,
      name: call.name ?? 'web_search',
      argumentsJson: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
      ...(call.providerState !== undefined ? { providerState: call.providerState } : {}),
    });
  }
  events.push({
    type: 'done',
    finishReason: options.finish ?? 'tool_calls',
    ...(options.messageSignature !== undefined ? { providerState: { thoughtSignature: options.messageSignature } } : {}),
  });
  return events;
}

export function modelError(message: string, category: ProviderErrorCategory = 'unknown'): ProviderEvent[] {
  return [{ type: 'error', error: { category, message, status: null, retryAfterMs: null } }];
}

export class FixtureSearchExecutor implements SearchExecutor {
  readonly dispatches: SearchQuery[][] = [];
  maxInFlight = 0;
  private readonly resolveOutcome: (query: SearchQuery, index: number) => QueryOutcome | Promise<QueryOutcome>;
  private readonly delayMs: number;

  constructor(
    resolveOutcome: (query: SearchQuery, index: number) => QueryOutcome | Promise<QueryOutcome>,
    delayMs = 0,
  ) {
    this.resolveOutcome = resolveOutcome;
    this.delayMs = delayMs;
  }

  async execute(
    queries: readonly SearchQuery[],
    signal: AbortSignal,
    concurrency: number,
  ): Promise<QueryOutcome[]> {
    this.dispatches.push([...queries]);
    const outcomes: QueryOutcome[] = new Array(queries.length);
    let next = 0;
    let inFlight = 0;
    const worker = async (): Promise<void> => {
      while (next < queries.length) {
        const index = next++;
        const query = queries[index];
        if (query === undefined) continue;
        inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, inFlight);
        try {
          if (this.delayMs > 0) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, this.delayMs);
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
          }
          outcomes[index] = await this.resolveOutcome(query, index);
        } finally {
          inFlight -= 1;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(concurrency, 1), queries.length) }, () => worker()));
    return queries.map((query, index) => {
      const outcome = outcomes[index];
      if (outcome !== undefined) return outcome;
      return {
        status: 'failed' as const,
        query: query.query,
        error: { category: signal.aborted ? 'aborted' : 'internal', message: signal.aborted ? 'Search cancelled' : 'No outcome' },
      };
    });
  }
}

export function okOutcome(
  query: string,
  results: Array<{ url: string; content: string; title?: string; publishedAt?: string }>,
  credits = 1,
): QueryOutcome {
  const retrievedAtUtc = '2026-11-14T12:00:00.000Z';
  return {
    status: 'ok',
    query,
    creditsUsed: credits,
    responseTimeMs: 42,
    sources: results.map((result) => ({
      url: result.url,
      title: result.title ?? null,
      capturedContent: result.content.slice(0, 8000),
      excerpt: result.content.slice(0, 700),
      publishedAt: result.publishedAt ?? null,
      retrievedAtUtc,
      truncated: false,
      contentHash: createHash('sha256').update(result.content).digest('hex'),
    })),
  };
}

export function failedOutcome(query: string, category = 'transient', message = 'search failed'): QueryOutcome {
  return { status: 'failed', query, error: { category, message } };
}

export interface RunnerOptions {
  provider: ModelProvider;
  search?: SearchExecutor;
  keys?: { gemini: boolean; tavily: boolean };
  maxContextChars?: number;
  turnDeadlineMs?: number;
  maxSearchQueries?: number;
  maxModelAttempts?: number;
  /** Cap for the single permitted transient-retry wait (Slice 6). */
  maxProviderRetryWaitMs?: number;
  /** Injected abortable sleep — tests never sleep for real quota windows. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Optional fallback route (Slice 6 Phase 3); supply an allowlisted model. */
  fallback?: { provider: () => ModelProvider; model: string; inputBudgetChars?: number } | null;
  /** Injected clock (evaluation cases freeze their declared turn time). */
  clock?: Clock;
}

export function makeRunner(db: AppDatabase, options: RunnerOptions): TurnRunner {
  const config = loadConfig({
    GEMINI_API_KEY: 'test-key-gemini-1234567890',
    TAVILY_API_KEY: 'test-key-tavily-1234567890',
  });
  const fallbackSearch = new FixtureSearchExecutor(() => failedOutcome('unscripted', 'internal', 'no search fixture'));
  return new TurnRunner({
    provider: () => options.provider,
    search: () => options.search ?? fallbackSearch,
    db,
    clock: options.clock ?? fixedClock(new Date('2026-11-14T12:00:00.000Z')),
    keys: options.keys ?? { gemini: true, tavily: true },
    model: config.geminiModel,
    maxModelAttempts: options.maxModelAttempts ?? config.maxModelAttempts,
    maxSearchQueries: options.maxSearchQueries ?? config.maxSearchQueries,
    searchConcurrency: config.searchConcurrency,
    turnDeadlineMs: options.turnDeadlineMs ?? config.turnDeadlineMs,
    maxProviderRetryWaitMs: options.maxProviderRetryWaitMs ?? config.maxProviderRetryWaitMs,
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.fallback !== undefined ? { fallback: options.fallback } : {}),
    maxContextChars: options.maxContextChars ?? 24000,
  });
}

export async function runTurn(
  runner: TurnRunner,
  params: { conversationId?: string | null; message: string; timezone?: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  await runner.run(
    { conversationId: params.conversationId ?? null, message: params.message, timezone: params.timezone ?? 'Asia/Kolkata' },
    (event) => events.push(event),
    signal,
  );
  return events;
}

export function countRows(db: AppDatabase, table: string): number {
  const row = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row?.n ?? 0;
}

export const SEARCH_BODY = JSON.stringify({ queries: [{ query: 'postgres hosting pricing' }] });
