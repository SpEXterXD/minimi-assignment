import { classifyHttpFailure, parseRetryAfter, redactSecrets } from './classify.ts';
import { assertModelAllowed } from './model-allowlist.ts';
import { parseSseData } from './sse.ts';
import type {
  CanonicalMessage,
  FinishReason,
  ModelProvider,
  ProviderEvent,
  ProviderErrorCategory,
  TokenUsage,
  ToolCall,
  TurnRequest,
} from './types.ts';

export const GEMINI_OPENAI_DEFAULT_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

export interface GeminiOpenAIProfile {
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** Route-policy flag carried for budget/fallback logic; the allowlist remains the hard gate. */
  freeOnly?: boolean;
}

export interface TransportDeps {
  fetchImpl?: typeof fetch;
  /**
   * Diagnostic hook receiving each parsed JSON chunk. The capability probe
   * uses it to record FIELD NAMES only; values (including opaque blobs and
   * message content) must never be logged.
   */
  onRawChunk?: (chunk: unknown) => void;
}

interface WireFunctionCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /**
   * Documented OpenAI-compatibility location for per-call opaque state
   * (Google Cloud examples, accessed 2026-11-13). The live AI Studio endpoint
   * still requires a probe; only state actually received is replayed.
   */
  extra_content?: { google: { thought_signature: string } };
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: WireFunctionCall[];
  tool_call_id?: string;
  /** Message-level opaque state, passed through verbatim within the same provider/model. */
  thought_signature?: string;
}

export function toWireMessages(messages: readonly CanonicalMessage[]): WireMessage[] {
  return messages.map((message) => {
    switch (message.role) {
      case 'system':
        return { role: 'system', content: message.content };
      case 'user':
        return { role: 'user', content: message.content };
      case 'assistant': {
        const wire: WireMessage = { role: 'assistant', content: message.content ?? null };
        if (message.toolCalls && message.toolCalls.length > 0) {
          wire.tool_calls = message.toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.argumentsJson },
            ...(call.providerState?.thoughtSignature !== undefined
              ? {
                  extra_content: {
                    google: { thought_signature: call.providerState.thoughtSignature },
                  },
                }
              : {}),
          }));
        }
        const signature = message.providerState?.thoughtSignature;
        if (signature !== undefined) wire.thought_signature = signature;
        return wire;
      }
      case 'tool_result':
        return {
          role: 'tool',
          tool_call_id: message.toolCallId,
          content: message.content,
        };
    }
  });
}

export interface AssembledCallValidation {
  executable: boolean;
  reason: 'missing-id' | 'missing-name' | 'invalid-json' | null;
}

/**
 * Assembly-integrity check ONLY — this is not execution authorization.
 * A candidate passing this check is merely well-formed; dispatch requires the
 * completion gate and strict schema validation in `authorizeToolCalls`
 * (see src/providers/execution-gate.ts).
 */
export function validateAssembledCall(call: ToolCall): AssembledCallValidation {
  if (call.id.length === 0) return { executable: false, reason: 'missing-id' };
  if (call.name.length === 0) return { executable: false, reason: 'missing-name' };
  try {
    const parsed: unknown = JSON.parse(call.argumentsJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { executable: false, reason: 'invalid-json' };
    }
    return { executable: true, reason: null };
  } catch {
    return { executable: false, reason: 'invalid-json' };
  }
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: { content?: unknown; tool_calls?: unknown; thought_signature?: unknown };
    finish_reason?: unknown;
    thought_signature?: unknown;
  }>;
  usage?: Record<string, unknown> | null;
  error?: { message?: unknown } | string | null;
  thought_signature?: unknown;
}

interface ToolCallFragment {
  index: number | null;
  id: string | null;
  name: string | null;
  argumentsDelta: string;
  signature: string | null;
}

interface AssembledEntry {
  /** Grouping key: the declared index, or a negative synthetic key for id-grouped calls. */
  key: number;
  declaredIndex: number | null;
  /** First-seen order, used for indexless calls. */
  arrival: number;
  id: string;
  name: string;
  args: string;
  signature: string | null;
}

