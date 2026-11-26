import { z } from 'zod';
import { WEB_SEARCH_TOOL_CONTRACT } from '../shared/web-search-tool.ts';
import { GeminiOpenAITransport, type GeminiOpenAIProfile } from './gemini-openai.ts';
import { authorizeToolCalls, type TurnTerminalOutcome } from './execution-gate.ts';
import { getAllowedModelEntry } from './model-allowlist.ts';
import type {
  AssistantMessage,
  CanonicalMessage,
  ProviderEvent,
  TokenUsage,
  ToolResultMessage,
  TurnRequest,
} from './types.ts';

export interface ProbeStepResult {
  step: string;
  status: 'pass' | 'fail' | 'skipped';
  detail: string;
  observed: Record<string, unknown>;
  durationMs: number | null;
}

/**
 * Opaque-state characterization (review finding 2). Absence of observation is
 * NOT proof that provider state is unnecessary — 'no-state-observed' is a
 * recorded observation with an explicit caveat, never a green light.
 */
export type ProbeStateOutcome =
  | 'observed-and-replayed'
  | 'observed-replay-failed'
  | 'replay-unsupported'
  | 'no-state-observed'
  | 'inconclusive';

export interface ProbeReport {
  startedAtUtc: string;
  provider: string;
  model: string;
  allowlistStatus: string;
  allowlistSourceUrl: string;
  /** Model HTTP requests actually dispatched by this probe run. */
  requestsMade: number;
  /** Upper bound (see PROBE_MAX_REQUESTS). */
  maxRequests: number;
  steps: ProbeStepResult[];
  passed: boolean;
}

/**
 * Request budget: 1 (text streaming) + up to 3 (tool round trip: phase A, an
 * optional retry ONLY when the failure implicates tool_choice, continuation)
 * + 2 (multiple calls + continuation) + 0 (opaque-state step performs no
 * requests) + 1 (structured output) = 7.
 */
export const PROBE_MAX_REQUESTS = 7;

export function probePrerequisites(config: { keys: { gemini: boolean } }): string | null {
  if (!config.keys.gemini) {
    return (
      'The capability probe is opt-in and requires GEMINI_API_KEY. Create a free key ' +
      '(see .env.example and README.md), put it in .env — never commit it — and rerun: npm run probe'
    );
  }
  return null;
}

const STEP_TIMEOUT_MS = 45_000;

interface CollectedTurn {
  text: string;
  toolCalls: Array<{
    index: number;
    id: string;
    name: string;
    argumentsJson: string;
    providerState?: { thoughtSignature?: string };
  }>;
  argumentDeltaCount: number;
  toolCallCount: number;
  usage: TokenUsage | null;
  rateLimitSeen: boolean;
  done: Extract<ProviderEvent, { type: 'done' }> | null;
  error: Extract<ProviderEvent, { type: 'error' }> | null;
}

async function collectTurn(
  transport: GeminiOpenAITransport,
  request: TurnRequest,
): Promise<CollectedTurn> {
  const turn: CollectedTurn = {
    text: '',
    toolCalls: [],
    argumentDeltaCount: 0,
    toolCallCount: 0,
    usage: null,
    rateLimitSeen: false,
    done: null,
    error: null,
  };
  for await (const event of transport.streamTurn(request)) {
    switch (event.type) {
      case 'text_delta':
        turn.text += event.text;
        break;
      case 'tool_call_delta':
        if (event.argumentsDelta.length > 0) turn.argumentDeltaCount += 1;
        break;
      case 'tool_call_complete':
        turn.toolCallCount += 1;
        turn.toolCalls.push({
          index: event.index,
          id: event.id,
          name: event.name,
          argumentsJson: event.argumentsJson,
      ...(event.providerState !== undefined ? { providerState: event.providerState } : {}),
        });
        break;
      case 'usage':
        turn.usage = event.usage;
        break;
      case 'rate_limit':
        turn.rateLimitSeen = true;
        break;
      case 'done':
        turn.done = event;
        break;
      case 'error':
        turn.error = event;
        break;
    }
  }
  return turn;
}

/**
 * Records opaque-state FIELD NAMES only (a generic walker over the choice
 * subtree, skipping value-bearing keys). Values — content, arguments, opaque
 * blobs — are never retained or logged.
 */
