/**
 * Offline proof of the live-evaluation executor (final delivery review A).
 * Scripted model/search adapters — NEVER credentials or real calls. Simulated
 * tool results here are capability SIMULATIONS; a real end-to-end search check
 * uses the real search executor only when the operator opts in.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../../src/server/db/database.ts';
import { runMigrations } from '../../src/server/db/migrations.ts';
import { fixedClock } from '../../src/server/clock.ts';
import {
  executeLiveEvaluation,
  parseCaseArgs,
  validateSelection,
  HOLDOUT_IDS,
  holdoutFingerprint,
  LIVE_ELIGIBLE_IDS,
  type LiveExecutorDeps,
} from './catalog.ts';
import type { ModelProvider, ProviderEvent, TurnRequest } from '../../src/providers/types.ts';
import type { SearchExecutor } from '../../src/server/search/tavily.ts';
import { toolCallTurn, textAnswer, okOutcome, SEARCH_BODY } from '../helpers.ts';

function scriptedProvider(script: ProviderEvent[][]): ModelProvider & { requests: TurnRequest[] } {
  const queue = [...script];
  const requests: TurnRequest[] = [];
  return {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    requests,
    async *streamTurn(request: TurnRequest) {
      requests.push(request);
      const events = queue.shift();
      if (events === undefined) throw new Error('script exhausted');
      yield* events;
    },
  } as never;
}

function passthroughSearch(): SearchExecutor & { dispatches: number } {
  let dispatches = 0;
  const executor: SearchExecutor & { dispatches: number } = {
    dispatches,
    async execute(queries: import('../../src/server/search/tavily.ts').SearchQuery[]) {
      dispatches += queries.length;
      executor.dispatches = dispatches;
      return queries.map(() => okOutcome('q', [{ url: 'https://example.com/x', content: 'x' }]));
    },
  };
  return executor;
}

function makeDeps(db: AppDatabase, provider: ModelProvider, search: SearchExecutor, budgets?: Partial<LiveExecutorDeps['budgets']>, sleep?: LiveExecutorDeps['sleep']): LiveExecutorDeps {
  return {
    db,
    provider: () => provider,
    search: () => search,
    clock: fixedClock(new Date('2026-11-15T12:00:00.000Z')),
    model: 'gemini-3.8-flash',
    maxModelAttempts: 3,
    maxSearchQueries: 12,
    turnDeadlineMs: 60000,
    maxProviderRetryWaitMs: 5000,
    budgets: { maxModelRequestsTotal: 9, maxSearchQueriesTotal: 6, runWallClockMs: 180000, ...budgets },
    ...(sleep !== undefined ? { sleep } : {}),
  };
}

const CAPABILITY_SCRIPT: ProviderEvent[][] = [
  textAnswer('Hello! Short reply.'),
  toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
  textAnswer('Current pricing per [S1].'),
  toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
  [{ type: 'text_delta', text: JSON.stringify({
    schemaVersion: 1,
    entities: [{
      name: 'Postgres managed hosting',
      baseline: { value: null, source: 'unknown', evidence: [] },
      current: { value: '15', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Postgres managed hosting at 15 USD per month', value: '15' }], qualifiers: { currency: 'USD', unit: 'per-account', billingPeriod: 'monthly', commitmentMonths: 1 } },
      qualifiers: { currency: 'USD', unit: 'per-account', billingPeriod: 'monthly', commitmentMonths: 1 },
      proposedOutcome: 'unverified',
    }],
    coverageNotes: 'Current-only row from the real search evidence.',
  }) }, { type: 'done', finishReason: 'stop' }],
];

describe('Slice 8 review A: live-evaluation executor (offline, scripted adapters)', () => {
  let workDir: string;
  let db: AppDatabase;
  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'minimi-live-eval-'));
    db = new AppDatabase(join(workDir, 't.sqlite'));
    runMigrations(db);
  });
  afterEach(() => {
    db.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('selection validation rejects unknown and empty ids BEFORE any dispatch', () => {
    const bad = validateSelection(['NOT_A_CASE']);
    expect(bad.error).toContain('Unknown case id(s): NOT_A_CASE');
    const empty = validateSelection([]);
    expect(empty.error).toContain('No case ids selected');
    const good = validateSelection(['O1', 'O3']);
    expect(good.error).toBeNull();
    expect(good.valid).toEqual(['O1', 'O3']);
    // Both documented CLI forms parse.
    expect(parseCaseArgs(['--cases=O1,O3']).raw).toEqual(['O1', 'O3']);
    expect(parseCaseArgs(['--cases', 'O1,O3']).raw).toEqual(['O1', 'O3']);
    expect(parseCaseArgs(['--cases']).error).toContain('requires');
  });

  it('capability gate: text, REAL tool round trip and structured validation all pass with scripted adapters', async () => {
    const provider = scriptedProvider(CAPABILITY_SCRIPT);
    const search = passthroughSearch();
    const outcome = await executeLiveEvaluation(makeDeps(db, provider, search), []);
    expect(outcome.capability.text).toBe(true);
    expect(outcome.capability.toolRoundTrip).toBe(true);
    expect(outcome.capability.structured).toBe(true);
    expect(outcome.exitCode).toBe(0);
    expect(provider.requests.length).toBe(5);
    // The tool round trip went through the REAL search executor interface:
    // one search per research turn (tool probe + structured probe).
    expect(search.dispatches).toBe(2);
    expect(outcome.dispatched.modelRequests).toBe(5);
    expect(outcome.dispatched.searchQueries).toBe(2);
  });

  it('a failed tool probe blocks dependent cases and the capability gate', async () => {
    const provider = scriptedProvider([
      textAnswer('Hello!'),
      // Tool probe fails: no tool calls, answered from memory.
      textAnswer('Pricing is around $15.'),
    ]);
    const search = passthroughSearch();
    const outcome = await executeLiveEvaluation(makeDeps(db, provider, search), ['O3']);
    expect(outcome.capability.text).toBe(true);
    expect(outcome.capability.toolRoundTrip).toBe(false);
    expect(outcome.capability.structured).toBe(false);
    expect(outcome.results.some((result) => result.id === 'O3' && result.detail.includes('blocked'))).toBe(true);
    expect(outcome.exitCode).toBe(1);
    // Nothing further dispatched after the failed probe: the tool-probe turn
    // consumed two requests (decision + the verification correction the
    // runner policies require), and nothing else ran.
    expect(provider.requests.length).toBe(3);
  });

  it('a failed structured probe fails the run but the text/tool results remain', async () => {
    const provider = scriptedProvider([
      textAnswer('Hello!'),
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      textAnswer('Current pricing per [S1].'),
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      // Structured probe: malformed JSON twice (no repair budget left in the gate path? one repair runs within the turn).
      [{ type: 'text_delta', text: '{"broken":' }, { type: 'done', finishReason: 'stop' }],
      [{ type: 'text_delta', text: '{"still broken":' }, { type: 'done', finishReason: 'stop' }],
    ]);
    const search = passthroughSearch();
    const outcome = await executeLiveEvaluation(makeDeps(db, provider, search), []);
    expect(outcome.capability.text).toBe(true);
    expect(outcome.capability.toolRoundTrip).toBe(true);
    expect(outcome.capability.structured).toBe(false);
    expect(outcome.exitCode).toBe(1);
  });

  it('unknown case ids in the executor produce failing, non-dispatching results', async () => {
    const provider = scriptedProvider(CAPABILITY_SCRIPT);
    const search = passthroughSearch();
    const outcome = await executeLiveEvaluation(makeDeps(db, provider, search), ['NOT_A_CASE']);
    const result = outcome.results.find((result) => result.id === 'NOT_A_CASE');
    expect(result?.passed).toBe(false);
    expect(result?.detail).toContain('not live-eligible');
    // The capability gate still ran; no extra turn was dispatched for the
    // unknown id.
    expect(provider.requests.length).toBe(5);
  });

  it('the whole-run ceiling cancels later turns BEFORE dispatch (shared abort signal)', async () => {
    const provider = scriptedProvider([
      textAnswer('Hello!'),
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      textAnswer('Current pricing per [S1].'),
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      [{ type: 'text_delta', text: JSON.stringify({
        schemaVersion: 1,
        entities: [{
          name: 'X',
          baseline: { value: null, source: 'unknown', evidence: [] },
          current: { value: '15', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Postgres managed hosting at 15 USD per month', value: '15' }], qualifiers: { currency: 'USD', unit: 'per-account', billingPeriod: 'monthly', commitmentMonths: 1 } },
          qualifiers: { currency: 'USD', unit: 'per-account', billingPeriod: 'monthly', commitmentMonths: 1 },
          proposedOutcome: 'unverified',
        }],
        coverageNotes: 'Row.',
      }) }, { type: 'done', finishReason: 'stop' }],
    ]);
    const search = passthroughSearch();
    // Cap the whole run at 3 model requests: the O3 turn would exceed it and
    // must be refused BEFORE dispatch.
    const outcome = await executeLiveEvaluation(
      makeDeps(db, provider, search, { maxModelRequestsTotal: 3 }),
      ['O3'],
    );
    expect(outcome.dispatched.modelRequests).toBe(3);
    // The structured turn's provider dispatch was DENIED at the boundary —
    // the real provider never received a 4th request.
    expect(provider.requests.length).toBe(3);
    expect(outcome.abortedReason).toContain('model-request cap');
    // The structured probe records the local denial as a failure.
    expect(outcome.capability.structured).toBe(false);
    const structuredResult = outcome.results.find((result) => result.id === 'CAP-STRUCTURED');
    expect(structuredResult?.passed).toBe(false);
    // The O3 loop hit the ceiling before dispatch: no O3 result exists.
    expect(outcome.results.some((result) => result.id === 'O3')).toBe(false);
    expect(outcome.results.at(-1)?.id).toBe('CAP-STRUCTURED');
    expect(outcome.exitCode).toBe(1);
  });

  it('a whole-run wall-clock breach aborts the in-flight turn via the shared signal', async () => {
    let releaseHold: (() => void) | null = null;
    const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
    class HoldProvider {
      readonly provider = 'gemini' as const;
      readonly model = 'gemini-3.8-flash';
      readonly requests: TurnRequest[] = [];
      async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
        this.requests.push(request);
        yield { type: 'text_delta', text: 'held… ' };
        await hold;
        yield { type: 'done', finishReason: 'stop' };
      }
    }
    const provider = new HoldProvider();
    const search = passthroughSearch();
    // A 30ms wall-clock cap with a turn held well beyond it: the timer fires
    // mid-turn and the shared abort signal cancels the run.
    const outcome = await executeLiveEvaluation(
      makeDeps(db, provider as unknown as ModelProvider, search, { runWallClockMs: 30 }),
      ['O1'],
    );
    (releaseHold as (() => void) | null)?.();
    expect(outcome.abortedReason).toContain('wall-clock');
    expect(outcome.exitCode).toBe(1);
    // Only the first turn started; nothing was dispatched after the breach.
    expect(provider.requests.length).toBe(1);
  });


  it('review gap 1: cap=2 denies the third provider dispatch before it reaches the adapter', async () => {
    const provider = scriptedProvider(CAPABILITY_SCRIPT);
    const search = passthroughSearch();
    // The text turn uses 1 attempt; the tool turn needs 2 more (decision +
    // synthesis) — attempt 3 is denied at the boundary.
    const outcome = await executeLiveEvaluation(
      makeDeps(db, provider, search, { maxModelRequestsTotal: 2 }),
      [],
    );
    // The real adapter received exactly 2 attempts (the 3rd was denied
    // locally and never delegated).
    expect(provider.requests.length).toBe(2);
    expect(outcome.dispatched.modelRequests).toBe(2);
    expect(outcome.abortedReason).toContain('model-request cap (2)');
    expect(outcome.capability.text).toBe(true);
    expect(outcome.capability.toolRoundTrip).toBe(false); // synthesis denied
    expect(outcome.exitCode).toBe(1);
  });

  it('review gap 1: search cap=1 with a two-query batch produces explicit partial outcomes', async () => {
    const twoQueries = JSON.stringify({ queries: [{ query: 'alpha pricing' }, { query: 'beta pricing' }] });
    // Scripts for the FULL capability gate: text turn, tool decision, tool
    // synthesis. The tool decision submits TWO queries; the search cap=1
    // allows only the first.
    const provider = scriptedProvider([
      textAnswer('Hello!'),
      toolCallTurn([{ id: 'c1', args: twoQueries }]),
      textAnswer('Partial answer [S1].'),
    ]);
    let executedQueries = 0;
    const search: SearchExecutor & { dispatches: number } = {
      dispatches: 0,
      async execute(queries: import('../../src/server/search/tavily.ts').SearchQuery[]) {
        executedQueries += queries.length;
        this.dispatches = executedQueries;
        return queries.map(() => okOutcome('q', [{ url: 'https://example.com/x', content: 'x' }]));
      },
    };
    // Search cap = 1: only the first query of the two-query batch dispatches;
    // the second is refused with an explicit failed outcome.
    const outcome = await executeLiveEvaluation(
      makeDeps(db, provider, search, { maxSearchQueriesTotal: 1 }),
      [],
    );
    expect(executedQueries).toBe(1); // never execute-then-count-afterwards
    expect(outcome.dispatched.searchQueries).toBe(1);
    // The tool round trip still verified with partial evidence.
    const capTool = outcome.results.find((result) => result.id === 'CAP-TOOL');
    expect(capTool?.passed).toBe(true);
    // The structured probe turn exhaustively consumes the remaining search
    // allowance — its failure is expected under the cap and recorded.
    const capStructured = outcome.results.find((result) => result.id === 'CAP-STRUCTURED');
    expect(capStructured?.passed).toBe(false);
  });

  it('review gap 1: a failed/aborted dispatched attempt counts as one provider invocation', async () => {
    // The first provider call emits an authentication failure — a dispatched
    // attempt with NO terminal done event.
    const provider = scriptedProvider([
      [{ type: 'error', error: { category: 'auth', message: 'invalid API key', status: 401, retryAfterMs: null } }],
    ]);
    const search = passthroughSearch();
    const outcome = await executeLiveEvaluation(
      makeDeps(db, provider, search, { maxModelRequestsTotal: 2 }),
      [],
    );
    // The failed attempt WAS a provider-reaching dispatch: counter = 1.
    expect(outcome.dispatched.modelRequests).toBe(1);
    expect(provider.requests.length).toBe(1);
    // The auth failure is non-recoverable: no retry, no fallback, run fails.
    expect(outcome.capability.text).toBe(false);
    expect(outcome.exitCode).toBe(1);
  });

  it('per-case deltas differ from cumulative totals', async () => {
    const provider = scriptedProvider(CAPABILITY_SCRIPT);
    const search = passthroughSearch();
    const outcome = await executeLiveEvaluation(makeDeps(db, provider, search), ['O1']);
    // Per-case deltas: the structured probe turn used 2 attempts, not the
    // cumulative 5.
    const structured = outcome.results.find((result) => result.id === 'CAP-STRUCTURED');
    expect(structured?.modelRequests).toBe(2);
    // The O1 turn used 1 attempt, not the cumulative 5.
    const o1 = outcome.results.find((result) => result.id === 'O1');
    expect(o1?.modelRequests).toBe(1);
    // Cumulative totals span all dispatches.
    expect(outcome.dispatched.modelRequests).toBe(6); // 5 gate + 1 O1
  });

  it('holdout lock: the six developer-authored holdouts have a stable recorded fingerprint', () => {
    expect([...HOLDOUT_IDS].sort()).toEqual(['C1', 'C4', 'D1', 'F1', 'O1', 'R1']);
    expect(LIVE_ELIGIBLE_IDS).toEqual(['O1', 'O3']);
    const fingerprint = holdoutFingerprint();
    // The recorded fingerprint is asserted against the lock file (kept in
    // tests/evaluation/holdouts.lock.json); a change must be disclosed.
    const lock = JSON.parse(readFileSync(new URL('./holdouts.lock.json', import.meta.url), 'utf-8')) as { fingerprint: string; version: number };
    expect(fingerprint).toBe(lock.fingerprint);
  });
});