/**
 * Assembles fragmented tool-call arguments. Grouping rule — no silent merging
 * (review finding 1): fragments with a declared index group by that index;
 * index-less fragments group by their stable call ID; a fragment with neither
 * index nor ID is an unresolvable ambiguity and must surface as a protocol
 * failure. Conflicting IDs or names across fragments of one call are also
 * protocol failures. A later ID-only fragment always merges into the existing
 * call with that ID, even when that call already declared an index.
 */
/** Exported for the Groq OpenAI-compat transport (same wire shape, no opaque state). */
export class ToolCallAssembler {
  private readonly entries = new Map<number, AssembledEntry>();
  private syntheticCounter = 0;
  private arrivalCounter = 0;

  private createEntry(key: number, declaredIndex: number | null): AssembledEntry {
    const entry: AssembledEntry = {
      key,
      declaredIndex,
      arrival: this.arrivalCounter++,
      id: '',
      name: '',
      args: '',
      signature: null,
    };
    this.entries.set(key, entry);
    return entry;
  }

  add(fragment: ToolCallFragment):
    | { ok: true; entry: AssembledEntry }
    | { ok: false; reason: 'ambiguous-fragment' | 'identity-conflict' } {
    let entry: AssembledEntry | undefined;

    if (fragment.index !== null) {
      entry = this.entries.get(fragment.index);
      if (entry === undefined) {
        // A fragment carrying both an index and an ID must not duplicate an
        // existing call: adopt an id-grouped entry, but treat a matching ID
        // under a DIFFERENT declared index as an identity conflict.
        const byId =
          fragment.id !== null
            ? [...this.entries.values()].find((candidate) => candidate.id === fragment.id)
            : undefined;
        if (byId !== undefined) {
          if (byId.declaredIndex !== null) return { ok: false, reason: 'identity-conflict' };
          this.entries.delete(byId.key);
          byId.key = fragment.index;
          byId.declaredIndex = fragment.index;
          this.entries.set(fragment.index, byId);
          entry = byId;
        } else {
          entry = this.createEntry(fragment.index, fragment.index);
        }
      }
    } else if (fragment.id !== null) {
      // ID-only continuation: merge into the existing call with this ID
      // regardless of whether it already declared an index.
      entry = [...this.entries.values()].find((candidate) => candidate.id === fragment.id);
      if (entry === undefined) {
        // Negative keys never collide with declared indexes.
        entry = this.createEntry(--this.syntheticCounter, null);
      }
    } else {
      return { ok: false, reason: 'ambiguous-fragment' };
    }

    if (fragment.id !== null) {
      if (entry.id !== '' && entry.id !== fragment.id) return { ok: false, reason: 'identity-conflict' };
      entry.id = fragment.id;
    }
    if (fragment.name !== null) {
      if (entry.name !== '' && entry.name !== fragment.name) return { ok: false, reason: 'identity-conflict' };
      entry.name = fragment.name;
    }
    if (fragment.argumentsDelta.length > 0) entry.args += fragment.argumentsDelta;
    if (fragment.signature !== null) entry.signature = fragment.signature;
    return { ok: true, entry };
  }

  /**
   * Assembled candidates in a stable order: declared-index calls by index,
   * indexless calls in first-seen arrival order. Per-call opaque state stays
   * attached to its original call.
   */
  completed(): Array<{
    index: number;
    id: string;
    name: string;
    argumentsJson: string;
    providerState?: { thoughtSignature?: string };
  }> {
    const all = [...this.entries.values()];
    const indexed = all
      .filter((entry) => entry.declaredIndex !== null)
      .sort((a, b) => (a.declaredIndex as number) - (b.declaredIndex as number));
    const indexless = all
      .filter((entry) => entry.declaredIndex === null)
      .sort((a, b) => a.arrival - b.arrival);
    return [...indexed, ...indexless].map((entry, position) => ({
      index: entry.declaredIndex ?? position,
      id: entry.id,
      name: entry.name,
      argumentsJson: entry.args,
      ...(entry.signature !== null ? { providerState: { thoughtSignature: entry.signature } } : {}),
    }));
  }
}

