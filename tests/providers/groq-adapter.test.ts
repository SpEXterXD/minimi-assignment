import { describe, expect, it } from 'vitest';
import { GroqOpenAITransport, GROQ_OPENAI_DEFAULT_BASE_URL } from '../../src/providers/groq-openai.ts';
import type { ProviderEvent, TurnRequest } from '../../src/providers/types.ts';

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const TOOL_REQUEST: TurnRequest = {
  messages: [{ role: 'user', content: 'What does Postgres hosting cost?' }],
  tool: {
    name: 'web_search',
    description: 'Search the web.',
    parametersJsonSchema: { type: 'object' },
  },
  toolChoice: 'auto',
  outputMode: { kind: 'text' },
  maxOutputTokens: 600,
  signal: new AbortController().signal,
};

describe('Groq OpenAI-compat transport (offline fixtures; live endpoint unverified)', () => {
  it('allowlist gate rejects a non-admitted model before any network call', async () => {
    let fetchCalls = 0;
    const transport = new GroqOpenAITransport(
      { apiKey: 'groq-key-test-value', model: 'openai/gpt-oss-20b' },
      { fetchImpl: (() => { fetchCalls += 1; throw new Error('must not be called'); }) as typeof fetch },
    );
    const events: ProviderEvent[] = [];
    for await (const event of transport.streamTurn(TOOL_REQUEST)) events.push(event);
    expect(fetchCalls).toBe(0);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type !== 'error') throw new Error('expected error');
    expect(events[0].error.category).toBe('invalid-request');
    expect(events[0].error.message).toContain('allowlist');
  });

  it('tool-bearing text requests stream SSE and assemble tool calls', async () => {
    let capturedBody = '';
    const sse = [
      'data: {"choices":[{"delta":{"content":"Planning…"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"web_search","arguments":"{\\"queries\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"[{\\"query\\":\\"q\\"}]}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const transport = new GroqOpenAITransport(
      { apiKey: 'groq-key-test-value', model: 'openai/gpt-oss-120b' },
      {
        fetchImpl: (async (_url, init) => {
          capturedBody = String((init as RequestInit).body ?? '');
          return sseResponse([sse]);
        }) as typeof fetch,
      },
    );
    const events: ProviderEvent[] = [];
    for await (const event of transport.streamTurn(TOOL_REQUEST)) events.push(event);
    const body = JSON.parse(capturedBody) as { stream: boolean; model: string; tools: unknown[] };
    expect(body.stream).toBe(true);
    expect(body.model).toBe('openai/gpt-oss-120b');
    expect(body.tools).toHaveLength(1);
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    expect(done.finishReason).toBe('tool_calls');
    const call = events.find((event) => event.type === 'tool_call_complete');
    if (call?.type !== 'tool_call_complete') throw new Error('expected tool_call_complete');
    expect(call.id).toBe('call1');
    expect(JSON.parse(call.argumentsJson)).toEqual({ queries: [{ query: 'q' }] });
  });

  it('structured requests are sent NON-streaming in best-effort json_schema mode (documented constraint)', async () => {
    let capturedBody = '';
    const transport = new GroqOpenAITransport(
      { apiKey: 'groq-key-test-value', model: 'openai/gpt-oss-120b' },
      {
        fetchImpl: (async (_url, init) => {
          capturedBody = String((init as RequestInit).body ?? '');
          return jsonResponse({
            choices: [{ message: { content: '{"schemaVersion":1}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          });
        }) as typeof fetch,
      },
    );
    const events: ProviderEvent[] = [];
    for await (const event of transport.streamTurn({
      ...TOOL_REQUEST,
      tool: null,
      outputMode: { kind: 'structured', name: 'comparison_proposal', schema: { type: 'object' }, strict: true },
      maxOutputTokens: 1600,
    })) {
      events.push(event);
    }
    const body = JSON.parse(capturedBody) as {
      stream: boolean;
      response_format: { type: string; json_schema: { strict: boolean; name: string } };
    };
    expect(body.stream).toBe(false);
    expect(body.response_format.type).toBe('json_schema');
    // strict:true is NOT claimable on this provider for our schema (strict
    // mode requires every field in required); server-side validation owns it.
    expect(body.response_format.json_schema.strict).toBe(false);
    expect(body.response_format.json_schema.name).toBe('comparison_proposal');
    const delta = events.find((event) => event.type === 'text_delta');
    if (delta?.type !== 'text_delta') throw new Error('expected text_delta');
    expect(delta.text).toBe('{"schemaVersion":1}');
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    expect(done.finishReason).toBe('stop');
  });

  it('HTTP failures surface as classified terminal errors with quota-window evidence', async () => {
    const transport = new GroqOpenAITransport(
      { apiKey: 'groq-key-test-value', model: 'openai/gpt-oss-120b' },
      {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: { message: 'Rate limit reached for requests' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      },
    );
    const events: ProviderEvent[] = [];
    for await (const event of transport.streamTurn(TOOL_REQUEST)) events.push(event);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type !== 'error') throw new Error('expected error');
    // No day/month evidence in the body: the throttle stays UNKNOWN — never
    // mislabeled as daily exhaustion.
    expect(events[0].error.category).toBe('rate-limit-unknown');
  });

  it('uses the documented OpenAI-compatible endpoint by default', async () => {
    let capturedUrl = '';
    const transport = new GroqOpenAITransport(
      { apiKey: 'groq-key-test-value', model: 'openai/gpt-oss-120b' },
      {
        fetchImpl: (async (url) => {
          capturedUrl = String(url);
          return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
        }) as typeof fetch,
      },
    );
    for await (const _event of transport.streamTurn({
      ...TOOL_REQUEST,
      tool: null,
    })) {
      // consume
    }
    expect(capturedUrl).toBe(GROQ_OPENAI_DEFAULT_BASE_URL);
  });
});
