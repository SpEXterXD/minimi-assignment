import { describe, expect, it } from 'vitest';
import {
  FixtureModelProvider,
  FixtureSearchExecutor,
  makeRunner,
  okOutcome,
  runTurn,
  SEARCH_BODY,
  textAnswer,
  toolCallTurn,
} from '../helpers.ts';
import { AppDatabase } from '../../src/server/db/database.ts';
import { runMigrations, } from '../../src/server/db/migrations.ts';
import { failAbandonedRuns, getRunById, insertRun } from '../../src/server/db/runs.ts';
import { estimateRequestChars, PER_MESSAGE_OVERHEAD_CHARS } from '../../src/server/history/assemble.ts';
import { WEB_SEARCH_TOOL_CONTRACT } from '../../src/shared/web-search-tool.ts';
import { insertMessage } from '../../src/server/db/messages.ts';
import type { ModelProvider, ProviderErrorCategory, ProviderEvent, TurnRequest } from '../../src/providers/types.ts';
import type { TurnEvent } from '../../src/shared/chat-events.ts';

/** A groq-branded scripted provider for fallback-switch assertions. */
class GroqFixtureProvider implements ModelProvider {
  readonly provider = 'groq' as const;
  readonly model = 'openai/gpt-oss-120b';
  readonly requests: TurnRequest[] = [];
  private readonly scripted: Array<ProviderEvent[]>;
  constructor(scripted: Array<ProviderEvent[]>) {
    this.scripted = [...scripted];
  }
  async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    this.requests.push(request);
    const events = this.scripted.shift();
    if (events === undefined) throw new Error('GroqFixtureProvider exhausted');
    yield* events;
  }
}

function errorEvents(category: string, message: string, retryAfterMs: number | null = null): ProviderEvent[] {
  const event: ProviderEvent = {
    type: 'error',
    error: { category: category as ProviderErrorCategory, message, status: null, retryAfterMs },
  };
  return [event];
}

