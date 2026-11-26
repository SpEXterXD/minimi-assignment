import { describe, expect, it } from 'vitest';
import { TavilySearchExecutor } from '../../src/server/search/tavily.ts';

const KEY = 'tvly-test-key-1234567890';

interface RecordedCall {
  input: unknown;
  init: RequestInit | undefined;
}

function mockFetch(handler: (input: unknown, init: RequestInit | undefined) => Promise<Response> | Response): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const impl = ((input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return handler(input, init);
  }) as unknown as typeof fetch;
  return { fetchImpl: impl, calls };
}

function tavilyResponse(results: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ query: 'q', results, response_time: 0.35, images: [], ...extra });
}

const QUERY = { query: 'postgres hosting pricing', includeDomains: [] as string[], timeRange: null };

describe('Tavily Search transport (offline, documented mapping, accessed 2026-11-14)', () => {
  it('sends only documented, verified parameters with basic depth and answer disabled', async () => {
    const { fetchImpl, calls } = mockFetch(() => new Response(tavilyResponse([]), { status: 200 }));
    const executor = new TavilySearchExecutor(KEY, { fetchImpl });
    await executor.execute([{ ...QUERY, timeRange: 'week', includeDomains: ['example.com'] }], new AbortController().signal, 3);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('https://api.tavily.com/search');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.query).toBe('postgres hosting pricing');
    expect(body.search_depth).toBe('basic');
    expect(body.include_answer).toBe(false);
    expect(body.auto_parameters).toBe(false);
    expect(body.include_published_date).toBe(true);
    expect(body.include_usage).toBe(true);
    expect(body.max_results).toBe(5);
    expect(body.time_range).toBe('week');
    expect(body.include_domains).toEqual(['example.com']);
  });

  it('maps results to bounded source candidates with hashes and dates', async () => {
    const longContent = 'x'.repeat(9000);
    const { fetchImpl } = mockFetch(() =>
      new Response(tavilyResponse([
        { title: 'Pricing', url: 'https://example.com/pricing', content: 'Costs $15/mo', published_date: '2026-11-01' },
        { title: 'Long', url: 'http://example.com/long', content: longContent },
        { title: 'Skip me', url: 'ftp://example.com/bad', content: 'bad scheme' },
        { title: 'Skip me too', url: 'https://example.com/empty', content: '' },
      ], { usage: { credits: 2 } }), { status: 200 }),
    );
    const executor = new TavilySearchExecutor(KEY, { fetchImpl });
    const outcomes = await executor.execute([QUERY], new AbortController().signal, 3);
    const outcome = outcomes[0];
    if (outcome?.status !== 'ok') throw new Error('expected ok outcome');
    expect(outcome.sources).toHaveLength(2);
    expect(outcome.creditsUsed).toBe(2);
    expect(outcome.responseTimeMs).toBe(350);
    const first = outcome.sources[0];
    expect(first).toMatchObject({ url: 'https://example.com/pricing', title: 'Pricing', publishedAt: '2026-11-01', truncated: false });
    const second = outcome.sources[1];
    expect(second?.capturedContent).toHaveLength(8000);
    expect(second?.truncated).toBe(true);
    expect(second?.excerpt).toHaveLength(700);
    expect(second?.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('defaults the credit estimate conservatively when usage is absent (never the provider balance)', async () => {
    const { fetchImpl } = mockFetch(() => new Response(tavilyResponse([{ url: 'https://example.com/a', content: 'a' }]), { status: 200 }));
    const executor = new TavilySearchExecutor(KEY, { fetchImpl });
    const outcomes = await executor.execute([QUERY], new AbortController().signal, 3);
    if (outcomes[0]?.status !== 'ok') throw new Error('expected ok');
    expect(outcomes[0].creditsUsed).toBe(1);
  });

  it('classifies failures per query without retries: auth, rate limit, plan limit, protocol, abort', async () => {
    const cases: Array<{ status: number; body?: string; headers?: Record<string, string>; category: string }> = [
      { status: 401, body: '{"detail":"invalid key"}', category: 'auth' },
      { status: 429, body: '{}', headers: { 'retry-after': '2' }, category: 'rate-limit' },
      { status: 432, body: '{"detail":"plan limit"}', category: 'allowance-exhausted' },
      { status: 434, body: '{"detail":"flex capacity"}', category: 'capacity' },
      { status: 500, body: 'oops', category: 'transient' },
    ];
    for (const testCase of cases) {
      const { fetchImpl } = mockFetch(() => new Response(testCase.body ?? '{}', { status: testCase.status, headers: testCase.headers }));
      const executor = new TavilySearchExecutor(KEY, { fetchImpl });
      const outcomes = await executor.execute([QUERY], new AbortController().signal, 1);
      if (outcomes[0]?.status !== 'failed') throw new Error(`expected failed for ${testCase.status}`);
      expect(outcomes[0].error.category, `status ${testCase.status}`).toBe(testCase.category);
      expect(outcomes[0].error.message).not.toContain(KEY);
    }
    const badJson = mockFetch(() => new Response('{not json', { status: 200 }));
    const badExecutor = new TavilySearchExecutor(KEY, { fetchImpl: badJson.fetchImpl });
    const badOutcomes = await badExecutor.execute([QUERY], new AbortController().signal, 1);
    if (badOutcomes[0]?.status !== 'failed') throw new Error('expected failed');
    expect(badOutcomes[0].error.category).toBe('protocol');

    const controller = new AbortController();
    controller.abort();
    const abortExecutor = new TavilySearchExecutor(KEY, {
      fetchImpl: (_input, init) => {
        if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
    });
    const abortOutcomes = await abortExecutor.execute([QUERY], controller.signal, 1);
    if (abortOutcomes[0]?.status !== 'failed') throw new Error('expected failed');
    expect(abortOutcomes[0].error.category).toBe('aborted');
  });

  it('respects bounded concurrency and never exceeds it', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { fetchImpl } = mockFetch(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return new Response(tavilyResponse([]), { status: 200 });
    });
    const executor = new TavilySearchExecutor(KEY, { fetchImpl });
    const queries = Array.from({ length: 7 }, (_, index) => ({ ...QUERY, query: `q${index}` }));
    await executor.execute(queries, new AbortController().signal, 3);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBe(3);
  });
});
