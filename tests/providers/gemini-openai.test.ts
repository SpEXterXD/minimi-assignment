import { describe, expect, it } from 'vitest';
import {
  GeminiOpenAITransport,
  toWireMessages,
  validateAssembledCall,
  type GeminiOpenAIProfile,
} from '../../src/providers/gemini-openai.ts';
import type { CanonicalMessage, ProviderEvent, TurnRequest } from '../../src/providers/types.ts';

const PROFILE: GeminiOpenAIProfile = { apiKey: 'test-api-key-1234567890', model: 'gemini-3.8-flash' };

function expectEvent<T extends ProviderEvent['type']>(
  events: ProviderEvent[],
  type: T,
): Extract<ProviderEvent, { type: T }> {
  const event = events.find((candidate) => candidate.type === type);
  if (event === undefined || event.type !== type) {
    throw new Error(`expected a ${type} event; got: ${events.map((e) => e.type).join(', ')}`);
  }
  return event as Extract<ProviderEvent, { type: T }>;
}

function dataLines(...items: unknown[]): string {
  return items
    .map((item) => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`)
    .join('');
}

function sseResponse(sseText: string, init?: { status?: number; headers?: Record<string, string> }): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseText));
      controller.close();
    },
  });
  return new Response(body, {
    status: init?.status ?? 200,
    headers: { 'content-type': 'text/event-stream', ...init?.headers },
  });
}

interface RecordedCall {
  input: unknown;
  init: RequestInit | undefined;
}

function mockFetch(
  response: Response,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const impl = ((input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return Promise.resolve(response);
  }) as unknown as typeof fetch;
  return { fetchImpl: impl, calls };
}

function baseRequest(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    messages: [{ role: 'user', content: 'Hello' }],
    tool: null,
    outputMode: { kind: 'text' },
    maxOutputTokens: 128,
    signal: new AbortController().signal,
    ...overrides,
  };
}

// Chunk builders keep the fixtures readable instead of nested-bracket one-liners.
function textChunk(content: string): unknown {
  return { choices: [{ index: 0, delta: { content } }] };
}

function toolCallChunk(calls: unknown[]): unknown {
  return { choices: [{ index: 0, delta: { tool_calls: calls } }] };
}

function finishChunk(reason: string): unknown {
  return { choices: [{ index: 0, delta: {}, finish_reason: reason }] };
}

function toolCallFragment(
  index: number,
  rest: { id?: string; function?: { name?: string; arguments?: string } },
): unknown {
  return { index, type: 'function', ...rest };
}

async function collect(provider: GeminiOpenAITransport, request: TurnRequest): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamTurn(request)) events.push(event);
  return events;
}

describe('GeminiOpenAITransport (offline, mocked transport)', () => {
  it('streams text deltas, usage, finish reason, and ends with done', async () => {
    const sse = dataLines(
      { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
      { choices: [{ index: 0, delta: { content: 'Hel' } }] },
      { choices: [{ index: 0, delta: { content: 'lo world' } }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 3,
          total_tokens: 13,
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      },
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());

    const text = events
      .filter((event): event is Extract<ProviderEvent, { type: 'text_delta' }> => event.type === 'text_delta')
      .map((event) => event.text)
      .join('');
    expect(text).toBe('Hello world');

    const usage = expectEvent(events, 'usage');
    expect(usage.usage).toEqual({ inputTokens: 10, outputTokens: 3, totalTokens: 13, reasoningTokens: 1 });

    const done = expectEvent(events, 'done');
    expect(done.finishReason).toBe('stop');
    expect(events[events.length - 1]?.type).toBe('done');
  });

  it('assembles fragmented tool-call arguments by index and preserves call IDs and names', async () => {
    const sse = dataLines(
      toolCallChunk([toolCallFragment(0, { id: 'call_a', function: { name: 'web_search', arguments: '' } })]),
      toolCallChunk([toolCallFragment(0, { function: { arguments: '{"qu' } })]),
      toolCallChunk([
        toolCallFragment(1, { id: 'call_b', function: { name: 'web_search', arguments: '{"queries":[{"query":"beta"}]}' } }),
      ]),
      toolCallChunk([toolCallFragment(0, { function: { arguments: 'eries":[{"query":"alpha"}]}' } })]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl, calls } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());

    const completes = events.filter(
      (event): event is Extract<ProviderEvent, { type: 'tool_call_complete' }> =>
        event.type === 'tool_call_complete',
    );
    expect(completes.map((call) => call.index)).toEqual([0, 1]);
    expect(completes[0]).toMatchObject({ index: 0, id: 'call_a', name: 'web_search', argumentsJson: '{"queries":[{"query":"alpha"}]}' });
    expect(completes[1]).toMatchObject({ index: 1, id: 'call_b', name: 'web_search', argumentsJson: '{"queries":[{"query":"beta"}]}' });

    const done = expectEvent(events, 'done');
    expect(done.finishReason).toBe('tool_calls');

    // Wire request shape: single tool, stream mode, bearer key in header.
    expect(calls).toHaveLength(1);
    const init = calls[0]?.init;
    const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(parsedBody.stream).toBe(true);
    expect(parsedBody.model).toBe('gemini-3.8-flash');
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${PROFILE.apiKey}`);
  });

  it('marks truncated tool-call arguments as non-executable and surfaces finish_reason length', async () => {
    const sse = dataLines(
      toolCallChunk([
        toolCallFragment(0, { id: 'call_t', function: { name: 'web_search', arguments: '{"queries":[{"que' } }),
      ]),
      finishChunk('length'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());

    const complete = expectEvent(events, 'tool_call_complete');
    const validation = validateAssembledCall({ id: complete.id, name: complete.name, argumentsJson: complete.argumentsJson });
    expect(validation.executable).toBe(false);
    expect(validation.reason).toBe('invalid-json');

    const done = expectEvent(events, 'done');
    expect(done.finishReason).toBe('length');
  });

  it('treats calls with missing IDs as non-executable', async () => {
    const sse = dataLines(
      toolCallChunk([toolCallFragment(0, { function: { name: 'web_search', arguments: '{"queries":[]}' } })]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const complete = expectEvent(events, 'tool_call_complete');
    expect(complete.id).toBe('');
    expect(validateAssembledCall({ id: complete.id, name: complete.name, argumentsJson: complete.argumentsJson })).toEqual({
      executable: false,
      reason: 'missing-id',
    });
  });

  it('reports cancellation as an aborted error event and stops without done', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
        c.enqueue(encoder.encode(dataLines({ choices: [{ index: 0, delta: { content: 'partial ' } }] })));
      },
    });
    const fetchImpl = ((input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        streamController?.error(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    }) as unknown as typeof fetch;

    const provider = new GeminiOpenAITransport(PROFILE, { fetchImpl });
    const iterator = provider.streamTurn(baseRequest({ signal: controller.signal }));
    const first = await iterator.next();
    expect(first.value?.type).toBe('text_delta');

    controller.abort();
    const second = await iterator.next();
    expect(second.done).toBe(false);
    if (second.value?.type !== 'error') throw new Error('expected an error event after abort');
    expect(second.value.error.category).toBe('aborted');

    const third = await iterator.next();
    expect(third.done).toBe(true);
  });

  it('classifies HTTP failures: auth, rate limits, capacity, invalid request', async () => {
    const cases: Array<{
      name: string;
      status: number;
      headers?: Record<string, string>;
      body: string;
      category: string;
      retryAfterMs?: number | null;
    }> = [
      { name: 'auth', status: 401, body: '{"error":{"message":"invalid credentials"}}', category: 'auth' },
      { name: 'rate-limit with Retry-After', status: 429, headers: { 'retry-after': '2' }, body: '{}', category: 'rate-limit', retryAfterMs: 2000 },
      { name: 'generic exhaustion without window evidence stays unknown (review finding 4)', status: 429, body: '{"error":{"message":"Resource has been exhausted (quota exceeded)"}}', category: 'rate-limit-unknown' },
      { name: 'unknown rate limit stays unknown', status: 429, body: '{"error":{"message":"slow down"}}', category: 'rate-limit-unknown' },
      { name: 'capacity', status: 503, body: '{}', category: 'capacity' },
      { name: 'transient', status: 500, body: '{}', category: 'transient' },
      { name: 'invalid request', status: 400, body: '{"error":{"message":"bad parameter"}}', category: 'invalid-request' },
    ];
    for (const testCase of cases) {
      const { fetchImpl } = mockFetch(new Response(testCase.body, { status: testCase.status, headers: testCase.headers }));
      const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
      const error = expectEvent(events, 'error');
      expect(error.error.category, testCase.name).toBe(testCase.category);
      expect(error.error.status, testCase.name).toBe(testCase.status);
      if (testCase.retryAfterMs !== undefined) {
        expect(error.error.retryAfterMs, testCase.name).toBe(testCase.retryAfterMs);
      }
      expect(events[events.length - 1]?.type).toBe('error');
    }
  });

  it('redacts the credential from provider error bodies', async () => {
    const body = JSON.stringify({ error: { message: 'denied for key test-api-key-1234567890' } });
    const { fetchImpl } = mockFetch(new Response(body, { status: 403 }));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const error = expectEvent(events, 'error');
    expect(error.error.message).toContain('[redacted]');
    expect(error.error.message).not.toContain('test-api-key-1234567890');
  });

  it('reports protocol violations as error events', async () => {
    const invalidJson = mockFetch(sseResponse('data: {not json}\n\n'));
    const invalidEvents = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl: invalidJson.fetchImpl }), baseRequest());
    expect(expectEvent(invalidEvents, 'error').error.category).toBe('protocol');

    const noFinish = mockFetch(sseResponse(dataLines({ choices: [{ index: 0, delta: { content: 'hi' } }] })));
    const noFinishEvents = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl: noFinish.fetchImpl }), baseRequest());
    expect(expectEvent(noFinishEvents, 'error').error.category).toBe('protocol');

    const emptyChunk = mockFetch(sseResponse(dataLines({ other: true })));
    const emptyEvents = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl: emptyChunk.fetchImpl }), baseRequest());
    expect(expectEvent(emptyEvents, 'error').error.category).toBe('protocol');
  });

  it('refuses to dispatch a model that is not on the verified free-model allowlist', async () => {
    const { fetchImpl, calls } = mockFetch(sseResponse(dataLines('[DONE]')));
    const provider = new GeminiOpenAITransport({ ...PROFILE, model: 'gemini-2.5-pro' }, { fetchImpl });
    const events = await collect(provider, baseRequest());
    const error = expectEvent(events, 'error');
    expect(error.error.category).toBe('invalid-request');
    expect(error.error.message).toContain('allowlist');
    expect(calls).toHaveLength(0);
  });

  it('captures opaque provider state (thought signatures) and only exposes it on done', async () => {
    const sse = dataLines(
      { choices: [{ index: 0, delta: { thought_signature: 'sig-blob-1', content: 'ok' } }] },
      finishChunk('stop'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const done = expectEvent(events, 'done');
    expect(done.providerState?.thoughtSignature).toBe('sig-blob-1');
    // Opaque state must not leak through any other event.
    expect(JSON.stringify(events.filter((e) => e.type !== 'done'))).not.toContain('sig-blob-1');
  });

  it('maps canonical messages to OpenAI-compatible wire format', () => {
    const messages: CanonicalMessage[] = [
      { role: 'system', content: 'sys prompt' },
      { role: 'user', content: 'user text' },
      {
        role: 'assistant',
        content: 'calling tool',
        toolCalls: [{ id: 'c1', name: 'web_search', argumentsJson: '{"queries":[]}' }],
        providerState: { thoughtSignature: 'sig-2' },
      },
      { role: 'tool_result', toolCallId: 'c1', toolName: 'web_search', content: 'tool result text' },
    ];
    const wire = toWireMessages(messages);
    expect(wire[0]).toEqual({ role: 'system', content: 'sys prompt' });
    expect(wire[1]).toEqual({ role: 'user', content: 'user text' });
    expect(wire[2]).toEqual({
      role: 'assistant',
      content: 'calling tool',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"queries":[]}' } }],
      thought_signature: 'sig-2',
    });
    expect(wire[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'tool result text' });
  });

  it('validates assembled tool calls before execution', () => {
    expect(validateAssembledCall({ id: 'c1', name: 'web_search', argumentsJson: '{"queries":[]}' })).toEqual({
      executable: true,
      reason: null,
    });
    expect(validateAssembledCall({ id: '', name: 'web_search', argumentsJson: '{}' })).toEqual({
      executable: false,
      reason: 'missing-id',
    });
    expect(validateAssembledCall({ id: 'c1', name: '', argumentsJson: '{}' })).toEqual({
      executable: false,
      reason: 'missing-name',
    });
    expect(validateAssembledCall({ id: 'c1', name: 'web_search', argumentsJson: '{"queries":[' })).toEqual({
      executable: false,
      reason: 'invalid-json',
    });
    expect(validateAssembledCall({ id: 'c1', name: 'web_search', argumentsJson: '123' })).toEqual({
      executable: false,
      reason: 'invalid-json',
    });
  });

  it('rejects array arguments as invalid JSON objects (review finding 1 reproduction)', () => {
    expect(validateAssembledCall({ id: 'c1', name: 'web_search', argumentsJson: '[]' })).toEqual({
      executable: false,
      reason: 'invalid-json',
    });
  });

  it('classifies a DONE-only stream as an unresolved completion instead of inventing stop (review finding 1 reproduction)', async () => {
    const { fetchImpl } = mockFetch(sseResponse(dataLines('[DONE]')));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const done = expectEvent(events, 'done');
    expect(done.finishReason).toBe('unresolved');
  });

  it('groups index-less fragments by their stable call IDs instead of merging into index zero (review finding 1 reproduction)', async () => {
    const sse = dataLines(
      toolCallChunk([{ id: 'id_1', type: 'function', function: { name: 'web_search', arguments: '{"queries":[{"query":"a"}]}' } }]),
      toolCallChunk([{ id: 'id_2', type: 'function', function: { name: 'web_search', arguments: '{"queries":[{"query":"b"}]}' } }]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const completes = events.filter(
      (event): event is Extract<ProviderEvent, { type: 'tool_call_complete' }> =>
        event.type === 'tool_call_complete',
    );
    expect(completes.map((c) => c.id).sort()).toEqual(['id_1', 'id_2']);
  });

  it('fails visibly when an index-less fragment has no stable ID (no silent merging)', async () => {
    const sse = dataLines(
      toolCallChunk([{ type: 'function', function: { name: 'web_search', arguments: '{"queries":[]}' } }]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const error = expectEvent(events, 'error');
    expect(error.error.category).toBe('protocol');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('fails visibly when fragments for one call carry conflicting IDs', async () => {
    const sse = dataLines(
      toolCallChunk([toolCallFragment(0, { id: 'call_a', function: { name: 'web_search', arguments: '{"qu' } })]),
      toolCallChunk([toolCallFragment(0, { id: 'call_b', function: { arguments: 'eries":[]}' } })]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const error = expectEvent(events, 'error');
    expect(error.error.category).toBe('protocol');
    expect(error.error.message).toContain('identity');
  });

  it('captures nested per-call opaque state (extra_content.google.thought_signature) on the completed call (review finding 3 reproduction)', async () => {
    const sse = dataLines(
      toolCallChunk([
        {
          index: 0,
          id: 'c1',
          type: 'function',
          function: { name: 'web_search', arguments: '{"queries":[{"query":"a"}]}' },
          extra_content: { google: { thought_signature: 'sig-call-1' } },
        },
      ]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const complete = expectEvent(events, 'tool_call_complete');
    expect(complete.providerState?.thoughtSignature).toBe('sig-call-1');
  });

  it('reconstructs nested per-call state at its original wire location (review finding 3 reproduction)', () => {
    const wire = toWireMessages([
      {
        role: 'assistant',
        toolCalls: [
          {
            id: 'c1',
            name: 'web_search',
            argumentsJson: '{"queries":[]}',
            providerState: { thoughtSignature: 'sig-call-1' },
          },
        ],
      },
    ]);
    const toolCalls = wire[0]?.tool_calls;
    expect(toolCalls?.[0]?.extra_content?.google?.thought_signature).toBe('sig-call-1');
    // No invented signature when none was captured.
    const wireWithout = toWireMessages([
      { role: 'assistant', toolCalls: [{ id: 'c2', name: 'web_search', argumentsJson: '{}' }] },
    ]);
    expect(wireWithout[0]?.tool_calls?.[0]?.extra_content).toBeUndefined();
  });

  it('keeps message-level and per-call opaque state distinct', async () => {
    const sse = dataLines(
      { choices: [{ index: 0, delta: { thought_signature: 'sig-message', tool_calls: [{
        index: 0,
        id: 'c1',
        type: 'function',
        function: { name: 'web_search', arguments: '{"queries":[{"query":"a"}]}' },
        extra_content: { google: { thought_signature: 'sig-call' } },
      }] } }] },
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const complete = expectEvent(events, 'tool_call_complete');
    expect(complete.providerState?.thoughtSignature).toBe('sig-call');
    const done = expectEvent(events, 'done');
    expect(done.providerState?.thoughtSignature).toBe('sig-message');
    // The two levels must not bleed into each other.
    expect(complete.providerState?.thoughtSignature).not.toBe(done.providerState?.thoughtSignature);
  });

  it('preserves first-seen order for indexless calls and keeps per-call state attached (preflight finding 1)', async () => {
    const sse = dataLines(
      toolCallChunk([
        {
          id: 'first',
          type: 'function',
          function: { name: 'web_search', arguments: '{"queries":[{"query":"a"}]}' },
          extra_content: { google: { thought_signature: 'sig-first' } },
        },
      ]),
      toolCallChunk([{ id: 'second', type: 'function', function: { name: 'web_search', arguments: '{"queries":[{"query":"b"}]}' } }]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const completes = events.filter(
      (event): event is Extract<ProviderEvent, { type: 'tool_call_complete' }> =>
        event.type === 'tool_call_complete',
    );
    expect(completes.map((c) => c.id)).toEqual(['first', 'second']);
    expect(completes[0]?.providerState?.thoughtSignature).toBe('sig-first');
    expect(completes[1]?.providerState).toBeUndefined();
  });

  it('merges a later ID-only fragment into the existing declared-index call instead of duplicating it (preflight finding 1)', async () => {
    const sse = dataLines(
      toolCallChunk([toolCallFragment(0, { id: 'c1', function: { name: 'web_search', arguments: '{"queries":[{"query":"a"' } })]),
      toolCallChunk([toolCallFragment(1, { id: 'c2', function: { name: 'web_search', arguments: '{"queries":[{"query":"b"}]}' } })]),
      toolCallChunk([{ id: 'c1', type: 'function', function: { arguments: '}]}' } }]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const completes = events.filter(
      (event): event is Extract<ProviderEvent, { type: 'tool_call_complete' }> =>
        event.type === 'tool_call_complete',
    );
    expect(completes).toHaveLength(2);
    expect(completes.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(completes[0]?.argumentsJson).toBe('{"queries":[{"query":"a"}]}');
    expect(completes[1]?.argumentsJson).toBe('{"queries":[{"query":"b"}]}');
  });

  it('orders declared-index calls by index ahead of first-seen indexless calls', async () => {
    const sse = dataLines(
      toolCallChunk([{ id: 'free_a', type: 'function', function: { name: 'web_search', arguments: '{"queries":[{"query":"a"}]}' } }]),
      toolCallChunk([toolCallFragment(0, { id: 'idx0', function: { name: 'web_search', arguments: '{"queries":[{"query":"b"}]}' } })]),
      toolCallChunk([{ id: 'free_b', type: 'function', function: { name: 'web_search', arguments: '{"queries":[{"query":"c"}]}' } }]),
      toolCallChunk([toolCallFragment(1, { id: 'idx1', function: { name: 'web_search', arguments: '{"queries":[{"query":"d"}]}' } })]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const completes = events.filter(
      (event): event is Extract<ProviderEvent, { type: 'tool_call_complete' }> =>
        event.type === 'tool_call_complete',
    );
    expect(completes.map((c) => c.id)).toEqual(['idx0', 'idx1', 'free_a', 'free_b']);
  });

  it('flags a conflict when the same ID claims a different declared index (preflight finding 1)', async () => {
    const sse = dataLines(
      toolCallChunk([toolCallFragment(0, { id: 'c1', function: { name: 'web_search', arguments: '{"queries":[]}' } })]),
      toolCallChunk([toolCallFragment(1, { id: 'c1', function: { arguments: '{}' } })]),
      finishChunk('tool_calls'),
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    const error = expectEvent(events, 'error');
    expect(error.error.category).toBe('protocol');
    expect(error.error.message).toContain('identity');
  });

  it('a stream error after tool-call fragments is terminal: no completed calls and no done (late-error gate)', async () => {
    const sse = dataLines(
      toolCallChunk([toolCallFragment(0, { id: 'c1', function: { name: 'web_search', arguments: '{"queries":[]}' } })]),
      { error: { message: 'internal error mid-generation' } },
      '[DONE]',
    );
    const { fetchImpl } = mockFetch(sseResponse(sse));
    const events = await collect(new GeminiOpenAITransport(PROFILE, { fetchImpl }), baseRequest());
    expect(events.some((e) => e.type === 'tool_call_complete')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(expectEvent(events, 'error').error.category).toBe('unknown');
  });
});