function comparisonProposal(): string {
  return JSON.stringify({
    schemaVersion: 1,
    entities: [
      {
        name: 'Alpha',
        baseline: { value: null, source: 'unknown', evidence: [] },
        current: { value: '$1', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Result for alpha', value: '$1' }] },
        qualifiers: {},
        proposedOutcome: 'unverified',
      },
    ],
    coverageNotes: 'Current-only row.',
  });
}

describe('Slice 6: one shared execution budget (offline, injected fixtures)', () => {
  let db: AppDatabase;
  let workDir: string;
  let cleanup: (() => void) | null = null;
  const mkdtemp = async (): Promise<void> => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    workDir = mkdtempSync(join(tmpdir(), 'minimi-resilience-'));
    db = new AppDatabase(join(workDir, 'test.sqlite'));
    runMigrations(db);
    cleanup = () => {
      db.close();
      rmSync(workDir, { recursive: true, force: true });
    };
  };
  const teardown = (): void => {
    cleanup?.();
    cleanup = null;
  };

  it('short Retry-After transient planning retry succeeds with synthesis headroom', async () => {
    await mkdtemp();
    try {
      const waits: number[] = [];
      const provider = new FixtureModelProvider([
        errorEvents('rate-limit', 'throttled', 250),
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('Postgres hosting starts at $15/mo [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider, search,
        sleep: async (ms) => { waits.push(ms); },
      }), { message: 'What does Postgres hosting cost today?' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done');
      expect(waits).toEqual([250]);
      expect(provider.requests).toHaveLength(3);
      expect(done.usage.modelRequests).toBe(3);
      const run = getRunById(db, 'local-user', done.runId);
      const usage = JSON.parse(String(run?.usage_json)) as { attempts: Array<{ phase: string; provider: string; errorCategory: string | null }> };
      expect(usage.attempts).toHaveLength(3);
      expect(usage.attempts[0]).toMatchObject({ phase: 'decision', errorCategory: 'rate-limit' });
      expect(usage.attempts[1]).toMatchObject({ phase: 'decision' });
    } finally {
      teardown();
    }
  });

  it('uses the final model attempt to retry synthesis and honors the wait hint', async () => {
    await mkdtemp();
    try {
      const waits: number[] = [];
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        errorEvents('capacity', 'overloaded', 1300),
        textAnswer('Managed Postgres starts at $15 per month [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider, search, sleep: async (ms) => { waits.push(ms); },
      }), { message: 'What does Postgres hosting cost today?' });
      expect(waits).toEqual([1300]);
      expect(provider.requests).toHaveLength(3);
      expect(search.dispatches).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'done', usage: { modelRequests: 3 } });
    } finally {
      teardown();
    }
  });

  it('a retry wait that cannot fit the remaining deadline dispatches nothing further', async () => {
    await mkdtemp();
    try {
      const waits: number[] = [];
      const provider = new FixtureModelProvider([
        errorEvents('transient', 'upstream timeout', 30000),
        textAnswer('never reached'),
      ]);
      const events = await runTurn(makeRunner(db, {
        provider,
        turnDeadlineMs: 2000,
        maxProviderRetryWaitMs: 30000,
        sleep: async (ms) => { waits.push(ms); },
      }), { message: 'What does Postgres hosting cost today?' });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(waits).toEqual([]); // never waited: the bounded wait did not fit
      expect(provider.requests).toHaveLength(1);
      expect(error.message).toContain('does not fit the remaining deadline');
      expect(error.message).not.toContain('daily');
    } finally {
      teardown();
    }
  });

  it('an unknown 429 is reported as a retryable limitation, never as daily exhaustion', async () => {
    await mkdtemp();
    try {
      const provider = new FixtureModelProvider([errorEvents('rate-limit-unknown', 'HTTP 429')]);
      const events = await runTurn(makeRunner(db, { provider }), { message: 'What does Postgres hosting cost today?' });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(provider.requests).toHaveLength(1);
      expect(error.message).toContain('unknown throttle without window evidence');
      expect(error.message).not.toMatch(/daily|monthly/i);
    } finally {
      teardown();
    }
  });

  it('explicit daily exhaustion is not retried but is eligible for the one fallback switch', async () => {
    await mkdtemp();
    try {
      const primary = new FixtureModelProvider([
        errorEvents('allowance-exhausted', 'daily quota exhausted'),
      ]);
      const backup = new GroqFixtureProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('From the backup: $15/mo [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'What does Postgres hosting cost today?' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done');
      expect(primary.requests).toHaveLength(1);
      expect(backup.requests).toHaveLength(2);
      // The switch was announced BEFORE answer content and recorded on the run row.
      const statusNotes = events.filter((event) => event.type === 'status').map((event) => (event as { note?: string }).note ?? '').join(' ');
      expect(statusNotes).toContain('Provider switched to groq/openai/gpt-oss-120b');
      const run = getRunById(db, 'local-user', done.runId);
      expect(run?.provider).toBe('groq');
      expect(run?.model).toBe('openai/gpt-oss-120b');
      const usage = JSON.parse(String(run?.usage_json)) as { attempts: Array<{ provider: string }>; providerSwitch: { to: string } | null; estimatedInputChars?: number };
      expect(usage.attempts.map((attempt) => attempt.provider)).toEqual(['gemini', 'groq', 'groq']);
      expect(usage.providerSwitch?.to).toBe('groq/openai/gpt-oss-120b');
      // Cumulative repeated-input accounting covers every dispatch, schemas included.
      expect(usage.estimatedInputChars).toBeGreaterThan(0);
    } finally {
      teardown();
    }
  });

  it('bad credentials are never rerouted to the fallback', async () => {
    await mkdtemp();
    try {
      const primary = new FixtureModelProvider([errorEvents('auth', 'invalid API key')]);
      const backup = new GroqFixtureProvider([textAnswer('never')]);
      const events = await runTurn(makeRunner(db, {
        provider: primary,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'What does Postgres hosting cost today?' });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.message).toContain('non-recoverable category (auth)');
      expect(backup.requests).toHaveLength(0);
      expect(primary.requests).toHaveLength(1);
    } finally {
      teardown();
    }
  });

  it('fallback planning + synthesis reuses saved searches and sends the exact original question with no foreign opaque state', async () => {
    await mkdtemp();
    try {
      // Switch position 1 (handoff): after ONE failed primary request,
      // backup planning + synthesis consume attempts two and three. The
      // category is non-retryable (unknown 429), so no retry is spent first.
      const primary = new FixtureModelProvider([
        errorEvents('rate-limit-unknown', 'HTTP 429'),
      ]);
      const backup = new GroqFixtureProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('Postgres hosting starts at $15/mo [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'What does Postgres hosting cost today?' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done; got: ' + events.map((e) => e.type + (e.type === 'error' ? ':' + e.code + ':' + e.message : '')).join(', '));
      expect(done.citations.map((citation) => citation.alias)).toEqual(['S1']);
      // Saved searches are reused — the backup did not trigger another search.
      expect(done.usage.searchQueries).toBe(1);
      const planningRequest = backup.requests[0]!;
      const requestText = JSON.stringify(planningRequest.messages);
      expect(requestText).toContain('What does Postgres hosting cost today?');
      expect(requestText).not.toContain('thoughtSignature');
      expect(requestText).not.toContain('thought_signature');
      // Synthesis continues the backup's OWN protocol unit (a valid matching
      // tool-call context for that provider) with tool dispatch disabled; the
      // evidence is the saved search result, not a re-search.
      const synthesisRequest = backup.requests[1]!;
      const synthesisText = JSON.stringify(synthesisRequest.messages);
      expect(synthesisText).toContain('What does Postgres hosting cost today?');
      // The saved evidence carries its alias so citations still resolve.
      expect(synthesisText).toContain('S1');
      expect(synthesisRequest.tool).toBeNull();
      expect(synthesisText).not.toContain('thoughtSignature');
      expect(synthesisText).not.toContain('thought_signature');
    } finally {
      teardown();
    }
  });

  it('primary synthesis failure falls back to backup synthesis from saved evidence (3 attempts total)', async () => {
    await mkdtemp();
    try {
      const primary = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        errorEvents('rate-limit-unknown', 'HTTP 429'),
      ]);
      const backup = new GroqFixtureProvider([
        textAnswer('Postgres hosting starts at $15/mo [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'What does Postgres hosting cost today?' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done');
      expect(done.usage.modelRequests).toBe(3);
      expect(backup.requests).toHaveLength(1);
      const run = getRunById(db, 'local-user', done.runId);
      const usage = JSON.parse(String(run?.usage_json)) as { attempts: Array<{ phase: string; provider: string }> };
      expect(usage.attempts.map((attempt) => `${attempt.phase}:${attempt.provider}`)).toEqual([
        'decision:gemini', 'synthesis:gemini', 'synthesis:groq',
      ]);
      // Saved searches were reused, not repeated.
      expect(done.usage.searchQueries).toBe(1);
      // The backup synthesis is a FRESH context: exact original user message,
      // saved evidence as clearly identified application context, and no
      // primary-provider state or fabricated answer.
      const backupSynthesis = backup.requests[0]!;
      const backupText = JSON.stringify(backupSynthesis.messages);
      expect(backupText).toContain('What does Postgres hosting cost today?');
      expect(backupText).toContain('Saved web-search evidence for this turn');
      expect(backupText).toContain('[S1]');
      expect(backupText).not.toContain('thoughtSignature');
      expect(backupText).not.toContain('thought_signature');
      expect(backupSynthesis.messages.some((message) => message.role === 'tool_result')).toBe(false);
    } finally {
      teardown();
    }
  });

  it('exhausted combinations fail honestly after three attempts (backup also fails)', async () => {
    await mkdtemp();
    try {
      const primary = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        errorEvents('rate-limit-unknown', 'HTTP 429'),
      ]);
      const backup = new GroqFixtureProvider([
        errorEvents('rate-limit-unknown', 'HTTP 429'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'What does Postgres hosting cost today?' });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.message).toContain('failed on the fallback provider as well');
      expect(primary.requests).toHaveLength(2);
      expect(backup.requests).toHaveLength(1);
      const run = db.get<{ state: string; usage_json: string }>('SELECT state, usage_json FROM runs');
      expect(run?.state).toBe('failed');
      const usage = JSON.parse(String(run?.usage_json)) as { attempts: unknown[] };
      expect(usage.attempts).toHaveLength(3);
    } finally {
      teardown();
    }
  });

  it('decision + synthesis + one comparison repair share the three-attempt budget', async () => {
    await mkdtemp();
    try {
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'text_delta', text: 'not json at all' }, { type: 'done', finishReason: 'stop' }],
        [{ type: 'text_delta', text: comparisonProposal() }, { type: 'done', finishReason: 'stop' }],
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('alpha pricing', [
        { url: 'https://example.com/alpha', content: 'Result for alpha' },
      ]));
      const events = await runTurn(makeRunner(db, { provider, search }), { message: 'Compare Alpha pricing now.' });
      const comparison = events.find((event) => event.type === 'comparison');
      if (comparison?.type !== 'comparison') throw new Error('expected comparison event');
      expect(provider.requests).toHaveLength(3);
      const run = db.get<{ state: string; usage_json: string }>('SELECT state, usage_json FROM runs');
      expect(run?.state).toBe('complete');
      const usage = JSON.parse(String(run?.usage_json)) as { attempts: Array<{ phase: string }> };
      expect(usage.attempts.map((attempt) => attempt.phase)).toEqual(['decision', 'synthesis', 'synthesis-repair']);
    } finally {
      teardown();
    }
  });

  it('a fourth model request is never dispatched once three attempts are used', async () => {
    await mkdtemp();
    try {
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'text_delta', text: 'broken json {' }, { type: 'done', finishReason: 'stop' }],
        [{ type: 'text_delta', text: 'still broken json {' }, { type: 'done', finishReason: 'stop' }],
        [{ type: 'text_delta', text: 'never reached' }, { type: 'done', finishReason: 'stop' }],
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('alpha pricing', [
        { url: 'https://example.com/alpha', content: 'Result for alpha' },
      ]));
      const events = await runTurn(makeRunner(db, { provider, search }), { message: 'Compare Alpha pricing now.' });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(provider.requests).toHaveLength(3);
      expect(error.message).toContain('failed schema validation after repair');
    } finally {
      teardown();
    }
  });

  it('cancelling during the bounded retry wait aborts the turn; no further request is dispatched', async () => {
    await mkdtemp();
    try {
      const provider = new FixtureModelProvider([
        errorEvents('rate-limit', 'throttled', 5000),
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('never'),
      ]);
      let waitStarted: (() => void) | null = null;
      const waitStartedPromise = new Promise<void>((resolve) => { waitStarted = resolve; });
      const runner = makeRunner(db, {
        provider,
        sleep: (ms, signal) => new Promise<void>((resolve) => {
          void ms;
          waitStarted?.();
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      });
      const externalAbort = new AbortController();
      const turnPromise = runTurn(runner, { conversationId: 'conv-retry-cancel', message: 'Hello' }, externalAbort.signal);
      await waitStartedPromise;
      externalAbort.abort();
      const events = await turnPromise;
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.code).toBe('cancelled');
      expect(provider.requests).toHaveLength(1);
      const run = db.get<{ state: string }>('SELECT state FROM runs');
      expect(run?.state).toBe('cancelled');
    } finally {
      teardown();
    }
  });

  it('no retry or switch after visible answer text has streamed (partial answer retained)', async () => {
    await mkdtemp();
    try {
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [
          { type: 'text_delta', text: 'The answer so far: ' },
          { type: 'error', error: { category: 'capacity', message: 'stream dropped', status: 503, retryAfterMs: 100 } },
        ],
        [{ type: 'text_delta', text: 'never' }, { type: 'done', finishReason: 'stop' }],
      ]);
      const backup = new GroqFixtureProvider([textAnswer('never')]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
        sleep: async () => { throw new Error('must not wait once text is visible'); },
      }), { message: 'What does Postgres hosting cost today?' });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.message).toContain('after answer text was already visible');
      expect(provider.requests).toHaveLength(2);
      expect(backup.requests).toHaveLength(0);
      const partial = db.get<{ status: string; content: string }>(
        "SELECT status, content FROM messages WHERE role = 'assistant' ORDER BY created_at_utc DESC LIMIT 1",
      );
      expect(partial?.status).toBe('failed');
      expect(partial?.content).toContain('The answer so far:');
    } finally {
      teardown();
    }
  });

  it('buffered invalid comparison JSON never reaches the user, including on the fallback path', async () => {
    await mkdtemp();
    try {
      const primary = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'error', error: { category: 'rate-limit-unknown', message: 'HTTP 429', status: 429, retryAfterMs: null } }],
      ]);
      const backup = new GroqFixtureProvider([
        [{ type: 'text_delta', text: '{"schemaVersion":1,"entities":[{"name":"Alpha","baseline":{"value":null,"source":"unknown","evidence":[]},"current":{"value":"$1","evidence":[{"kind":"current-alias","ref":"S1","passage":"Result for alpha","value":"$1"}],"qualifiers":{}},"qualifiers":{},"proposedOutcome":"unverified"}],"coverageNotes":"Current-only row."}' }, { type: 'done', finishReason: 'stop' }],
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('alpha pricing', [
        { url: 'https://example.com/alpha', content: 'Result for alpha' },
      ]));
      const events = await runTurn(makeRunner(db, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'Compare Alpha pricing now.' });
      // No raw unvalidated text was ever streamed to the user.
      expect(events.some((event) => event.type === 'answer_delta')).toBe(false);
      const comparison = events.find((event) => event.type === 'comparison');
      if (comparison?.type !== 'comparison') throw new Error('expected comparison event');
      expect(comparison.comparison.entities[0]?.outcome).toBe('unverified');
    } finally {
      teardown();
    }
  });

  it('the default fallback-off path still works and never dispatches a backup', async () => {
    await mkdtemp();
    try {
      const primary = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('Answer [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(db, { provider: primary, search }), { message: 'What does Postgres hosting cost today?' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done');
      expect(done.usage.modelRequests).toBe(2);
      const run = getRunById(db, 'local-user', done.runId);
      const usage = JSON.parse(String(run?.usage_json)) as { providerSwitch: { to: string } | null };
      expect(usage.providerSwitch).toBeNull();
    } finally {
      teardown();
    }
  });

  it('startup sweep marks abandoned transient runs failed — never complete on restart', async () => {
    await mkdtemp();
    try {
      const userMessageId = insertMessage(db, {
        ownerId: 'local-user',
        conversationId: 'conv-sweep',
        role: 'user',
        content: 'Interrupted question.',
        createdAtUtc: '2026-11-15T10:00:00.000Z',
        timezone: 'Asia/Kolkata',
        status: 'complete',
        metadata: {},
      });
      const running = 'run-sweep-1';
      insertRun(db, {
        id: running,
        ownerId: 'local-user',
        conversationId: 'conv-sweep',
        userMessageId,
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        deadlineAtUtc: '2026-11-15T10:01:00.000Z',
        budgets: { maxModelAttempts: 3, maxSearchQueries: 12, turnDeadlineMs: 60000, maxContextChars: 24000 },
        createdAtUtc: '2026-11-15T10:00:00.000Z',
      });
      db.run("UPDATE runs SET state = 'synthesizing' WHERE id = ?", [running]);
      const swept = failAbandonedRuns(db, 'Interrupted by an application restart; the run never completed.');
      expect(swept).toBe(1);
      const run = getRunById(db, 'local-user', running);
      expect(run?.state).toBe('failed');
      const errorJson = JSON.parse(String(run?.error_json)) as { code: string; message: string };
      expect(errorJson.code).toBe('internal');
      expect(errorJson.message).toContain('restart');
      // A completed run is untouched by the sweep.
      db.run("UPDATE runs SET state = 'complete' WHERE id = ?", [running]);
      expect(failAbandonedRuns(db, 'again')).toBe(0);
    } finally {
      teardown();
    }
  });
});

