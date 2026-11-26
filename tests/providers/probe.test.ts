import { describe, expect, it } from 'vitest';
import { probePrerequisites, runCapabilityProbe, type ProbeReport } from '../../src/providers/probe.ts';
import type { GeminiOpenAIProfile } from '../../src/providers/gemini-openai.ts';

const PROFILE: GeminiOpenAIProfile = { apiKey: 'test-api-key-1234567890', model: 'gemini-3.8-flash' };

describe('capability probe prerequisites', () => {
  it('blocks without GEMINI_API_KEY and points to the opt-in command', () => {
    const message = probePrerequisites({ keys: { gemini: false } });
    expect(message).toContain('GEMINI_API_KEY');
    expect(message).toContain('npm run probe');
  });

  it('passes when the key is configured', () => {
    expect(probePrerequisites({ keys: { gemini: true } })).toBeNull();
  });
});

// --- Full-probe offline tests (scripted responses; zero network) -------------

interface RecordedCall {
  input: unknown;
  init: RequestInit | undefined;
}

function scriptedFetch(responses: Array<() => Response>): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const impl = ((input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    const next = responses.shift();
    if (next === undefined) throw new Error('scriptedFetch exhausted: probe made more requests than scripted');
    return Promise.resolve(next());
  }) as unknown as typeof fetch;
  return { fetchImpl: impl, calls };
}

const j = (value: unknown): string => JSON.stringify(value);
const sse = (...payloads: string[]): string => payloads.map((p) => `data: ${p}\n\n`).join('');
const sseResponse = (text: string, status = 200): Response =>
  new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  }), { status, headers: { 'content-type': 'text/event-stream' } });

