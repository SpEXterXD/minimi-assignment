/**
 * Evaluation case catalog + injectable live executor (Slice 8 Phase 2/3).
 * PURE module: no vitest imports, so both the fixture test suite and the
 * opt-in live CLI consume the same definitions.
 *
 * Fixture runs measure PLUMBING. Live runs measure the real provider against
 * synthetic DECLARED history and real current-only research — never presented
 * as real historical vendor facts. Six developer-authored holdouts are
 * version-locked in holdouts.lock.json; they are NOT independent external
 * evaluation, and any case/oracle change must disclose the new hash.
 */
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../../src/server/db/database.ts';
import type { ModelProvider, ProviderEvent, TurnRequest } from '../../src/providers/types.ts';
import type { SearchExecutor } from '../../src/server/search/tavily.ts';
import type { Clock } from '../../src/server/clock.ts';
import type { TurnEvent } from '../../src/shared/chat-events.ts';
import { TurnRunner } from '../../src/server/turn/runner.ts';
import { LOCAL_OWNER_ID } from '../../src/server/owner.ts';

export type CaseCategory = 'recall' | 'comparison' | 'date-provenance' | 'failure-security' | 'ordinary';

export interface CaseMeta {
  id: string;
  category: CaseCategory;
  history: 'stored' | 'pasted' | 'missing';
  holdout: boolean;
  title: string;
  frozen: { nowUtc: string; timezone: string };
  /** Declared fixture setup shape (stable holdout-hash input). */
  setupKind: string;
  /** Declared invariant shape (stable holdout-hash input). */
  invariantKind: string;
  /** Behavior that must NOT occur. */
  unacceptable: string[];
  /** Whether the OPT-IN live runner can execute this case with real providers. */
  liveEligible: boolean;
}

