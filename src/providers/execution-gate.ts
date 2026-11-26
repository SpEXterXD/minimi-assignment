import type { ZodType } from 'zod';
import type { CanonicalToolDefinition, FinishReason, ProviderErrorCategory, ToolCall } from './types.ts';

export interface ToolContract<T = unknown> {
  definition: CanonicalToolDefinition;
  /** Strict application-side schema for the tool's arguments. */
  argsSchema: ZodType<T>;
}

export interface TurnTerminalOutcome {
  /** The turn ended with a `done` event and no terminal `error` event. */
  completedSuccessfully: boolean;
  finishReason: FinishReason | null;
  errorCategory: ProviderErrorCategory | null;
}

export type CallRejection =
  | 'no-terminal-success'
  | 'length-truncation'
  | 'duplicate-id'
  | 'missing-id'
  | 'unknown-name'
  | 'invalid-json'
  | 'schema-invalid';

export interface ToolCallAuthorization {
  index: number;
  id: string;
  name: string;
  authorized: boolean;
  rejection: CallRejection | null;
  detail: string | null;
}

/**
 * Finish reasons that authorize execution. 'stop' is qualified explicitly:
 * some providers report complete tool calls with stop, so both are accepted —
 * everything else (length, other, unresolved, absent) rejects.
 */
const AUTHORIZING_FINISH_REASONS: ReadonlySet<FinishReason> = new Set(['tool_calls', 'stop']);

/**
 * Execution gate for assembled tool-call candidates (brief §6, review finding 1).
 *
 * A `tool_call_complete` event is an ASSEMBLED CANDIDATE, not an authorization.
 * Nothing may be dispatched to the executor until the entire generation has
 * passed the completion gate (successful terminal outcome, no length/abort/
 * error/unresolved finish) and every call has passed identity checks (allowed
 * name, unique IDs) and strict schema validation against the one tool.
 */
export function authorizeToolCalls<T>(
  contract: ToolContract<T>,
  terminal: TurnTerminalOutcome,
  calls: readonly ToolCall[],
): ToolCallAuthorization[] {
  const terminalRejection: CallRejection | null = (() => {
    if (terminal.errorCategory !== null) return 'no-terminal-success';
    if (!terminal.completedSuccessfully) return 'no-terminal-success';
    if (terminal.finishReason === null) return 'no-terminal-success';
    if (terminal.finishReason === 'length') return 'length-truncation';
    if (!AUTHORIZING_FINISH_REASONS.has(terminal.finishReason)) return 'no-terminal-success';
    return null;
  })();

  const idCounts = new Map<string, number>();
  for (const call of calls) {
    if (call.id.length > 0) idCounts.set(call.id, (idCounts.get(call.id) ?? 0) + 1);
  }

  return calls.map((call) => {
    const reject = (rejection: CallRejection, detail: string): ToolCallAuthorization => ({
      index: call.id.length > 0 ? calls.indexOf(call) : -1,
      id: call.id,
      name: call.name,
      authorized: false,
      rejection,
      detail,
    });

    if (terminalRejection !== null) {
      return reject(
        terminalRejection,
        terminal.errorCategory !== null
          ? `turn ended with a terminal error (${terminal.errorCategory})`
          : terminal.finishReason === 'length'
            ? 'generation was truncated (finish_reason length); its argument bytes are not authoritative'
            : `turn did not complete successfully (finishReason=${String(terminal.finishReason)})`,
      );
    }
    if (call.id.length === 0) return reject('missing-id', 'assembled call has no ID; results could not be routed');
    if ((idCounts.get(call.id) ?? 0) > 1) {
      return reject('duplicate-id', `call ID "${call.id}" appears more than once in this turn; routing is ambiguous`);
    }
    if (call.name !== contract.definition.name) {
      return reject('unknown-name', `tool name "${call.name}" is not the one allowed tool "${contract.definition.name}"`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(call.argumentsJson);
    } catch {
      return reject('invalid-json', 'arguments are not valid JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return reject('invalid-json', 'arguments must be a JSON object (arrays and scalars are rejected)');
    }
    const parsedSchema = contract.argsSchema.safeParse(parsed);
    if (!parsedSchema.success) {
      const issues = parsedSchema.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return reject('schema-invalid', `arguments failed the strict tool schema: ${issues}`);
    }
    return {
      index: calls.indexOf(call),
      id: call.id,
      name: call.name,
      authorized: true,
      rejection: null,
      detail: null,
    };
  });
}