describe('Slice 6 review: recovery preserves timing, visibility and evidence', () => {
  const FULL_QUALIFIERS = { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 };

  interface RetryScenarioOptions {
    errorCategory: string;
    retryAfterMs: number | null;
    maxProviderRetryWaitMs?: number;
    turnDeadlineMs?: number;
  }

  async function runRetryScenario(options: RetryScenarioOptions) {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const workDir = mkdtempSync(join(tmpdir(), 'minimi-retry-'));
    const localDb = new AppDatabase(join(workDir, 'test.sqlite'));
    runMigrations(localDb);
    try {
      const waits: number[] = [];
      const provider = new FixtureModelProvider([
        [{ type: 'error', error: { category: options.errorCategory as ProviderErrorCategory, message: 'throttled', status: 429, retryAfterMs: options.retryAfterMs } }],
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('Answer [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(localDb, {
        provider, search,
        maxProviderRetryWaitMs: options.maxProviderRetryWaitMs ?? 5000,
        turnDeadlineMs: options.turnDeadlineMs ?? 60000,
        sleep: async (ms) => { waits.push(ms); },
      }), { message: 'Check pricing' });
      return { events, provider, waits, db: localDb };
    } finally {
      // The caller asserts before teardown; defer actual removal.
      setTimeout(() => {
        localDb.close();
        rmSync(workDir, { recursive: true, force: true });
      }, 0);
    }
  }

  it('review A: a long Retry-After hint is respected, never clamped downward', async () => {
    const { events, provider, waits, db: localDb } = await runRetryScenario({
      errorCategory: 'rate-limit',
      retryAfterMs: 30000,
      maxProviderRetryWaitMs: 5000,
    });
    const error = events.find((event) => event.type === 'error');
    if (error?.type !== 'error') throw new Error('expected error');
    // No wait was performed and no second request was dispatched 25s early.
    expect(waits).toEqual([]);
    expect(provider.requests).toHaveLength(1);
    expect(error.message).toContain('retry hint');
    expect(error.message).toContain('30000');
    const run = localDb.get<{ state: string; usage_json: string }>('SELECT state, usage_json FROM runs');
    expect(run?.state).toBe('failed');
    const usage = JSON.parse(String(run?.usage_json)) as { attempts: unknown[] };
    expect(usage.attempts).toHaveLength(1);
  });

  it('review A: a zero Retry-After waits zero and retries', async () => {
    const { events, provider, waits } = await runRetryScenario({
      errorCategory: 'rate-limit',
      retryAfterMs: 0,
    });
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    expect(waits).toEqual([0]);
    expect(provider.requests).toHaveLength(3);
  });

  it('review A: a missing Retry-After uses the one documented conservative default', async () => {
    const { events, provider, waits } = await runRetryScenario({
      errorCategory: 'capacity',
      retryAfterMs: null,
    });
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    expect(waits).toEqual([1000]);
    expect(provider.requests).toHaveLength(3);
  });

  it('review A: insufficient completion headroom refuses the retry', async () => {
    const { events, provider, waits } = await runRetryScenario({
      errorCategory: 'transient',
      retryAfterMs: 4000,
      maxProviderRetryWaitMs: 5000,
      turnDeadlineMs: 8000,
    });
    const error = events.find((event) => event.type === 'error');
    if (error?.type !== 'error') throw new Error('expected error');
    expect(waits).toEqual([]);
    expect(provider.requests).toHaveLength(1);
    expect(error.message).toContain('headroom');
  });

  it('review C: a fallback proposal citing evidence the backup never received is rejected', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const workDir = mkdtempSync(join(tmpdir(), 'minimi-bundle-'));
    const localDb = new AppDatabase(join(workDir, 'test.sqlite'));
    runMigrations(localDb);
    try {
      // Six queries; six substantial sources each, with distinct price markers.
      const queries = Array.from({ length: 6 }, (_, q) => ({ query: `vendor pricing ${q + 1}` }));
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: JSON.stringify({ queries }) }]),
        [{ type: 'error', error: { category: 'rate-limit-unknown', message: 'HTTP 429', status: 429, retryAfterMs: null } }],
      ]);
      class GroqFixtureProvider implements ModelProvider {
        readonly provider = 'groq' as const;
        readonly model = 'openai/gpt-oss-120b';
        readonly requests: TurnRequest[] = [];
        private readonly scripted: ProviderEvent[][];
        constructor(scripted: ProviderEvent[][]) { this.scripted = [...scripted]; }
        async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
          this.requests.push(request);
          const events = this.scripted.shift();
          if (events === undefined) throw new Error('GroqFixtureProvider exhausted');
          yield* events;
        }
      }
      const search = new FixtureSearchExecutor((query) => {
        const queryIndex = Number(query.query.split(' ')[2]) - 1;
        const sources = Array.from({ length: 6 }, (_, s) => {
          const globalIndex = queryIndex * 6 + s;
          const price = (globalIndex + 1) * 10;
          return {
            url: `https://example.com/vendor-${globalIndex + 1}`,
            content: `Vendor ${globalIndex + 1} at ${price} USD per seat per month, billed annually. ${'e'.repeat(600)}`,
            title: `Vendor ${globalIndex + 1}`,
          };
        });
        return okOutcome(query.query, sources);
      });
      // The backup cites S7 (absent from the compacted request), S1 (present)
      // and a displayed capture ref (archives are never exposed to the backup).
      const proposal = JSON.stringify({
        schemaVersion: 1,
        entities: [
          {
            name: 'Vendor 7',
            baseline: { value: null, source: 'unknown', evidence: [] },
            current: { value: '70', evidence: [{ kind: 'current-alias', ref: 'S7', passage: 'Vendor 7 at 70 USD per seat per month, billed annually', value: '70' }], qualifiers: FULL_QUALIFIERS },
            qualifiers: FULL_QUALIFIERS,
            proposedOutcome: 'unverified',
            calculation: { unitPrice: '70', currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12, seats: 20 },
          },
          {
            name: 'Vendor 1',
            baseline: { value: null, source: 'unknown', evidence: [] },
            current: { value: '10', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Vendor 1 at 10 USD per seat per month, billed annually', value: '10' }], qualifiers: FULL_QUALIFIERS },
            qualifiers: FULL_QUALIFIERS,
            proposedOutcome: 'unverified',
            calculation: { unitPrice: '10', currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12, seats: 20 },
          },
          {
            name: 'Archived cite',
            baseline: {
              value: '55',
              source: 'historical-evidence',
              evidence: [{ kind: 'archived-capture', ref: 'H2·A1', passage: 'Archived: Vendor 55', value: '55' }],
              qualifiers: FULL_QUALIFIERS,
            },
            current: { value: '70', evidence: [{ kind: 'current-alias', ref: 'S7', passage: 'Vendor 7 at 70 USD per seat per month, billed annually', value: '70' }], qualifiers: FULL_QUALIFIERS },
            qualifiers: FULL_QUALIFIERS,
            proposedOutcome: 'changed-observation',
          },
        ],
        coverageNotes: 'Fallback compacted context.',
      });
      const backup = new GroqFixtureProvider([
        [{ type: 'text_delta', text: proposal }, { type: 'done', finishReason: 'stop' }],
      ]);
      const events = await runTurn(makeRunner(localDb, {
        provider, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      }), { message: 'Compare the vendor pricing for our 20-person team now.' });
      const comparison = events.find((event) => event.type === 'comparison');
      if (comparison?.type !== 'comparison') {
        const error = events.find((event) => event.type === 'error');
        throw new Error('expected comparison event; got: ' + events.map((e) => e.type + (e.type === 'error' ? ':' + e.code + ':' + e.message : '')).join(', '));
      }
      const rows = comparison.comparison.entities;
      // S7 was never in the backup request: its observation is unsupported and
      // no amount may be derived from it.
      expect(rows[0]?.outcome).toBe('unverified');
      expect(rows[0]?.current.evidence[0]?.valid).toBe(false);
      expect(rows[0]?.amounts).toBeNull();
      // S1 was genuinely visible in the backup request: supported.
      expect(rows[1]?.outcome).toBe('unverified'); // no baseline, but the current fact stands
      expect(rows[1]?.current.evidence[0]?.valid).toBe(true);
      expect(rows[1]?.amounts?.total).toBe('2400.00');
      // Archives are never exposed to the backup: the capture ref is unresolvable.
      expect(rows[2]?.baseline.evidence[0]?.valid).toBe(false);
      expect(rows[2]?.outcome).toBe('unverified');
      // The backup request never contained the S7 passage.
      const backupRequestText = JSON.stringify(backup.requests[0]?.messages ?? []);
      expect(backupRequestText).not.toContain('Vendor 7 at 70 USD');
      expect(backupRequestText).toContain('Vendor 1 at 10 USD');
      expect(backupRequestText).not.toContain('·A1]');
      // Dispatch counts: one primary planning failure, one backup synthesis.
      expect(provider.requests).toHaveLength(2);
      expect(backup.requests).toHaveLength(1);
      // Honest per-attempt inclusion metadata.
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done');
      const run = getRunById(localDb, 'local-user', done.runId);
      const usage = JSON.parse(String(run?.usage_json)) as {
        attempts: Array<{ phase: string; provider: string; suppliedAliases?: string[]; suppliedCaptureRefs?: string[] }>;
      };
      const backupAttempt = usage.attempts[2]!;
      expect(backupAttempt.provider).toBe('groq');
      expect(backupAttempt.suppliedAliases).toEqual(['S1', 'S2', 'S3']);
      expect(backupAttempt.suppliedAliases).not.toContain('S7');
      expect(backupAttempt.suppliedCaptureRefs).toEqual([]);
    } finally {
      setTimeout(() => {
        localDb.close();
        rmSync(workDir, { recursive: true, force: true });
      }, 0);
    }
  });
});