const finishStop = j({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
const finishToolCalls = j({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });

const textOk = sse(
  j({ choices: [{ index: 0, delta: { content: 'probe-ok' } }] }),
  finishStop,
  '[DONE]',
);
const phaseBText = sse(
  j({ choices: [{ index: 0, delta: { content: 'Answer based on the fixture tool results.' } }] }),
  finishStop,
  '[DONE]',
);
const structuredOk = sse(
  j({ choices: [{ index: 0, delta: { content: '{"answer":"probe-ok","confidence":"high"}' } }] }),
  finishStop,
  '[DONE]',
);

const ARGS_ONE = j({ queries: [{ query: 'current UN Secretary-General' }] });
const ARGS_A = j({ queries: [{ query: 'alpha topic' }] });
const ARGS_B = j({ queries: [{ query: 'beta topic' }] });

const call = (
  id: string,
  name: string,
  args: string,
  extraContent?: Record<string, unknown>,
  index = 0,
): unknown => ({
  index,
  id,
  type: 'function',
  function: { name, arguments: args },
  ...(extraContent !== undefined ? { extra_content: extraContent } : {}),
});

const callChunk = (calls: unknown[], finish: string = finishToolCalls): string =>
  sse(j({ choices: [{ index: 0, delta: { tool_calls: calls } }] }), finish, '[DONE]');

function bodyOf(recordedCall: RecordedCall | undefined): Record<string, unknown> {
  return JSON.parse(String(recordedCall?.init?.body)) as Record<string, unknown>;
}

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return body.messages as Array<Record<string, unknown>>;
}

function stepOf(report: ProbeReport, step: string) {
  const found = report.steps.find((s) => s.step === step);
  if (found === undefined) throw new Error(`missing probe step ${step}`);
  return found;
}

describe('full capability probe on scripted sequences (review finding 2)', () => {
  it('passes a well-formed sequence and continues the SAME original user turn with per-call results and tools disabled', async () => {
    const { fetchImpl, calls } = scriptedFetch([
      () => sseResponse(textOk),                                                     // step 1
      () => sseResponse(callChunk([call('c1', 'web_search', ARGS_ONE, { google: { thought_signature: 'sig-call-1' } })])), // step 2 phase A
      () => sseResponse(phaseBText),                                                 // step 2 phase B (continuation)
      () => sseResponse(callChunk([call('m1', 'web_search', ARGS_A), call('m2', 'web_search', ARGS_B, { google: { thought_signature: 'sig-call-2' } }, 1)])), // step 3 phase A
      () => sseResponse(phaseBText),                                                 // step 3 phase B (continuation)
      () => sseResponse(structuredOk),                                               // step 5
    ]);

    const report = await runCapabilityProbe(PROFILE, { fetchImpl });
    expect(report.passed).toBe(true);
    expect(report.requestsMade).toBe(6);
    expect(report.maxRequests).toBe(7);

    // Phase B of step 2 must continue the original turn: no tools, no new user message.
    const phaseB = bodyOf(calls[2]);
    expect(phaseB.tools).toBeUndefined();
    const phaseBMessages = messagesOf(phaseB);
    expect(phaseBMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(phaseBMessages[3]?.tool_call_id).toBe('c1');
    const assistant = phaseBMessages[2] as { tool_calls?: Array<Record<string, unknown>> };
    expect(
      (assistant.tool_calls?.[0]?.extra_content as { google: { thought_signature: string } })?.google
        ?.thought_signature,
    ).toBe('sig-call-1');

    // Step 3: two calls must each get a matching fixture result in the continuation.
    const multiPhaseB = messagesOf(bodyOf(calls[4]));
    expect(multiPhaseB.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
    expect(multiPhaseB[3]?.tool_call_id).toBe('m1');
    expect(multiPhaseB[4]?.tool_call_id).toBe('m2');

    const step2 = stepOf(report, 'tool-round-trip');
    expect(step2.status).toBe('pass');
    expect(step2.observed.authorizedCount).toBe(1);

    const step3 = stepOf(report, 'multiple-tool-calls');
    expect(step3.status).toBe('pass');
    expect(step3.observed.callCount).toBe(2);
    expect(step3.observed.continuationSucceeded).toBe(true);

    const step4 = stepOf(report, 'opaque-state');
    expect(step4.status).toBe('pass');
    expect(step4.observed.outcome).toBe('observed-and-replayed');
    expect(step4.observed.replayVerified).toBe(true);
  });

  it('rejects the synthetic junk sequence (unknown tool names, [] arguments, length finishes) instead of passing it', async () => {
    const { fetchImpl } = scriptedFetch([
      () => sseResponse(textOk),                                            // step 1 passes
      () => sseResponse(callChunk([call('j1', 'unexpected_tool', '[]')], j({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }))),
      () => sseResponse(callChunk([call('j2', 'unexpected_tool', '[]')], j({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }))),
      () => sseResponse(structuredOk),
    ]);

    const report = await runCapabilityProbe(PROFILE, { fetchImpl });
    expect(report.passed).toBe(false);
    expect(report.requestsMade).toBe(4);

    const step2 = stepOf(report, 'tool-round-trip');
    expect(step2.status).toBe('fail');
    const step3 = stepOf(report, 'multiple-tool-calls');
    expect(step3.status).toBe('fail');
    const step4 = stepOf(report, 'opaque-state');
    expect(step4.observed.outcome).toBe('inconclusive');
  });

  it('records no-state-observed WITHOUT claiming state handling is unnecessary', async () => {
    const { fetchImpl } = scriptedFetch([
      () => sseResponse(textOk),
      () => sseResponse(callChunk([call('c1', 'web_search', ARGS_ONE)])),
      () => sseResponse(phaseBText),
      () => sseResponse(callChunk([call('m1', 'web_search', ARGS_A), call('m2', 'web_search', ARGS_B, undefined, 1)])),
      () => sseResponse(phaseBText),
      () => sseResponse(structuredOk),
    ]);

    const report = await runCapabilityProbe(PROFILE, { fetchImpl });
    expect(report.passed).toBe(true);
    const step4 = stepOf(report, 'opaque-state');
    expect(step4.observed.outcome).toBe('no-state-observed');
    expect(String(step4.detail)).toContain('does not establish');
  });

  it('honors the outer AbortSignal and reports the aborted steps', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = ((_input: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      }
      return Promise.resolve(sseResponse(textOk));
    }) as unknown as typeof fetch;

    const report = await runCapabilityProbe(PROFILE, { signal: controller.signal, fetchImpl });
    expect(report.passed).toBe(false);
    expect(stepOf(report, 'text-streaming').status).toBe('fail');
    expect(stepOf(report, 'tool-round-trip').status).toBe('fail');
    expect(stepOf(report, 'multiple-tool-calls').status).toBe('fail');
    expect(stepOf(report, 'structured-output').status).toBe('fail');
    expect(stepOf(report, 'opaque-state').observed.outcome).toBe('inconclusive');
  });

  it('fails the whole tool step when any candidate in the batch is rejected (mixed valid/invalid batch, preflight finding 2)', async () => {
    const { fetchImpl, calls } = scriptedFetch([
      () => sseResponse(textOk),                                                     // step 1
      () => sseResponse(callChunk([call('ok1', 'web_search', ARGS_ONE), call('bad1', 'unexpected_tool', '[]', undefined, 1)])), // mixed batch
      () => sseResponse(structuredOk),                                               // step 3 phase A (no tool calls -> fails min-count)
      () => sseResponse(structuredOk),                                               // step 5
    ]);

    const report = await runCapabilityProbe(PROFILE, { fetchImpl });
    expect(report.passed).toBe(false);

    const step2 = stepOf(report, 'tool-round-trip');
    expect(step2.status).toBe('fail');
    const rejected = step2.observed.rejected as Array<{ id: string; rejection: string }>;
    expect(rejected.some((r) => r.id === 'bad1' && r.rejection === 'unknown-name')).toBe(true);
    expect(step2.observed.authorizedCount).toBe(0);
    // Requests: text, mixed batch, step-3 phase A, structured output — but NO
    // continuation request was dispatched for the rejected batch.
    expect(report.requestsMade).toBe(4);
    expect(calls.length).toBe(4);
    expect(calls[1]?.init?.body).toBeDefined();
  });

  it('retries the forced tool_choice only when the failure implicates tool_choice, and preserves the original error otherwise', async () => {
    // Case 1: tool_choice implicated → one retry, then success.
    const retry = scriptedFetch([
      () => sseResponse(textOk),
      () => sseResponse(j({ error: { message: 'Parameter tool_choice is not supported for this model' } }), 400),
      () => sseResponse(callChunk([call('c1', 'web_search', ARGS_ONE)])),
      () => sseResponse(phaseBText),
      () => sseResponse(callChunk([call('m1', 'web_search', ARGS_A), call('m2', 'web_search', ARGS_B, undefined, 1)])),
      () => sseResponse(phaseBText),
      () => sseResponse(structuredOk),
    ]);
    const retried = await runCapabilityProbe(PROFILE, { fetchImpl: retry.fetchImpl });
    expect(retried.passed).toBe(true);
    expect(stepOf(retried, 'tool-round-trip').observed.forcedChoiceRejected).toBe(true);

    // Case 2: unrelated invalid-request → NO retry, original failure preserved.
    const noRetry = scriptedFetch([
      () => sseResponse(textOk),
      () => sseResponse(j({ error: { message: 'Invalid content payload' } }), 400),
      () => sseResponse(callChunk([call('j1', 'unexpected_tool', '[]')], j({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }))),
      () => sseResponse(structuredOk),
    ]);
    const preserved = await runCapabilityProbe(PROFILE, { fetchImpl: noRetry.fetchImpl });
    expect(preserved.passed).toBe(false);
    const step2 = stepOf(preserved, 'tool-round-trip');
    expect(step2.status).toBe('fail');
    expect(step2.observed.forcedChoiceRejected).toBe(false);
    expect(String(step2.observed.originalError)).toContain('Invalid content payload');
    expect(preserved.requestsMade).toBe(4);
  });
});
