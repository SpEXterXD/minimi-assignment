export interface ToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  /**
   * Opaque per-call provider state captured from THIS provider's response
   * (documented OpenAI-compatibility shape: extra_content.google).
   * Replayed at the original wire location within the same provider/model;
   * never rendered, logged or persisted into UI-facing structures.
   */
  providerState?: { thoughtSignature?: string };
}

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

export interface AssistantMessage {
  role: 'assistant';
  content?: string;
  toolCalls?: ToolCall[];
  /**
   * Opaque provider state captured from THIS provider's earlier response
   * (e.g. Gemini thought signatures). It must be preserved only within the
   * same provider/model and must never be rendered, logged or persisted into
   * UI-facing structures.
   */
  providerState?: { thoughtSignature?: string };
}

export interface ToolResultMessage {
  role: 'tool_result';
  toolCallId: string;
  toolName: string;
  content: string;
}

export type CanonicalMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage;

export interface CanonicalToolDefinition {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export type OutputMode =
  | { kind: 'text' }
  | {
      kind: 'structured';
      name: string;
      schema: Record<string, unknown>;
      strict: boolean;
    };

export interface TurnRequest {
  messages: CanonicalMessage[];
  /** The single model-facing tool (`web_search`), or null for plain turns. */
  tool: CanonicalToolDefinition | null;
  toolChoice?: 'auto' | { name: string };
  outputMode: OutputMode;
  maxOutputTokens: number;
  signal: AbortSignal;
}

export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
}

/**
 * 'unresolved' means the stream ended without an observed finish reason
 * (e.g. only a [DONE] marker): the completion is explicitly incomplete and
 * must never be treated as a successful finish.
 */
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'other' | 'unresolved';

export type ProviderErrorCategory =
  | 'aborted'
  | 'auth'
  | 'invalid-request'
  | 'rate-limit'
  | 'rate-limit-unknown'
  | 'allowance-exhausted'
  | 'capacity'
  | 'transient'
  | 'protocol'
  | 'unknown';

export interface ProviderError {
  category: ProviderErrorCategory;
  /** Safe message — never contains credentials. */
  message: string;
  status: number | null;
  retryAfterMs: number | null;
  /**
   * Evidence-based quota window for 429 responses: 'day'/'month' indicate
   * exhausted allowance; 'minute' indicates transient throttling; 'unknown'
   * means exhaustion evidence exists without an identifiable window. Absent
   * for non-quota classifications.
   */
  quotaWindow?: 'minute' | 'day' | 'month' | 'unknown';
}

export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  /** Internal telemetry only — must never reach the UI. */
  | {
      type: 'tool_call_delta';
      index: number;
      id: string | null;
      name: string | null;
      argumentsDelta: string;
    }
  | {
      type: 'tool_call_complete';
      index: number;
      id: string;
      name: string;
      argumentsJson: string;
      providerState?: { thoughtSignature?: string };
    }
  | { type: 'usage'; usage: TokenUsage }
  | {
      type: 'rate_limit';
      remainingRequests: number | null;
      remainingTokens: number | null;
      retryAfterMs: number | null;
    }
  | { type: 'done'; finishReason: FinishReason; providerState?: { thoughtSignature?: string } }
  | { type: 'error'; error: ProviderError };

export interface ModelProvider {
  readonly provider: string;
  readonly model: string;
  /**
   * Stream one model turn. The iterable is terminal: after `error` or `done`
   * it ends. All events are application-owned; no SDK types leak through.
   */
  streamTurn(request: TurnRequest): AsyncIterable<ProviderEvent>;
}