export function mapFinishReason(raw: string): FinishReason {
  if (raw === 'stop') return 'stop';
  if (raw === 'tool_calls' || raw === 'function_call') return 'tool_calls';
  if (raw === 'length') return 'length';
  return 'other';
}

function headerNumber(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function opaqueString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Per-call opaque state at its documented nested wire location (names only; no invented signatures). */
function nestedCallSignature(extraContent: unknown): string | null {
  if (extraContent === null || typeof extraContent !== 'object') return null;
  const google = (extraContent as Record<string, unknown>).google;
  if (google === null || typeof google !== 'object') return null;
  return opaqueString((google as Record<string, unknown>).thought_signature);
}

export function usageFromWire(raw: Record<string, unknown> | null | undefined): TokenUsage | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const num = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const details = raw.completion_tokens_details;
  const reasoningTokens =
    details !== null && typeof details === 'object' && !Array.isArray(details)
      ? num((details as Record<string, unknown>).reasoning_tokens)
      : null;
  const usage: TokenUsage = {
    inputTokens: num(raw.prompt_tokens),
    outputTokens: num(raw.completion_tokens),
    totalTokens: num(raw.total_tokens),
    reasoningTokens,
  };
  if (
    usage.inputTokens === null &&
    usage.outputTokens === null &&
    usage.totalTokens === null &&
    usage.reasoningTokens === null
  ) {
    return null;
  }
  return usage;
}