function opaqueFieldCollector(names: Set<string>): (chunk: unknown) => void {
  const VALUE_KEYS = new Set(['content', 'arguments', 'role', 'finish_reason', 'index', 'reasoning_content']);
  const visit = (value: unknown, path: string): void => {
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (VALUE_KEYS.has(key)) continue;
      names.add(`${path}${key}`);
      visit(child, `${path}${key}.`);
    }
  };
  return (chunk) => {
    const record = chunk as { choices?: Array<Record<string, unknown>> };
    const choice = record.choices?.[0];
    if (choice !== undefined) visit(choice, 'choice.');
  };
}

const PROBE_SYSTEM: CanonicalMessage = {
  role: 'system',
  content: 'You are a capability probe for a research agent. Follow instructions exactly.',
};

const TOOL_SYSTEM: CanonicalMessage = {
  role: 'system',
  content:
    'You have a web_search tool. Use it whenever the user asks you to look something up. Make the requested number of separate web_search calls.',
};

const PROBE_ANSWER_SCHEMA = z.object({
  answer: z.string(),
  confidence: z.enum(['low', 'medium', 'high']),
});

/**
 * Opt-in live probe of the primary provider transport (brief §5, corrected per
 * the Slice 2 review). Consumes model quota when run; never runs
 * automatically; never prints credentials, raw opaque state, or content values.
 * Uses fixture tool results — no live web search occurs.
 *
 * Tool steps pass ONLY through the execution gate: a successful terminal
 * outcome and strict schema validation of every call. Continuations reuse the
 * exact original user turn (no appended user message) with one matching
 * fixture result per authorized call and tools disabled, matching the
 * intended application flow.
 */