describe('Slice 7 Phase 0: provider profile and accounting at every dispatch', () => {
  const FULL_QUALIFIERS = { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 };

  /** Declared char estimate for a captured request, mirroring the runner's policy. */
  function declaredEstimate(messages: Array<{ content?: string }>, schemaChars: number): number {
    return estimateRequestChars(
      messages.map((message) => ({ content: typeof message.content === 'string' ? message.content : '' })),
      schemaChars,
    );
  }

  it('phase 0: a planning-stage switch applies the backup input policy to planning AND synthesis', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const workDir = mkdtempSync(join(tmpdir(), 'minimi-p0-profile-'));
    const localDb = new AppDatabase(join(workDir, 'test.sqlite'));
    runMigrations(localDb);
    try {
      // 24 unrelated ~850-character messages: primary-sized context cannot fit
      // a 12000-char backup policy.
      for (let index = 0; index < 24; index += 1) {
        insertMessage(localDb, {
          ownerId: 'local-user',
          conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          role: 'user',
          content: `Unrelated filler question ${index}. ${'f'.repeat(820)}`,
          createdAtUtc: `2026-11-14T09:${String(index).padStart(2, '0')}:00.000Z`,
          timezone: 'Asia/Kolkata',
          status: 'complete',
          metadata: {},
        });
      }
      const primary = new FixtureModelProvider([
        [{ type: 'error', error: { category: 'allowance-exhausted', message: 'daily quota exhausted', status: 429, retryAfterMs: null } }],
        textAnswer('never dispatched'),
      ]);
      class GroqFixtureProvider implements ModelProvider {
        readonly provider = 'groq' as const;
        readonly model = 'openai/gpt-oss-120b';
        readonly requests: TurnRequest[] = [];
        private readonly scripted: ProviderEvent[][];
        constructor(scripted: ProviderEvent[][]) { this.scripted = [...scripted]; }
        async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
          this.requests.push(request);
          const events = this.scripted.shift();
          if (events === undefined) throw new Error('GroqFixtureProvider exhausted');
          yield* events;
        }
      }
      const backup = new GroqFixtureProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('From the backup: Postgres hosting starts at $15/mo [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(localDb, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b', inputBudgetChars: 12000 },
      }), { conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', message: 'Check Postgres hosting pricing for me now.' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') {
        const error = events.find((event) => event.type === 'error');
        throw new Error('expected done; got: ' + events.map((e) => e.type + (e.type === 'error' ? ':' + e.code + ':' + e.message : '')).join(', '));
      }
      expect(backup.requests).toHaveLength(2);
      const toolSchemaChars = JSON.stringify(WEB_SEARCH_TOOL_CONTRACT.definition).length + PER_MESSAGE_OVERHEAD_CHARS;
      // Planning dispatch: fits the backup's OWN policy.
      const planningEstimate = declaredEstimate(backup.requests[0]!.messages, toolSchemaChars);
      expect(planningEstimate).toBeLessThanOrEqual(12000);
      // Synthesis dispatch: also fits.
      const synthesisEstimate = declaredEstimate(backup.requests[1]!.messages, 0);
      expect(synthesisEstimate).toBeLessThanOrEqual(12000);
      // The exact user question survives compaction on both dispatches.
      for (const request of backup.requests) {
        expect(JSON.stringify(request.messages)).toContain('Check Postgres hosting pricing for me now.');
      }
      // Attempt accounting: one record per provider-reaching dispatch with its
      // declared estimate; the cumulative sum covers all three (including the
      // primary planning failure).
      const run = getRunById(localDb, 'local-user', done.runId);
      const usage = JSON.parse(String(run?.usage_json)) as {
        attempts: Array<{ phase: string; provider: string; estimatedInputChars?: number }>;
        estimatedInputChars?: number;
      };
      expect(usage.attempts.map((attempt) => `${attempt.phase}:${attempt.provider}`)).toEqual([
        'decision:gemini', 'fallback-planning:groq', 'synthesis:groq',
      ]);
      for (const attempt of usage.attempts) {
        expect(attempt.estimatedInputChars).toBeGreaterThan(0);
      }
      const sum = usage.attempts.reduce((total, attempt) => total + (attempt.estimatedInputChars ?? 0), 0);
      expect(usage.estimatedInputChars).toBe(sum);
    } finally {
      setTimeout(() => {
        localDb.close();
        rmSync(workDir, { recursive: true, force: true });
      }, 0);
    }
  });

  it('phase 0: three dispatched requests produce three cost records including the repeated planning input', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const workDir = mkdtempSync(join(tmpdir(), 'minimi-p0-accounting-'));
    const localDb = new AppDatabase(join(workDir, 'test.sqlite'));
    runMigrations(localDb);
    try {
      const provider = new FixtureModelProvider([
        [{ type: 'error', error: { category: 'rate-limit', message: 'throttled', status: 429, retryAfterMs: 250 } }],
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        textAnswer('Answer [S1].'),
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('postgres pricing', [
        { url: 'https://example.com/pg', content: 'Managed Postgres at $15 per month.' },
      ]));
      const events = await runTurn(makeRunner(localDb, {
        provider, search,
        sleep: async () => {},
      }), { message: 'Check pricing' });
      const done = events.find((event) => event.type === 'done');
      if (done?.type !== 'done') throw new Error('expected done');
      const run = getRunById(localDb, 'local-user', done.runId);
      const usage = JSON.parse(String(run?.usage_json)) as {
        attempts: Array<{ phase: string; estimatedInputChars?: number }>;
        estimatedInputChars?: number;
      };
      expect(usage.attempts).toHaveLength(3);
      for (const attempt of usage.attempts) {
        expect(attempt.estimatedInputChars).toBeGreaterThan(0);
      }
      // The retry re-dispatches the same planning context: the repeated input
      // is accounted per attempt, so the cumulative sum exceeds what the old
      // proposal-based sum reported (it omitted the repeated planning request).
      expect(usage.attempts[0]?.estimatedInputChars).toBe(usage.attempts[1]?.estimatedInputChars);
      const sum = usage.attempts.reduce((total, attempt) => total + (attempt.estimatedInputChars ?? 0), 0);
      expect(usage.estimatedInputChars).toBe(sum);
      expect(sum).toBeGreaterThan(2 * (usage.attempts[0]?.estimatedInputChars ?? 0));
    } finally {
      setTimeout(() => {
        localDb.close();
        rmSync(workDir, { recursive: true, force: true });
      }, 0);
    }
  });

  it('phase 0 (guard): a backup cap too small for mandatory content refuses before dispatch', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const workDir = mkdtempSync(join(tmpdir(), 'minimi-p0-refuse-'));
    const localDb = new AppDatabase(join(workDir, 'test.sqlite'));
    runMigrations(localDb);
    try {
      const hugeQuestion = `Check ${'x'.repeat(11000)} pricing now.`;
      const primary = new FixtureModelProvider([
        [{ type: 'error', error: { category: 'allowance-exhausted', message: 'daily quota exhausted', status: 429, retryAfterMs: null } }],
      ]);
      class GroqFixtureProvider implements ModelProvider {
        readonly provider = 'groq' as const;
        readonly model = 'openai/gpt-oss-120b';
        readonly requests: TurnRequest[] = [];
        async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
          this.requests.push(request);
          yield* textAnswer('never');
        }
      }
      const backup = new GroqFixtureProvider();
      const search = new FixtureSearchExecutor(() => okOutcome('q', []));
      const events = await runTurn(makeRunner(localDb, {
        provider: primary, search,
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b', inputBudgetChars: 4000 },
      }), { message: hugeQuestion });
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      // Mandatory content (instructions + the exact active question) exceeds
      // the backup policy: refuse BEFORE dispatch — never truncate the
      // user's message and never raise the cap.
      expect(backup.requests).toHaveLength(0);
      expect(error.message).toContain('backup input budget');
      void FULL_QUALIFIERS;
    } finally {
      setTimeout(() => {
        localDb.close();
        rmSync(workDir, { recursive: true, force: true });
      }, 0);
    }
  });
});