export function throwableToEvent(
  error: unknown,
  signal: AbortSignal,
  secrets: readonly string[],
): ProviderEvent {
  const aborted =
    signal.aborted ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
  if (aborted) {
    return {
      type: 'error',
      error: { category: 'aborted', message: 'Request aborted', status: null, retryAfterMs: null },
    };
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const category: ProviderErrorCategory = error instanceof TypeError ? 'transient' : 'unknown';
  return {
    type: 'error',
    error: { category, message: redactSecrets(rawMessage, secrets), status: null, retryAfterMs: null },
  };
}

// Gemini Flash-Lite rejects large grammars with nested length constraints.
// Keep types and required fields on the wire. The app still validates every
// bound against the original schema before showing or persisting comparisons.
const SCHEMA_LENGTH_LIMITS = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum']);

function relaxSchemaLengths(schema: Record<string, unknown>): Record<string, unknown> {
  const wireSchema = { ...schema };
  for (const key of SCHEMA_LENGTH_LIMITS) delete wireSchema[key];
  if (typeof schema.properties === 'object' && schema.properties !== null) {
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    wireSchema.properties = Object.fromEntries(
      Object.entries(properties).map(([name, property]) => [name, relaxSchemaLengths(property)]),
    );
  }
  if (typeof schema.items === 'object' && schema.items !== null && !Array.isArray(schema.items)) {
    wireSchema.items = relaxSchemaLengths(schema.items as Record<string, unknown>);
  }
  if (Array.isArray(schema.anyOf)) wireSchema.anyOf = schema.anyOf.map(relaxSchemaLengths);
  return wireSchema;
}

/**
 * Gemini transport over Google's OpenAI-compatible Chat Completions endpoint.
 * Plain `fetch`, no model SDK, no retries (the application owns attempt
 * budgets). All failures surface as terminal `error` events; `done` is only
 * emitted after a successfully-parsed stream. A stream that ends without an
 * observed finish reason yields `done` with finishReason 'unresolved' — never
 * an invented success. Emitted tool calls are ASSEMBLED CANDIDATES; execution
 * authorization happens in `authorizeToolCalls` (execution-gate.ts).
 */
export class GeminiOpenAITransport implements ModelProvider {
  readonly provider = 'gemini' as const;
  readonly model: string;

  private readonly profile: GeminiOpenAIProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly onRawChunk?: (chunk: unknown) => void;

  constructor(profile: GeminiOpenAIProfile, deps?: TransportDeps) {
    this.profile = profile;
    this.model = profile.model;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
    this.onRawChunk = deps?.onRawChunk;
  }

  private secrets(): string[] {
    return [this.profile.apiKey];
  }

  private errorEvent(category: ProviderErrorCategory, message: string): ProviderEvent {
    return {
      type: 'error',
      error: { category, message, status: null, retryAfterMs: null },
    };
  }

  async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    // Hard gate before ANY inference request (also covers direct construction
    // that bypassed config-time validation).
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

    const body: Record<string, unknown> = {
      model: this.profile.model,
      messages: toWireMessages(request.messages),
      stream: true,
      max_tokens: request.maxOutputTokens,
      ...(this.profile.model === 'gemini-3.5-flash-lite' ? { reasoning_effort: 'low' } : {}),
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
    if (request.outputMode.kind === 'structured') {
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: request.outputMode.name,
          schema: this.profile.model === 'gemini-3.5-flash-lite'
            ? relaxSchemaLengths(request.outputMode.schema)
            : request.outputMode.schema,
          strict: request.outputMode.strict,
        },
      };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(
        this.profile.baseUrl ?? GEMINI_OPENAI_DEFAULT_BASE_URL,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.profile.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: request.signal,
        },
      );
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
    const remainingTokens = headerNumber(response.headers.get('x-ratelimit-remaining-tokens'));
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    if (remainingRequests !== null || remainingTokens !== null || retryAfterMs !== null) {
      yield { type: 'rate_limit', remainingRequests, remainingTokens, retryAfterMs };
    }

    if (response.body === null) {
      yield this.errorEvent('protocol', 'Provider response has no body stream');
      return;
    }

    const assembler = new ToolCallAssembler();
    let finishReason: FinishReason | null = null;
    let messageSignature: string | null = null;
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

        let chunk: OpenAiStreamChunk;
        try {
          chunk = JSON.parse(payload) as OpenAiStreamChunk;
        } catch {
          yield this.errorEvent('protocol', 'SSE data line is not valid JSON');
          return;
        }
        this.onRawChunk?.(chunk);

        if (chunk.error) {
          const message =
            typeof chunk.error === 'string'
              ? chunk.error
              : typeof chunk.error.message === 'string'
                ? chunk.error.message
                : 'Provider returned an error payload';
          yield this.errorEvent('unknown', redactSecrets(message, this.secrets()).slice(0, 500));
          return;
        }

        const choice =
          Array.isArray(chunk.choices) && chunk.choices.length > 0 ? chunk.choices[0] : undefined;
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
                extra_content?: unknown;
              };
              const declaredIndex =
                typeof call.index === 'number' && Number.isInteger(call.index) && call.index >= 0
                  ? call.index
                  : null;
              const id = opaqueString(call.id);
              const name = opaqueString(call.function?.name);
              const argumentsDelta =
                typeof call.function?.arguments === 'string' ? call.function.arguments : '';
              const signature = nestedCallSignature(call.extra_content);
              const result = assembler.add({
                index: declaredIndex,
                id,
                name,
                argumentsDelta,
                signature,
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
              yield {
                type: 'tool_call_delta',
                index: declaredIndex ?? 0,
                id,
                name,
                argumentsDelta,
              };
            }
          }
          const deltaSignature = opaqueString(delta.thought_signature);
          if (deltaSignature !== null) messageSignature = deltaSignature;
        }
        if (messageSignature === null) {
          const choiceSignature = opaqueString(choice?.thought_signature);
          if (choiceSignature !== null) messageSignature = choiceSignature;
        }

        const usage = usageFromWire(chunk.usage);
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
        ...(call.providerState !== undefined ? { providerState: call.providerState } : {}),
      };
    }
    yield {
      type: 'done',
      // Explicit unresolved classification instead of an invented success.
      finishReason: finishReason ?? 'unresolved',
      ...(messageSignature !== null ? { providerState: { thoughtSignature: messageSignature } } : {}),
    };
  }
}
