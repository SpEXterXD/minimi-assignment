import { describe, expect, it } from 'vitest';
import {
  authorizeToolCalls,
  type ToolCallAuthorization,
  type TurnTerminalOutcome,
} from '../../src/providers/execution-gate.ts';
import { WEB_SEARCH_TOOL_CONTRACT } from '../../src/shared/web-search-tool.ts';
import type { ToolCall } from '../../src/providers/types.ts';

const OK_TERMINAL: TurnTerminalOutcome = {
  completedSuccessfully: true,
  finishReason: 'tool_calls',
  errorCategory: null,
};

const VALID_ARGS = JSON.stringify({ queries: [{ query: 'postgres hosting prices' }] });

function call(overrides: Partial<ToolCall> = {}): ToolCall {
  return { id: 'c1', name: 'web_search', argumentsJson: VALID_ARGS, ...overrides };
}

function auth(calls: ToolCall[], terminal: TurnTerminalOutcome = OK_TERMINAL): ToolCallAuthorization[] {
  return authorizeToolCalls(WEB_SEARCH_TOOL_CONTRACT, terminal, calls);
}

describe('execution gate: assembled candidate vs executable call (review finding 1)', () => {
  it('rejects valid JSON arguments when the generation was truncated (finish_reason length)', () => {
    const result = auth([call()], {
      completedSuccessfully: true,
      finishReason: 'length',
      errorCategory: null,
    });
    expect(result[0]?.authorized).toBe(false);
    expect(result[0]?.rejection).toBe('length-truncation');
  });

  it('rejects all calls after a terminal error (including late errors after candidates arrived)', () => {
    const result = auth([call()], {
      completedSuccessfully: false,
      finishReason: 'tool_calls',
      errorCategory: 'aborted',
    });
    expect(result[0]?.authorized).toBe(false);
    expect(result[0]?.rejection).toBe('no-terminal-success');
  });

  it('rejects unresolved completions (DONE-only stream) instead of assuming success', () => {
    for (const finishReason of ['unresolved', 'other', null] as const) {
      const result = auth([call()], {
        completedSuccessfully: true,
        finishReason,
        errorCategory: null,
      });
      expect(result[0]?.authorized, `finishReason=${String(finishReason)}`).toBe(false);
      expect(result[0]?.rejection, `finishReason=${String(finishReason)}`).toBe('no-terminal-success');
    }
  });

  it('authorizes well-formed calls under successful terminal states (tool_calls and stop, qualified explicitly)', () => {
    for (const finishReason of ['tool_calls', 'stop'] as const) {
      const result = auth([call()], {
        completedSuccessfully: true,
        finishReason,
        errorCategory: null,
      });
      expect(result[0]?.authorized, `finishReason=${finishReason}`).toBe(true);
      expect(result[0]?.rejection).toBeNull();
    }
  });

  it('requires the allowed tool name (unknown names never execute)', () => {
    const result = auth([call({ name: 'unexpected_tool', argumentsJson: '[]' })]);
    expect(result[0]?.authorized).toBe(false);
    expect(result[0]?.rejection).toBe('unknown-name');
  });

  it('rejects non-object arguments: arrays, scalars and null', () => {
    for (const argumentsJson of ['[]', 'null', '123', '"text"']) {
      const result = auth([call({ argumentsJson })]);
      expect(result[0]?.authorized, `args=${argumentsJson}`).toBe(false);
      expect(result[0]?.rejection, `args=${argumentsJson}`).toBe('invalid-json');
    }
  });

  it('rejects schema-invalid arguments: extra fields and invalid query bounds', () => {
    const cases: Array<[string, string]> = [
      ['extra top-level field', JSON.stringify({ queries: [{ query: 'x' }], evil: 'inject' })],
      ['extra item field', JSON.stringify({ queries: [{ query: 'x', stolen: 'data' }] })],
      ['too many queries', JSON.stringify({ queries: Array.from({ length: 13 }, (_, i) => ({ query: `q${i}` })) })],
      ['empty query', JSON.stringify({ queries: [{ query: '' }] })],
      ['overlong query', JSON.stringify({ queries: [{ query: 'q'.repeat(401) }] })],
      ['missing queries', JSON.stringify({})],
      ['bad timeRange', JSON.stringify({ queries: [{ query: 'x', timeRange: 'decade' }] })],
    ];
    for (const [label, args] of cases) {
      const result = auth([call({ argumentsJson: args })]);
      expect(result[0]?.authorized, label).toBe(false);
      expect(result[0]?.rejection, label).toBe('schema-invalid');
      expect(result[0]?.detail, label).toBeTruthy();
    }
  });

  it('rejects calls with duplicate IDs across the turn (ambiguous routing voids the group)', () => {
    const result = auth([call({ id: 'dup' }), call({ id: 'dup', argumentsJson: JSON.stringify({ queries: [{ query: 'other' }] }) })]);
    expect(result[0]?.authorized).toBe(false);
    expect(result[0]?.rejection).toBe('duplicate-id');
    expect(result[1]?.authorized).toBe(false);
    expect(result[1]?.rejection).toBe('duplicate-id');
  });

  it('rejects calls with missing IDs', () => {
    const result = auth([call({ id: '' })]);
    expect(result[0]?.rejection).toBe('missing-id');
  });

  it('authorizes distinct well-formed calls together', () => {
    const result = auth([
      call({ id: 'a', argumentsJson: JSON.stringify({ queries: [{ query: 'alpha' }] }) }),
      call({ id: 'b', argumentsJson: JSON.stringify({ queries: [{ query: 'beta', timeRange: 'week' }] }) }),
    ]);
    expect(result.map((r) => r.authorized)).toEqual([true, true]);
  });
});