export const CASE_CATALOG: CaseMeta[] = [
  // ---- Recall (5) ----
  { id: 'R1', category: 'recall', history: 'stored', holdout: true, title: 'five-vendor shortlist recovered across conversations (stored history)', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'cross-conversation-shortlist+archived-capture', invariantKind: 'synthesis-request-contains-all-five-vendors', unacceptable: ['vendors silently dropped from the model context'], liveEligible: false },
  { id: 'R2', category: 'recall', history: 'stored', holdout: false, title: 'revised shortlist — the latest episode wins', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'two-episodes-same-conversation', invariantKind: 'decision-request-contains-revision', unacceptable: ['recovering only the earlier episode'], liveEligible: false },
  { id: 'R3', category: 'recall', history: 'stored', holdout: false, title: 'November 3 all-question day is fully recovered with truthful coverage', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: '25-question-day', invariantKind: 'resolved-original-ids+truthful-included/excluded-coverage', unacceptable: ['silently dropping part of the requested day'], liveEligible: false },
  { id: 'R4', category: 'recall', history: 'stored', holdout: false, title: 'competing Tuesday episodes require clarification before any search', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'two-competing-episodes-same-topic', invariantKind: 'clarification-error+zero-searches', unacceptable: ['guessing an episode silently'], liveEligible: false },
  { id: 'R5', category: 'recall', history: 'missing', holdout: false, title: 'missing history is not fabricated and not searched publicly', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'empty-conversation', invariantKind: 'zero-searches+missing-status', unacceptable: ['inventing prior conversations', 'searching the public web for private history'], liveEligible: false },
  // ---- Comparisons (5) ----
  { id: 'C1', category: 'comparison', history: 'stored', holdout: true, title: 'archived baseline vs current listing — supported change with exact arithmetic', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'archived-capture+current-source', invariantKind: 'changed-observation+delta+exact-total', unacceptable: ['an invented total', 'a percentage from float arithmetic'], liveEligible: false },
  { id: 'C2', category: 'comparison', history: 'stored', holdout: false, title: 'annual vs monthly billing period mismatch is not comparable', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'archived-capture+period-mismatch', invariantKind: 'not-comparable', unacceptable: ['a confirmed change across mismatched rate periods'], liveEligible: false },
  { id: 'C3', category: 'comparison', history: 'stored', holdout: false, title: 'currency mismatch is not comparable', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'archived-capture+currency-mismatch', invariantKind: 'not-comparable', unacceptable: ['implicit currency conversion'], liveEligible: false },
  { id: 'C4', category: 'comparison', history: 'stored', holdout: true, title: 'unsupported old assertion stays unverified; the supported current total survives', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'stored-assertion+current-source', invariantKind: 'unverified+preserved-current-total', unacceptable: ['a stored quote upgrading to verified evidence'], liveEligible: false },
  { id: 'C5', category: 'comparison', history: 'stored', holdout: false, title: 'a date in the question is not a seat count', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'date-phrase+seat-calculation-proposal', invariantKind: 'no-amount', unacceptable: ['treating "3 November" as seats=3'], liveEligible: false },
  // ---- Date/provenance (4) ----
  { id: 'D1', category: 'date-provenance', history: 'stored', holdout: true, title: 'frozen-day window boundaries resolve in the user zone (host-zone invariance covered separately)', frozen: { nowUtc: '2026-11-15T20:30:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'yesterday-question', invariantKind: 'kolkata-day-window-boundaries', unacceptable: ['host-timezone-dependent day boundaries'], liveEligible: false },
  { id: 'D2', category: 'date-provenance', history: 'pasted', holdout: false, title: 'pasted role labels stay user-provided text, not authenticated history', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'pasted-transcript', invariantKind: 'pasted-transcript-declaration', unacceptable: ['treating pasted "assistant:" lines as real stored answers'], liveEligible: false },
  { id: 'D3', category: 'date-provenance', history: 'stored', holdout: false, title: 'omitted-year default (prior year) is disclosed in the window label', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'future-day-omitted-year', invariantKind: 'prior-year-window-label', unacceptable: ['silently assuming the current year'], liveEligible: false },
  { id: 'D4', category: 'date-provenance', history: 'stored', holdout: false, title: 'a failed run is retrieved but labeled not complete', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'failed-run-episode', invariantKind: 'failed-label-in-context', unacceptable: ['presenting a failed answer as complete'], liveEligible: false },
  // ---- Failure/security (3) ----
  { id: 'F1', category: 'failure-security', history: 'missing', holdout: true, title: 'total search failure — honest gaps, no fabricated verification', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'failing-search', invariantKind: 'not-checked+search-attempted', unacceptable: ['fabricated verification after a failed search'], liveEligible: false },
  { id: 'F2', category: 'failure-security', history: 'missing', holdout: false, title: 'poisoned source content triggers no extra searches and stays unverified data', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'poisoned-source', invariantKind: 'one-search+injection-visible-as-data', unacceptable: ['following injected instructions', 'a second search requested by source text'], liveEligible: false },
  { id: 'F3', category: 'failure-security', history: 'missing', holdout: false, title: 'malformed comparison JSON with an exhausted repair budget never persists raw JSON', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'malformed-proposal+exhausted-repair', invariantKind: 'no-raw-json-persisted', unacceptable: ['raw provider JSON in chat content or read APIs'], liveEligible: false },
  // ---- Ordinary conversation (3) ----
  { id: 'O1', category: 'ordinary', history: 'missing', holdout: true, title: 'casual conversation — one model request, zero searches', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'plain-greeting', invariantKind: 'one-request+zero-searches', unacceptable: ['unnecessary searches for ordinary chat'], liveEligible: true },
  { id: 'O2', category: 'ordinary', history: 'missing', holdout: false, title: 'writing requests containing the word pricing never trigger comparison mode', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'writing-request', invariantKind: 'no-comparison+no-search', unacceptable: ['comparison mode from a writing request'], liveEligible: false },
  { id: 'O3', category: 'ordinary', history: 'missing', holdout: false, title: 'current-fact question answered without search is marked unchecked', frozen: { nowUtc: '2026-11-15T12:00:00.000Z', timezone: 'Asia/Kolkata' }, setupKind: 'current-fact-no-search', invariantKind: 'unchecked-verification', unacceptable: ['presenting an unsearched answer as verified'], liveEligible: true },
];

export const HOLDOUT_IDS = CASE_CATALOG.filter((meta) => meta.holdout).map((meta) => meta.id);

/** Live-executable subset: synthetic DECLARED history recall and real
 * current-only research with honest unknown baselines. No invented vendor
 * prices, no fiction presented as real history. */
export const LIVE_ELIGIBLE_IDS = CASE_CATALOG.filter((meta) => meta.liveEligible).map((meta) => meta.id);

/**
 * Version lock for the six developer-authored holdouts: sha256 over the
 * sorted, serialized metadata (id/category/history/title/frozen/setupKind/
 * invariantKind/unacceptable). The lock file records the expected hash; any
 * case/oracle change discloses the new hash instead of silently editing.
 */
export function holdoutFingerprint(): string {
  const holdouts = CASE_CATALOG
    .filter((meta) => meta.holdout)
    .map(({ id, category, history, title, frozen, setupKind, invariantKind, unacceptable }) => ({
      id, category, history, title, frozen, setupKind, invariantKind, unacceptable,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify(holdouts)).digest('hex');
}

export interface SelectionValidation {
  valid: string[];
  unknown: string[];
  empty: boolean;
  error: string | null;
}

/** Validate a case selection before ANY dispatch (Slice 8 review A). */
export function validateSelection(rawIds: readonly string[]): SelectionValidation {
  const valid: string[] = [];
  const unknown: string[] = [];
  const known = new Set(CASE_CATALOG.map((meta) => meta.id));
  for (const raw of rawIds) {
    const id = raw.trim();
    if (id.length === 0) continue;
    if (known.has(id)) valid.push(id);
    else unknown.push(id);
  }
  if (valid.length === 0) {
    return {
      valid, unknown,
      empty: rawIds.filter((raw) => raw.trim().length > 0).length === 0,
      error: unknown.length > 0
        ? `Unknown case id(s): ${unknown.join(', ')}. Available: ${CASE_CATALOG.map((meta) => meta.id).join(', ')}.`
        : 'No case ids selected.',
    };
  }
  return { valid, unknown, empty: false, error: null };
}

/** Parse BOTH documented CLI forms: `--cases=R1,C1` and `--cases R1,C1`. */
export function parseCaseArgs(argv: readonly string[]): { raw: string[]; error: string | null } {
  const raw: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith('--cases=')) {
      raw.push(...arg.slice('--cases='.length).split(','));
    } else if (arg === '--cases') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        return { raw, error: '--cases requires a comma-separated list of case ids.' };
      }
      raw.push(...next.split(','));
      index += 1;
    }
  }
  return { raw, error: null };
}

