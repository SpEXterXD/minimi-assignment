import { classifyHttpFailure, parseRetryAfter, redactSecrets } from './classify.ts';
import { assertModelAllowed } from './model-allowlist.ts';
import { parseSseData } from './sse.ts';
import {
  toWireMessages,
  ToolCallAssembler,
  usageFromWire,
  mapFinishReason,
  throwableToEvent,
  opaqueString,
} from './gemini-openai.ts';
import type {
  FinishReason,
  ModelProvider,
  ProviderEvent,
  ProviderErrorCategory,
  TurnRequest,
} from './types.ts';

export const GROQ_OPENAI_DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1/chat/completions';

export interface GroqOpenAIProfile {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export interface GroqTransportDeps {
  fetchImpl?: typeof fetch;
}

interface GroqNonStreamingResponse {
  choices?: Array<{
    message?: { content?: unknown; tool_calls?: unknown };
    finish_reason?: unknown;
  }>;
  usage?: Record<string, unknown> | null;
  error?: { message?: unknown } | string | null;
}

interface GroqStreamChunk {
  choices?: Array<{
    delta?: { content?: unknown; tool_calls?: unknown };
    finish_reason?: unknown;
  }>;
  usage?: Record<string, unknown> | null;
  error?: { message?: unknown } | string | null;
}

function headerNumber(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Groq transport over Groq's OpenAI-compatible Chat Completions endpoint
 * (Slice 6 Phase 3 — optional independent fallback).
 *
 * Evidence recorded in `src/providers/model-allowlist.ts` (official docs,
 * accessed 2026-11-15; live endpoint UNVERIFIED — no inference probes):
 * - tool use is supported on openai/gpt-oss-120b, but NOT parallel tool calls
 *   (the application handles any number of assembled calls, so this only
 *   means the model itself emits at most one call per response);
 * - structured outputs are supported, but NOT together with streaming —
 *   structured requests are sent NON-STREAMING and surfaced as one synthetic
 *   stream event sequence;
 * - strict json_schema mode requires every field in `required`, which the
 *   comparison proposal schema does not satisfy (optional fields), so
 *   structured requests use best-effort `strict: false` json_schema mode and
 *   validation stays server-side (Zod + the existing bounded repair path).
 *
 * Plain `fetch`, no SDK, NO transport-owned retries: the application owns
 * attempt budgets (execution-budget.ts). All failures surface as terminal
 * `error` events.
 */
export class GroqOpenAITransport implements ModelProvider {
  readonly provider = 'groq';
  readonly model: string;

  private readonly profile: GroqOpenAIProfile;
  private readonly fetchImpl: typeof fetch;

  constructor(profile: GroqOpenAIProfile, deps?: GroqTransportDeps) {
    this.profile = profile;
    this.model = profile.model;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
  }

  private secrets(): string[] {
    return [this.profile.apiKey];
  }

  private errorEvent(category: ProviderErrorCategory, message: string): ProviderEvent {
    return { type: 'error', error: { category, message, status: null, retryAfterMs: null } };
  }

  async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    // Hard gate before ANY inference request (allowlist is the free-tier gate).
    try {
      assertModelAllowed(this.provider, this.profile.model);
    } catch (error) {
      yield {
        type: 'error',
        error: {
          category: 'invalid-request',
          message: error instanceof Error ? error.message : String(error),
          status: null,
          retryAfterMs: null,
        },
      };
      return;
    }

    // Structured mode cannot be combined with streaming on this provider
    // (documented); it takes the non-streaming path and is surfaced as one
    // synthetic stream. Tool-bearing and plain-text requests stream normally.
    if (request.outputMode.kind === 'structured') {
      yield* this.streamStructuredNonStreaming(request, request.outputMode);
      return;
    }
    yield* this.streamStreaming(request);
  }

  private requestHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.profile.apiKey}`,
    };
  }

  private toolBody(request: TurnRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.profile.model,
      messages: toWireMessages(request.messages),
      stream: true,
      max_tokens: request.maxOutputTokens,
    };
    if (request.tool) {
      body.tools = [
        {
          type: 'function',
          function: {
            name: request.tool.name,
            description: request.tool.description,
            parameters: request.tool.parametersJsonSchema,
          },
        },
      ];
      body.tool_choice =
        request.toolChoice && request.toolChoice !== 'auto'
          ? { type: 'function', function: { name: request.toolChoice.name } }
          : 'auto';
    }
    return body;
  }

  private async *streamStructuredNonStreaming(
    request: TurnRequest,
    structured: { kind: 'structured'; name: string; schema: Record<string, unknown>; strict: boolean },
  ): AsyncGenerator<ProviderEvent, void, unknown> {
    const body: Record<string, unknown> = {
      model: this.profile.model,
      messages: toWireMessages(request.messages),
      stream: false,
      max_tokens: request.maxOutputTokens,
      // Best-effort json_schema mode (documented supported for this model):
      // strict:true requires every field in required, which the proposal
      // schema does not satisfy; validation stays server-side.
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: structured.name,
          schema: structured.schema,
          strict: false,
        },
      },
    };
    let response: Response;
    try {
      response = await this.fetchImpl(this.profile.baseUrl ?? GROQ_OPENAI_DEFAULT_BASE_URL, {
        method: 'POST',
        headers: this.requestHeaders(),
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      yield throwableToEvent(error, request.signal, this.secrets());
      return;
    }
    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        // Unreadable body: classify from status alone.
      }
      yield {
        type: 'error',
        error: classifyHttpFailure(response.status, response.headers, bodyText, this.secrets()),
      };
      return;
    }
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    const remainingRequests = headerNumber(response.headers.get('x-ratelimit-remaining-requests'));
    if (remainingRequests !== null || retryAfterMs !== null) {
      yield { type: 'rate_limit', remainingRequests, remainingTokens: null, retryAfterMs };
    }
    let payload: GroqNonStreamingResponse;
    try {
      payload = (await response.json()) as GroqNonStreamingResponse;
    } catch (error) {
      if (request.signal.aborted) {
        yield this.errorEvent('aborted', 'Request aborted');
      } else {
        yield this.errorEvent('protocol', 'Provider response is not valid JSON');
      }
      return;
    }
    if (payload.error !== undefined && payload.error !== null) {
      const message =
        typeof payload.error === 'string'
          ? payload.error
          : typeof payload.error.message === 'string'
            ? payload.error.message
            : 'Provider returned an error payload';
      yield this.errorEvent('unknown', redactSecrets(message, this.secrets()).slice(0, 500));
      return;
    }
    const choice = Array.isArray(payload.choices) && payload.choices.length > 0 ? payload.choices[0] : undefined;
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.length > 0) {
      yield { type: 'text_delta', text: content };
    }
    const usage = usageFromWire(payload.usage ?? null);
    if (usage !== null) yield { type: 'usage', usage };
    const finishReason: FinishReason =
      typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0
        ? mapFinishReason(choice.finish_reason)
        : 'unresolved';
    yield { type: 'done', finishReason };
  }

  private async *streamStreaming(
    request: TurnRequest,
  ): AsyncGenerator<ProviderEvent, void, unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.profile.baseUrl ?? GROQ_OPENAI_DEFAULT_BASE_URL, {
        method: 'POST',
        headers: this.requestHeaders(),
        body: JSON.stringify(this.toolBody(request)),
        signal: request.signal,
      });
    } catch (error) {
      yield throwableToEvent(error, request.signal, this.secrets());
      return;
    }
    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        // Unreadable body: classify from status alone.
      }
      yield {
        type: 'error',
        error: classifyHttpFailure(response.status, response.headers, bodyText, this.secrets()),
      };
      return;
    }
    const remainingRequests = headerNumber(response.headers.get('x-ratelimit-remaining-requests'));
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    if (remainingRequests !== null || retryAfterMs !== null) {
      yield { type: 'rate_limit', remainingRequests, remainingTokens: null, retryAfterMs };
    }
    if (response.body === null) {
      yield this.errorEvent('protocol', 'Provider response has no body stream');
      return;
    }
    const assembler = new ToolCallAssembler();
    let finishReason: FinishReason | null = null;
    let sawDoneMarker = false;
    try {
      for await (const payload of parseSseData(response.body)) {
        if (request.signal.aborted) {
          yield this.errorEvent('aborted', 'Request aborted');
          return;
        }
        if (payload.trim() === '[DONE]') {
          sawDoneMarker = true;
          break;
        }
        let chunk: GroqStreamChunk;
        try {
          chunk = JSON.parse(payload) as GroqStreamChunk;
        } catch {
          yield this.errorEvent('protocol', 'SSE data line is not valid JSON');
          return;
        }
        if (chunk.error !== undefined && chunk.error !== null) {
          const message =
            typeof chunk.error === 'string'
              ? chunk.error
              : typeof chunk.error.message === 'string'
                ? chunk.error.message
                : 'Provider returned an error payload';
          yield this.errorEvent('unknown', redactSecrets(message, this.secrets()).slice(0, 500));
          return;
        }
        const choice = Array.isArray(chunk.choices) && chunk.choices.length > 0 ? chunk.choices[0] : undefined;
        if (choice === undefined && (chunk.usage === undefined || chunk.usage === null)) {
          yield this.errorEvent('protocol', 'Stream chunk has neither choices nor usage');
          return;
        }
        const delta = choice?.delta;
        if (delta !== undefined && typeof delta === 'object') {
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield { type: 'text_delta', text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const rawCall of delta.tool_calls) {
              const call = rawCall as {
                index?: unknown;
                id?: unknown;
                function?: { name?: unknown; arguments?: unknown };
              };
              const declaredIndex =
                typeof call.index === 'number' && Number.isInteger(call.index) && call.index >= 0
                  ? call.index
                  : null;
              const result = assembler.add({
                index: declaredIndex,
                id: opaqueString(call.id),
                name: opaqueString(call.function?.name),
                argumentsDelta:
                  typeof call.function?.arguments === 'string' ? call.function.arguments : '',
                signature: null,
              });
              if (!result.ok) {
                yield this.errorEvent(
                  'protocol',
                  result.reason === 'ambiguous-fragment'
                    ? 'Tool-call fragment has neither a declared index nor a stable ID; refusing to merge ambiguous calls'
                    : 'Conflicting tool-call identity across fragments (ID or name changed for the same call)',
                );
                return;
              }
            }
          }
        }
        const usage = usageFromWire(chunk.usage ?? null);
        if (usage !== null) yield { type: 'usage', usage };
        if (
          choice !== undefined &&
          typeof choice.finish_reason === 'string' &&
          choice.finish_reason.length > 0
        ) {
          finishReason = mapFinishReason(choice.finish_reason);
        }
      }
    } catch (error) {
      yield throwableToEvent(error, request.signal, this.secrets());
      return;
    }
    if (finishReason === null && !sawDoneMarker) {
      yield this.errorEvent('protocol', 'Stream ended without finish_reason or [DONE] marker');
      return;
    }
    for (const call of assembler.completed()) {
      yield {
        type: 'tool_call_complete',
        index: call.index,
        id: call.id,
        name: call.name,
        argumentsJson: call.argumentsJson,
      };
    }
    yield { type: 'done', finishReason: finishReason ?? 'unresolved' };
  }
}