export async function runCapabilityProbe(
  profile: GeminiOpenAIProfile,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<ProbeReport> {
  const steps: ProbeStepResult[] = [];
  const entry = getAllowedModelEntry('gemini', profile.model);
  let requestsMade = 0;

  const countingFetchImpl: typeof fetch = ((input: unknown, init?: RequestInit) => {
    requestsMade += 1;
    const target = options.fetchImpl ?? fetch;
    return target(input as Parameters<typeof fetch>[0], init);
  }) as unknown as typeof fetch;

  const newTransport = (onRawChunk?: (chunk: unknown) => void): GeminiOpenAITransport =>
    new GeminiOpenAITransport(profile, { fetchImpl: countingFetchImpl, onRawChunk });

  const run = async (
    step: string,
    fn: (signal: AbortSignal) => Promise<{
      status?: 'pass' | 'fail' | 'skipped';
      detail: string;
      observed: Record<string, unknown>;
    }>,
  ): Promise<void> => {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STEP_TIMEOUT_MS);
    // The caller-supplied outer signal participates in every step.
    const signal = options.signal !== undefined ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    try {
      const result = await fn(signal);
      steps.push({
        step,
        status: result.status ?? 'pass',
        detail: result.detail,
        observed: result.observed,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({
        step,
        status: 'fail',
        detail: `Unhandled probe error: ${message}`,
        observed: {},
        durationMs: Date.now() - startedAt,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  // Step 1: text streaming, finish reason, usage.
  await run('text-streaming', async (signal) => {
    const opaqueNames = new Set<string>();
    const turn = await collectTurn(newTransport(opaqueFieldCollector(opaqueNames)), {
      messages: [PROBE_SYSTEM, { role: 'user', content: 'Reply with exactly: probe-ok' }],
      tool: null,
      outputMode: { kind: 'text' },
      maxOutputTokens: 64,
      signal,
    });
    if (turn.error) {
      return { status: 'fail', detail: `[${turn.error.error.category}] ${turn.error.error.message}`, observed: {} };
    }
    if (turn.done === null) return { status: 'fail', detail: 'Stream ended without a done event', observed: {} };
    const ok = turn.text.includes('probe-ok') && turn.done.finishReason === 'stop';
    return {
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `Streamed text (${turn.text.length} chars), finishReason=${turn.done.finishReason}`
        : `Unexpected outcome: finishReason=${turn.done.finishReason}, text=${turn.text.slice(0, 120)}`,
      observed: {
        finishReason: turn.done.finishReason,
        usageSupplied: turn.usage !== null,
        usage: turn.usage,
        rateLimitHeadersSeen: turn.rateLimitSeen,
        opaqueFieldNames: [...opaqueNames],
      },
    };
  });

  // Shared tool round trip used by steps 2 and 3.
  interface RoundTripState {
    messageSignature: string | null;
    perCallSignatureCount: number;
    phaseACompleted: boolean;
    phaseBSucceeded: boolean;
    phaseBErrorCategory: string | null;
    phaseBErrorMessage: string | null;
  }

  const roundTrip = async (
    signal: AbortSignal,
    userPrompt: string,
    expectedMinimumCalls: number,
  ): Promise<{ ok: boolean; detail: string; observed: Record<string, unknown>; state: RoundTripState }> => {
    const originalMessages: CanonicalMessage[] = [TOOL_SYSTEM, { role: 'user', content: userPrompt }];
    const blankState: RoundTripState = {
      messageSignature: null,
      perCallSignatureCount: 0,
      phaseACompleted: false,
      phaseBSucceeded: false,
      phaseBErrorCategory: null,
      phaseBErrorMessage: null,
    };

    // Phase A: force the tool where supported.
    const forcedRequest: TurnRequest = {
      messages: originalMessages,
      tool: WEB_SEARCH_TOOL_CONTRACT.definition,
      toolChoice: { name: WEB_SEARCH_TOOL_CONTRACT.definition.name },
      outputMode: { kind: 'text' },
      maxOutputTokens: 512,
      signal,
    };
    const opaqueNames = new Set<string>();
    let phaseA = await collectTurn(newTransport(opaqueFieldCollector(opaqueNames)), forcedRequest);
    let forcedChoiceRejected = false;
    let originalError: string | null = null;
    if (
      phaseA.error?.error.category === 'invalid-request' &&
      /tool[_ ]?choice|tool_config/i.test(phaseA.error.error.message)
    ) {
      // Retry ONLY when the failure implicates tool_choice; otherwise the
      // original failure is preserved below.
      forcedChoiceRejected = true;
      originalError = phaseA.error.error.message;
      phaseA = await collectTurn(newTransport(opaqueFieldCollector(opaqueNames)), {
        ...forcedRequest,
        toolChoice: 'auto',
      });
    }

    if (phaseA.error !== null) {
      return {
        ok: false,
        detail: `phase A: [${phaseA.error.error.category}] ${phaseA.error.error.message}`,
        observed: {
          forcedChoiceRejected,
          originalError: phaseA.error.error.message,
          originalCategory: phaseA.error.error.category,
        },
        state: { ...blankState },
      };
    }

    // Completion gate + strict schema validation: candidates are not authorizations.
    const terminal: TurnTerminalOutcome = {
      completedSuccessfully: phaseA.done !== null,
      finishReason: phaseA.done?.finishReason ?? null,
      errorCategory: null,
    };
    const authorizations = authorizeToolCalls(WEB_SEARCH_TOOL_CONTRACT, terminal, phaseA.toolCalls);
    const authorizedCalls = phaseA.toolCalls.filter((_, index) => authorizations[index]?.authorized === true);
    const rejected = authorizations
      .filter((authorization) => !authorization.authorized)
      .map((authorization) => ({ id: authorization.id, rejection: authorization.rejection, detail: authorization.detail }));

    if (
      terminal.finishReason === null ||
      (terminal.finishReason !== 'tool_calls' && terminal.finishReason !== 'stop')
    ) {
      return {
        ok: false,
        detail: `phase A did not pass the completion gate (finishReason=${String(terminal.finishReason)})`,
        observed: { finishReason: terminal.finishReason, rejected, forcedChoiceRejected },
        state: { ...blankState },
      };
    }
    // Whole-batch policy: ANY rejected candidate fails the step before
    // continuation. Never execute a valid subset of a rejected batch.
    if (rejected.length > 0) {
      return {
        ok: false,
        detail: `phase A batch rejected: ${rejected.length} candidate(s) failed the execution gate; zero searches dispatched and no continuation`,
        observed: {
          rejected,
          authorizedCount: 0,
          gateAuthorizedCount: authorizedCalls.length,
          finishReason: terminal.finishReason,
          forcedChoiceRejected,
        },
        state: { ...blankState, phaseACompleted: true },
      };
    }
    if (authorizedCalls.length < expectedMinimumCalls) {
      return {
        ok: false,
        detail: `phase A produced ${authorizedCalls.length} authorized call(s); expected at least ${expectedMinimumCalls}`,
        observed: { authorizedCount: authorizedCalls.length, rejected, forcedChoiceRejected },
        state: { ...blankState, phaseACompleted: true },
      };
    }

    // Phase B: continue the SAME original user turn — no new user message —
    // with one matching fixture result per authorized call, tools disabled.
    const messageSignature = phaseA.done?.providerState?.thoughtSignature ?? null;
    const assistantTurn: AssistantMessage = {
      role: 'assistant',
      ...(phaseA.text.length > 0 ? { content: phaseA.text } : {}),
      toolCalls: authorizedCalls.map((call) => ({
        id: call.id,
        name: call.name,
        argumentsJson: call.argumentsJson,
        ...(call.providerState?.thoughtSignature !== undefined
          ? { providerState: call.providerState }
          : {}),
      })),
      ...(messageSignature !== null ? { providerState: { thoughtSignature: messageSignature } } : {}),
    };
    const fixtureResults: ToolResultMessage[] = authorizedCalls.map((call, index) => ({
      role: 'tool_result',
      toolCallId: call.id,
      toolName: call.name,
      content: `{"results":[],"probe_call_index":${index},"note":"capability-probe fixture result; no live web search was executed"}`,
    }));
    const phaseB = await collectTurn(newTransport(), {
      messages: [...originalMessages, assistantTurn, ...fixtureResults],
      tool: null,
      outputMode: { kind: 'text' },
      maxOutputTokens: 512,
      signal,
    });
    const phaseBSucceeded =
      phaseB.error === null && phaseB.done !== null && phaseB.done.finishReason === 'stop' && phaseB.text.trim().length > 0;
    const perCallSignatureCount = authorizedCalls.filter(
      (call) => call.providerState?.thoughtSignature !== undefined,
    ).length;
    return {
      ok: phaseBSucceeded,
      detail: phaseBSucceeded
        ? `${authorizedCalls.length} authorized call(s) passed the completion gate and schema validation; continuation with ${fixtureResults.length} matching fixture result(s) and tools disabled succeeded (${phaseB.text.length} chars)`
        : `continuation failed${phaseB.error !== null ? `: [${phaseB.error.error.category}] ${phaseB.error.error.message}` : ` (finishReason=${String(phaseB.done?.finishReason ?? 'none')})`}`,
      observed: {
        forcedChoiceRejected,
        originalError,
        authorizedCount: authorizedCalls.length,
        rejected,
        callCount: phaseA.toolCalls.length,
        argumentDeltaCount: phaseA.argumentDeltaCount,
        fragmentedArgumentsObserved: phaseA.toolCallCount > 0 && phaseA.argumentDeltaCount > phaseA.toolCallCount,
        phaseBFinishReason: phaseB.done?.finishReason ?? null,
        phaseBTextChars: phaseB.text.length,
        continuationSucceeded: phaseBSucceeded,
        opaqueFieldNames: [...opaqueNames],
      },
      state: {
        messageSignature,
        perCallSignatureCount,
        phaseACompleted: true,
        phaseBSucceeded,
        phaseBErrorCategory: phaseB.error?.error.category ?? null,
        phaseBErrorMessage: phaseB.error?.error.message ?? null,
      },
    };
  };

  // Step 2: complete tool call(s) and the real continuation on the same turn.
  let roundTripState: RoundTripState | null = null;
  await run('tool-round-trip', async (signal) => {
    const result = await roundTrip(
      signal,
      'Use web_search to look up who the current UN Secretary-General is, then answer briefly.',
      1,
    );
    roundTripState = result.state;
    return { status: result.ok ? 'pass' : 'fail', detail: result.detail, observed: result.observed };
  });

  // Step 3: multiple calls to the same tool, exercised through matching
  // results and a continuation — not just counting generation output.
  await run('multiple-tool-calls', async (signal) => {
    const result = await roundTrip(
      signal,
      'In a single turn, make two separate web_search calls: one with query "alpha topic" and one with query "beta topic".',
      2,
    );
    if (result.state.phaseACompleted) {
      // Enrich the shared state with the multiple-call observations.
      roundTripState = roundTripState === null
        ? result.state
        : {
            ...roundTripState,
            messageSignature: roundTripState.messageSignature ?? result.state.messageSignature,
            perCallSignatureCount: Math.max(roundTripState.perCallSignatureCount, result.state.perCallSignatureCount),
            phaseBSucceeded: roundTripState.phaseBSucceeded || result.state.phaseBSucceeded,
          };
    }
    return { status: result.ok ? 'pass' : 'fail', detail: result.detail, observed: result.observed };
  });

  // Step 4: opaque provider state characterization (no requests).
  await run('opaque-state', async () => {
    if (roundTripState === null || !roundTripState.phaseACompleted) {
      return {
        status: 'skipped',
        detail: 'tool steps did not complete; opaque-state characterization is inconclusive',
        observed: { outcome: 'inconclusive' as ProbeStateOutcome },
      };
    }
    const observed = roundTripState.messageSignature !== null || roundTripState.perCallSignatureCount > 0;
    if (!observed) {
      return {
        status: 'pass',
        detail:
          'No opaque provider state fields were observed in the tool turns. This does not establish that ' +
          'provider state is unnecessary: whether the real endpoint requires signatures stays unknown ' +
          'until it is observed or documented for the exact model in use.',
        observed: {
          outcome: 'no-state-observed' as ProbeStateOutcome,
          messageSignatureObserved: false,
          perCallSignatureCount: 0,
          replayVerified: false,
        },
      };
    }
    if (roundTripState.phaseBSucceeded) {
      return {
        status: 'pass',
        detail: 'Captured provider state (message-level and/or per-call) was replayed at its original wire location and the continuation succeeded',
        observed: {
          outcome: 'observed-and-replayed' as ProbeStateOutcome,
          messageSignatureObserved: roundTripState.messageSignature !== null,
          perCallSignatureCount: roundTripState.perCallSignatureCount,
          replayVerified: true,
        },
      };
    }
    const replayRejected =
      roundTripState.phaseBErrorCategory === 'invalid-request' &&
      /thought|signature|state|extra_content/i.test(roundTripState.phaseBErrorMessage ?? '');
    return {
      status: 'fail',
      detail: replayRejected
        ? `The provider rejected the replayed state: ${roundTripState.phaseBErrorMessage}`
        : `State was observed but the continuation failed (${roundTripState.phaseBErrorCategory ?? 'unknown'}): replay not verified`,
      observed: {
        outcome: (replayRejected ? 'replay-unsupported' : 'observed-replay-failed') as ProbeStateOutcome,
        messageSignatureObserved: roundTripState.messageSignature !== null,
        perCallSignatureCount: roundTripState.perCallSignatureCount,
        replayVerified: false,
      },
    };
  });

  // Step 5: tool-free synthesis via the structured response mode.
  await run('structured-output', async (signal) => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['answer', 'confidence'],
      properties: {
        answer: { type: 'string' },
        confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
      },
    };
    const turn = await collectTurn(newTransport(), {
      messages: [
        { role: 'user', content: 'Return a JSON object with answer "probe-ok" and confidence "high".' },
      ],
      tool: null,
      outputMode: { kind: 'structured', name: 'probe_answer', schema, strict: true },
      maxOutputTokens: 200,
      signal,
    });
    if (turn.error !== null) {
      return {
        status: 'fail',
        detail: `[${turn.error.error.category}] ${turn.error.error.message}`,
        observed: { responseFormatRejected: turn.error.error.category === 'invalid-request' },
      };
    }
    if (turn.done === null) return { status: 'fail', detail: 'Stream ended without a done event', observed: {} };
    if (turn.done.finishReason !== 'stop') {
      return {
        status: 'fail',
        detail: `Structured output did not complete successfully (finishReason=${turn.done.finishReason})`,
        observed: { finishReason: turn.done.finishReason },
      };
    }
    const text = turn.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'fail', detail: `Structured output was not valid JSON: ${text.slice(0, 120)}`, observed: {} };
    }
    const result = PROBE_ANSWER_SCHEMA.safeParse(parsed);
    return result.success
      ? {
          status: 'pass',
          detail: 'Structured response arrived as valid JSON matching the probe schema',
          observed: { jsonValid: true, schemaValid: true, finishReason: turn.done.finishReason },
        }
      : {
          status: 'fail',
          detail: 'JSON arrived but did not match the probe schema',
          observed: { jsonValid: true, schemaValid: false },
        };
  });

  const passed = steps.every((step) => step.status === 'pass');
  return {
    startedAtUtc: new Date().toISOString(),
    provider: 'gemini',
    model: profile.model,
    allowlistStatus: entry?.verification.status ?? 'unknown',
    allowlistSourceUrl: entry?.verification.sourceUrl ?? '',
    requestsMade,
    maxRequests: PROBE_MAX_REQUESTS,
    steps,
    passed,
  };
}