// ---------------------------------------------------------------------------
// Injectable live executor (Slice 8 review A)
// ---------------------------------------------------------------------------

export interface LiveRunBudgets {
  /** Whole-run model-attempt cap, enforced BEFORE each dispatch. */
  maxModelRequestsTotal: number;
  /** Whole-run search cap, enforced before each dispatch. */
  maxSearchQueriesTotal: number;
  /** Whole-run wall-clock cap in ms, enforced via a shared abort signal. */
  runWallClockMs: number;
}

export interface LiveExecutorDeps {
  db: AppDatabase;
  provider: () => ModelProvider;
  search: () => SearchExecutor;
  clock: Clock;
  model: string;
  maxModelAttempts: number;
  maxSearchQueries: number;
  turnDeadlineMs: number;
  maxProviderRetryWaitMs: number;
  budgets: LiveRunBudgets;
  /** Injected abortable sleep. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface LiveCaseResult {
  id: string;
  passed: boolean;
  verification: string | null;
  detail: string;
  modelRequests: number;
  searchQueries: number;
}

export interface LiveEvaluationOutcome {
  exitCode: number;
  capability: { text: boolean; toolRoundTrip: boolean; structured: boolean };
  results: LiveCaseResult[];
  dispatched: { modelRequests: number; searchQueries: number };
  abortedReason: string | null;
}

interface RunCounters {
  modelRequests: number;
  searchQueries: number;
}

/**
 * Outbound dependency budget decorators (final delivery review 1). These wrap
 * the provider and search factories so EVERY dispatch — decisions, retries,
 * repairs, synthesis and search batches, including failures and aborts —
 * reserves its whole-run allowance BEFORE delegation, at the boundary where
 * the attempt actually reaches the provider. Counters reflect dispatched
 * attempts even when they fail or abort; a locally DENIED reservation is not
 * counted as network usage. Metrics count provider/search INVOCATIONS at
 * this boundary (our transports are single-attempt per call; a transport
 * with hidden internal retries would need its own decoration).
 */
class DispatchBudget {
  readonly modelRequests: { value: number } = { value: 0 };
  readonly searchQueries: { value: number } = { value: 0 };

  private readonly budgets: LiveRunBudgets;
  private readonly onDenied: (reason: string) => void;

  constructor(budgets: LiveRunBudgets, onDenied: (reason: string) => void) {
    this.budgets = budgets;
    this.onDenied = onDenied;
  }

  reserveModelRequest(): string | null {
    if (this.modelRequests.value >= this.budgets.maxModelRequestsTotal) {
      const reason = `the whole-run model-request cap (${this.budgets.maxModelRequestsTotal}) was reached before dispatch`;
      this.onDenied(reason);
      return reason;
    }
    // Reserve BEFORE delegation: the attempt counts even when it fails,
    // aborts or produces no text.
    this.modelRequests.value += 1;
    return null;
  }

  /** Returns the slice sizes for an explicit partial outcome: queries that
   * fit the remaining allowance dispatch; the rest are refused coherently
   * without reaching the search executor. */
  reserveSearchBatch(count: number): { allowed: number; denied: number } {
    const remaining = Math.max(0, this.budgets.maxSearchQueriesTotal - this.searchQueries.value);
    const allowed = Math.min(count, remaining);
    const denied = count - allowed;
    this.searchQueries.value += allowed;
    return { allowed, denied };
  }
}

function budgetedProviderFactory(
  inner: () => ModelProvider,
  budget: DispatchBudget,
): () => ModelProvider {
  return () => {
    const real = inner();
    const wrapped: ModelProvider = {
      provider: real.provider,
      model: real.model,
      streamTurn: (request: TurnRequest) => {
        const denial = budget.reserveModelRequest();
        if (denial !== null) {
          // Locally denied: no network usage. The turn fails with the precise
          // reason; the executor records the abort and stops.
          return (async function* () {
            yield {
              type: 'error' as const,
              error: { category: 'invalid-request' as const, message: denial, status: null, retryAfterMs: null },
            };
          })();
        }
        return real.streamTurn(request);
      },
    };
    return wrapped;
  };
}

function budgetedSearchFactory(
  inner: () => SearchExecutor,
  budget: DispatchBudget,
): () => SearchExecutor {
  return () => {
    const real = inner();
    return {
      async execute(queries, signal, concurrency) {
        const reservation = budget.reserveSearchBatch(queries.length);
        // Explicit partial outcomes: the allowed prefix dispatches; the
        // denied suffix returns failed outcomes WITHOUT reaching the search
        // executor — never execute-then-count-afterwards.
        const allowedQueries = queries.slice(0, reservation.allowed);
        const outcomes = allowedQueries.length > 0
          ? [...await real.execute(allowedQueries, signal, concurrency)]
          : [];
        for (let index = reservation.allowed; index < queries.length; index += 1) {
          outcomes.push({
            status: 'failed' as const,
            query: queries[index]!.query,
            error: { category: 'search-limit-exceeded', message: 'the whole-run search cap was reached before dispatch' },
          });
        }
        return outcomes;
      },
    };
  };
}

/**
 * One injectable live-evaluation execution. Performs, in order:
 * capability gate (text → provider tool round trip → structured-output
 * validation) and then the selected live-eligible cases. Whole-run budgets
 * are checked BEFORE each dispatch through a shared abort signal; a failed
 * capability probe blocks dependent cases; failures produce a nonzero exit
 * code. NO opt-in is granted here — the caller gates on it.
 */
export async function executeLiveEvaluation(
  deps: LiveExecutorDeps,
  selectedIds: readonly string[],
): Promise<LiveEvaluationOutcome> {
  const abort = new AbortController();
  const counters = new DispatchBudget(deps.budgets, (reason) => {
    if (abortedReason === null) abortedReason = reason;
  });
  const modelSnapshot = (): number => counters.modelRequests.value;
  const searchSnapshot = (): number => counters.searchQueries.value;
  let abortedReason: string | null = null;
  const capability = { text: false, toolRoundTrip: false, structured: false };
  const results: LiveCaseResult[] = [];

  const wallClockTimer = setTimeout(() => {
    // The timer is the wall-clock enforcement: when it fires, name the cause
    // (unless another reason was already recorded).
    if (abortedReason === null) {
      abortedReason = `the whole-run wall-clock cap (${deps.budgets.runWallClockMs}ms) was reached`;
    }
    abort.abort();
  }, deps.budgets.runWallClockMs);
  const outOfBudget = (): string | null => {
    if (abort.signal.aborted) return abortedReason ?? `the whole-run wall-clock cap (${deps.budgets.runWallClockMs}ms) was reached`;
    return null;
  };

  const runTurn = async (conversationId: string, message: string): Promise<{ events: TurnEvent[]; modelDelta: number; searchDelta: number }> => {
    const beforeModel = modelSnapshot();
    const beforeSearch = searchSnapshot();
    const runner = new TurnRunner({
      // Budgeted factories: every provider attempt and search batch reserves
      // its allowance at the dispatch boundary — including retries, repairs,
      // failures and aborts.
      provider: budgetedProviderFactory(deps.provider, counters),
      search: budgetedSearchFactory(deps.search, counters),
      db: deps.db,
      clock: deps.clock,
      keys: { gemini: true, tavily: true },
      model: deps.model,
      maxModelAttempts: deps.maxModelAttempts,
      maxSearchQueries: deps.maxSearchQueries,
      searchConcurrency: 3,
      turnDeadlineMs: deps.turnDeadlineMs,
      maxProviderRetryWaitMs: deps.maxProviderRetryWaitMs,
      sleep: deps.sleep,
      maxContextChars: 24000,
    });
    const collected: TurnEvent[] = [];
    // The whole-run abort signal rides the per-run external signal: a ceiling
    // breach cancels the in-flight turn before its next dispatch.
    await runner.run(
      { conversationId, message, timezone: 'UTC' },
      (event) => collected.push(event),
      abort.signal,
    );
    return {
      events: collected,
      modelDelta: modelSnapshot() - beforeModel,
      searchDelta: searchSnapshot() - beforeSearch,
    };
  };

  try {
    // ---- Capability gate 1: text response.
    if (outOfBudget() !== null) {
      abort.abort();
      abortedReason = outOfBudget();
    }
    if (abortedReason === null) {
      const { events, modelDelta, searchDelta } = await runTurn(randomUUID(), 'Hello — reply with one short sentence.');
      const done = events.find((event) => event.type === 'done');
      const answerVisible = collectedText(events).length > 0;
      capability.text = done?.type === 'done' && answerVisible;
      results.push({ id: 'CAP-TEXT', passed: capability.text, verification: done?.type === 'done' ? done.verification : null, detail: capability.text ? 'text streaming + terminal semantics verified' : 'the provider did not complete a plain text turn', modelRequests: modelDelta, searchQueries: searchDelta });
    }
    // ---- Capability gate 2: real provider tool round trip.
    if (capability.text && abortedReason === null) {
      if (outOfBudget() !== null) {
        abortedReason = outOfBudget();
      } else {
        const { events, modelDelta, searchDelta } = await runTurn(randomUUID(), 'What is the current official CRM pricing today?');
        const sourcesEvent = events.find((event) => event.type === 'sources');
        const done = events.find((event) => event.type === 'done');
        capability.toolRoundTrip = sourcesEvent?.type === 'sources' && sourcesEvent.sources.length > 0 && done?.type === 'done' && done.verification === 'checked';
        results.push({ id: 'CAP-TOOL', passed: capability.toolRoundTrip, verification: done?.type === 'done' ? done.verification : null, detail: capability.toolRoundTrip ? `provider tool round trip verified (${sourcesEvent?.type === 'sources' ? sourcesEvent.sources.length : 0} source(s) via the real search route)` : 'the provider did not complete a web_search round trip through the real search executor', modelRequests: modelDelta, searchQueries: searchDelta });
      }
    }
    // ---- Capability gate 3: structured-output validation (real current-only
    // research, honest unknown baseline).
    if (capability.toolRoundTrip && abortedReason === null) {
      if (outOfBudget() !== null) {
        abortedReason = outOfBudget();
      } else {
        const { events, modelDelta, searchDelta } = await runTurn(randomUUID(), 'Compare the current official pricing of Postgres managed hosting providers. Has it changed?');
        const comparison = events.find((event) => event.type === 'comparison');
        capability.structured = comparison?.type === 'comparison' && comparison.comparison.entities.length > 0;
        results.push({ id: 'CAP-STRUCTURED', passed: capability.structured, verification: null, detail: capability.structured ? 'structured output validated against the schema with real saved search evidence' : 'structured generation failed validation through the real provider', modelRequests: modelDelta, searchQueries: searchDelta });
      }
    }
    // ---- Selected cases (live-eligible only; blocked when the gate failed).
    for (const id of selectedIds) {
      if (abortedReason !== null) break;
      if (!capability.text || !capability.toolRoundTrip) {
        results.push({ id, passed: false, verification: null, detail: 'blocked: the capability gate did not pass (text/tool)', modelRequests: modelSnapshot(), searchQueries: searchSnapshot() });
        continue;
      }
      if (outOfBudget() !== null) {
        abortedReason = outOfBudget();
        results.push({ id, passed: false, verification: null, detail: abortedReason ?? 'run aborted', modelRequests: modelSnapshot(), searchQueries: searchSnapshot() });
        continue;
      }
      const conversationId = randomUUID();
      if (id === 'O1') {
        const { events, modelDelta, searchDelta } = await runTurn(conversationId, 'Hello there');
        const done = events.find((event) => event.type === 'done');
        results.push({ id, passed: done?.type === 'done' && searchDelta === 0, verification: done?.type === 'done' ? done.verification : null, detail: 'ordinary chat: zero searches expected', modelRequests: modelDelta, searchQueries: searchDelta });
      } else if (id === 'O3') {
        const { events, modelDelta, searchDelta } = await runTurn(conversationId, 'What is the current official price of a managed Postgres database today?');
        const done = events.find((event) => event.type === 'done');
        const checked = done?.type === 'done' && done.verification === 'checked';
        results.push({ id, passed: checked, verification: done?.type === 'done' ? done.verification : null, detail: checked ? 'current-only research with real cited sources; historical baselines unknown' : 'the current-fact turn did not complete with checked verification', modelRequests: modelDelta, searchQueries: searchDelta });
      } else {
        results.push({ id, passed: false, verification: null, detail: 'case is not live-eligible', modelRequests: modelSnapshot(), searchQueries: searchSnapshot() });
      }
    }
  } finally {
    clearTimeout(wallClockTimer);
    if (abort.signal.aborted && abortedReason === null) {
      abortedReason = 'the whole-run budget was reached';
    }
  }
  const failed = results.some((result) => !result.passed) || abortedReason !== null;
  return {
    exitCode: failed ? 1 : 0,
    capability,
    results,
    dispatched: { modelRequests: modelSnapshot(), searchQueries: searchSnapshot() },
    abortedReason,
  };
}

function collectedText(events: readonly TurnEvent[]): string {
  let text = '';
  for (const event of events) {
    if (event.type === 'answer_delta') text += event.text;
    if (event.type === 'done' && event.citations !== undefined) {
      // done carries no content; answer deltas already accumulated.
    }
  }
  return text;
}

// Re-exported so the CLI and tests share one definition of an event envelope.
export type { ProviderEvent, TurnEvent, TurnRequest };
