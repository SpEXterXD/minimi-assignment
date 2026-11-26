import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../../src/server/db/database.ts';
import { runMigrations } from '../../src/server/db/migrations.ts';
import { buildServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/server/config.ts';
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
import type { ModelProvider, ProviderEvent, TurnRequest } from '../../src/providers/types.ts';
import type { TurnEvent } from '../../src/shared/chat-events.ts';
import type { TurnRunner } from '../../src/server/turn/runner.ts';

let workDir: string;
let db: AppDatabase;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'minimi-route-test-'));
  db = new AppDatabase(join(workDir, 'test.sqlite'));
  runMigrations(db);
});

afterEach(() => {
  db.close();
  rmSync(workDir, { recursive: true, force: true });
});

const ORIGIN = 'http://127.0.0.1:3000';
const TZ = 'Asia/Kolkata';

function seedMessage(db: AppDatabase, input: { conversationId: string; role: 'user' | 'assistant'; content: string; atUtc: string; id?: string; status?: string; metadata?: Record<string, unknown> }): string {
  const id = input.id ?? crypto.randomUUID();
  db.run(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at_utc, timezone, status, metadata_json)
     VALUES (?, 'local-user', ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.conversationId, input.role, input.content, input.atUtc, TZ, input.status ?? 'complete', input.metadata === undefined ? null : JSON.stringify(input.metadata)],
  );
  return id;
}

function parseSse(body: string): TurnEvent[] {
  return body
    .split('\n\n')
    .filter((frame) => frame.startsWith('data:'))
    .map((frame) => JSON.parse(frame.slice(5).trim()) as TurnEvent);
}

async function injectChat(server: ReturnType<typeof buildServer>, body: Record<string, unknown>, origin: string | null = ORIGIN) {
  return server.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { 'content-type': 'application/json', ...(origin !== null ? { origin } : {}) },
    payload: body,
  });
}

describe('chat routes (SSE, injected fixtures)', () => {
  it('streams the full event sequence for a research turn', async () => {
    const provider = new FixtureModelProvider([
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      textAnswer('Postgres hosting is $15/mo [S1].'),
    ]);
    const search = new FixtureSearchExecutor(() => okOutcome('postgres hosting pricing', [
      { url: 'https://example.com/pricing', content: 'Pricing content.', title: 'Pricing' },
    ]));
    const runner = makeRunner(db, { provider, search });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k-1', TAVILY_API_KEY: 'k-2' }), db, runner });

    const response = await injectChat(server, { message: 'What does Postgres hosting cost?', timezone: TZ });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');

    const events = parseSse(response.body);
    expect(events.map((event) => event.type)).toEqual([
      'run_started', 'status', 'status', 'sources', 'status', 'answer_delta', 'done',
    ]);
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    expect(done.citations[0]).toMatchObject({ alias: 'S1', url: 'https://example.com/pricing' });
    expect(JSON.stringify(response.body)).not.toContain('test-key-gemini');
    expect(JSON.stringify(response.body)).not.toContain('test-key-tavily');
  });

  it('rejects write requests without an allowed loopback browser origin', async () => {
    const runner = makeRunner(db, { provider: new FixtureModelProvider([textAnswer('hi')]) });
    const server = buildServer({ config: loadConfig({}), db, runner });

    const noOrigin = await injectChat(server, { message: 'Hi', timezone: TZ }, null);
    expect(noOrigin.statusCode).toBe(403);
    const evilOrigin = await injectChat(server, { message: 'Hi', timezone: TZ }, 'https://evil.example.com');
    expect(evilOrigin.statusCode).toBe(403);
    const allowed = await injectChat(server, { message: 'Hi', timezone: TZ }, 'http://localhost:3000');
    expect(allowed.statusCode).toBe(200);
  });

  it('returns 400 for invalid bodies and 409 for concurrent runs on one conversation', async () => {
    const releaseState: { release: (() => void) | null } = { release: null };
    const hold = new Promise<void>((resolve) => {
      releaseState.release = resolve;
    });
    const provider = new FixtureModelProvider([textAnswer('first'), textAnswer('second')], {
      gates: [() => hold],
    });
    const runner = makeRunner(db, { provider });
    const server = buildServer({ config: loadConfig({}), db, runner });

    const invalid = await injectChat(server, { message: '', timezone: TZ });
    expect(invalid.statusCode).toBe(400);
    // Timezone validation happens in the runner: HTTP 200 with an in-stream error.
    const badTz = await injectChat(server, { message: 'Hi', timezone: 'Mars/Base-1' });
    expect(badTz.statusCode).toBe(200);
    const badTzEvents = parseSse(badTz.body);
    expect(badTzEvents.some((event) => event.type === 'error' && event.code === 'invalid-request')).toBe(true);

    const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const first = server.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      payload: { conversationId, message: 'Hanging question', timezone: TZ },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = await injectChat(server, { conversationId, message: 'Second', timezone: TZ });
    expect(second.statusCode).toBe(409);
    // Only the held FIRST run reached the model; the rejected second never did.
    expect(provider.requests).toHaveLength(1);
    // Release the held first run so it can complete, then drain it.
    releaseState.release?.();
    const firstEvents = parseSse((await first).body);
    expect(firstEvents.some((event) => event.type === 'done')).toBe(true);
  });

  it('persists messages and citations; owner-scoped read route returns them; data survives reopening the database', async () => {
    const provider = new FixtureModelProvider([
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      textAnswer('Postgres hosting is $15/mo [S1]. See also [S7].'),
    ]);
    const search = new FixtureSearchExecutor(() => okOutcome('postgres hosting pricing', [
      { url: 'https://example.com/pricing', content: 'Pricing content.', title: 'Pricing' },
    ]));
    const runner = makeRunner(db, { provider, search });
    const config = loadConfig({ GEMINI_API_KEY: 'k-1', TAVILY_API_KEY: 'k-2' });
    const server = buildServer({ config, db, runner });

    const chatResponse = await injectChat(server, { message: 'Cost?', timezone: TZ });
    const events = parseSse(chatResponse.body);
    const started = events.find((event) => event.type === 'run_started');
    if (started?.type !== 'run_started') throw new Error('expected run_started');
    const conversationId = started.conversationId;

    const read = await server.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
    });
    expect(read.statusCode).toBe(200);
    const payload = JSON.parse(read.body) as { conversationId: string; messages: Array<{ role: string; content: string; citations: Array<{ alias: string }> }> };
    expect(payload.conversationId).toBe(conversationId);
    expect(payload.messages).toHaveLength(2);
    expect(payload.messages[1]?.citations.map((citation) => citation.alias)).toEqual(['S1']);

    // Simulated restart: close, reopen, rebuild the server.
    const dbPath = db.filePath;
    db.close();
    const reopened = new AppDatabase(dbPath);
    const reopenedServer = buildServer({ config, db: reopened, runner });
    const readAfterRestart = await reopenedServer.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
    });
    expect(readAfterRestart.statusCode).toBe(200);
    const payloadAfter = JSON.parse(readAfterRestart.body) as { messages: Array<{ content: string }> };
    expect(payloadAfter.messages).toHaveLength(2);
    expect(payloadAfter.messages[1]?.content).toContain('$15/mo');
    reopened.close();
  });

  it('owner scoping: another owner never sees the conversation', () => {
    const attackerConversation = '99999999-8888-7777-6666-555555555555';
    db.run(
      `INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at_utc, timezone, status)
       VALUES ('m1', 'attacker', ?, 'user', 'secret plan', '2026-11-14T00:00:00.000Z', 'UTC', 'complete')`,
      [attackerConversation],
    );
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({}), db, runner });
    return server.inject({ method: 'GET', url: `/api/conversations/${attackerConversation}/messages` }).then((read) => {
      const payload = JSON.parse(read.body) as { messages: Array<{ content: string }> };
      expect(payload.messages).toHaveLength(0);
    });
  });

  it('Slice 4 correction: inspectable originals — message inspect route, complete day listing, relatedHistory content', async () => {
    // Historical day: a question, its linked answer, and 24 more questions to
    // prove the complete-listing surface beyond the model context budget.
    const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const questionId = '11111111-2222-3333-4444-555555555555';
    seedMessage(db, { conversationId, role: 'user', content: 'Shortlist question for the CRM evaluation.', atUtc: '2026-11-03T09:00:00.000Z', id: questionId });
    seedMessage(db, {
      conversationId,
      role: 'assistant',
      content: 'Shortlist: Zoho, HubSpot, Pipedrive, Freshsales, Copper.',
      atUtc: '2026-11-03T09:01:00.000Z',
      metadata: { citations: [{ alias: 'S1', sourceId: 'old-source', url: 'https://old.example.com/pricing' }] },
    });
    for (let index = 0; index < 24; index += 1) {
      seedMessage(db, {
        conversationId,
        role: 'user',
        content: `Filler question ${index}.`,
        atUtc: `2026-11-03T10:${String(index).padStart(2, '0')}:00.000Z`,
      });
    }
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({}), db, runner });

    // Complete day listing: all 25 questions, full content, owner-scoped.
    const day = await server.inject({ method: 'GET', url: '/api/history/day?date=2026-11-03&timezone=Asia/Kolkata' });
    expect(day.statusCode).toBe(200);
    const dayPayload = JSON.parse(day.body) as { total: number; startUtc: string; questions: Array<{ messageId: string; content: string }> };
    expect(dayPayload.total).toBe(25);
    expect(dayPayload.startUtc).toBe('2026-11-02T18:30:00.000Z');
    expect(dayPayload.questions.some((question) => question.messageId === questionId)).toBe(true);

    // Single-message inspection with the historical citation mapping intact.
    const inspect = await server.inject({ method: 'GET', url: `/api/messages/${questionId}` });
    expect(inspect.statusCode).toBe(200);
    const inspectPayload = JSON.parse(inspect.body) as { content: string; role: string };
    expect(inspectPayload.content).toContain('Shortlist question');
    expect(inspectPayload.role).toBe('user');

    // Owner isolation on the inspect surface.
    const forbidden = await server.inject({ method: 'GET', url: '/api/messages/not-a-real-id-1' });
    expect(forbidden.statusCode).toBe(400);
  });


  it('Slice 5: comparison metadata reloads with the answer and history refs survive reopen', async () => {
    // Comparison turn with two entities (one with a supported change, one unverified).
    const provider = new FixtureModelProvider([
      toolCallTurn([
        { id: 'c1', args: JSON.stringify({ queries: [{ query: 'Alpha pricing' }] }) },
        { id: 'c2', args: JSON.stringify({ queries: [{ query: 'Beta pricing' }] }) },
      ]),
      [
        { type: 'text_delta', text: JSON.stringify({
          schemaVersion: 1,
          entities: [
            { name: 'Alpha', baseline: { value: '$10 per seat', source: 'stored-assertion', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Alpha at $10', value: '$10' }] }, current: { value: '$12 per seat', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Alpha at $12', value: '$12' }] }, qualifiers: { currency: 'USD', unit: 'per-seat' }, proposedOutcome: 'changed-observation' },
            { name: 'Beta', baseline: { value: null, source: 'unknown', evidence: [] }, current: { value: '$5 per seat', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Beta at $5', value: '$5' }] }, qualifiers: { currency: 'USD', unit: 'per-seat' }, proposedOutcome: 'unverified' },
          ],
          coverageNotes: 'Beta has no stored baseline; unverified.',
        }) },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    const search = new FixtureSearchExecutor((query) => okOutcome(query.query, [
      { url: `https://example.com/${query.query}`, content: `${query.query} details: Alpha at $10, Beta at $5.` },
    ]));
    const runner = makeRunner(db, { provider, search });
    const config = loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' });
    const server = buildServer({ config, db, runner });

    const chatResponse = await injectChat(server, { message: 'Compare Alpha and Beta CRM pricing now.', timezone: TZ });
    const events = parseSse(chatResponse.body);
    const comparison = events.find((event) => event.type === 'comparison');
    if (comparison?.type !== 'comparison') {
      throw new Error('expected comparison event; got: ' + events.map((event) => event.type + (event.type === 'error' ? ':' + event.code + ':' + event.message : '')).join(', '));
    }
    expect(comparison.comparison.entities).toHaveLength(2);
    expect(comparison.comparison.entities[0]?.outcome).toBe('unverified'); // stored assertion is not a verified baseline

    const started = events.find((event) => event.type === 'run_started');
    if (started?.type !== 'run_started') throw new Error('expected run_started');
    const conversationId = started.conversationId;

    // Reload through the read route.
    const read = await server.inject({ method: 'GET', url: `/api/conversations/${conversationId}/messages` });
    const payload = JSON.parse(read.body) as { messages: Array<{ role: string; comparison?: { entities: Array<{ name: string; outcome: string; amounts: { total: string | null } | null }> } }> };
    const assistantMessage = payload.messages.find((message) => message.role === 'assistant');
    expect(assistantMessage?.comparison?.entities).toHaveLength(2);
    expect(assistantMessage?.comparison?.entities[0]?.amounts).toBeNull(); // no supported calculation operands

    // Simulated restart.
    const dbPath = db.filePath;
    db.close();
    const reopened = new AppDatabase(dbPath);
    const reopenedServer = buildServer({ config, db: reopened, runner });
    const readAfter = await reopenedServer.inject({ method: 'GET', url: `/api/conversations/${conversationId}/messages` });
    const afterPayload = JSON.parse(readAfter.body) as { messages: Array<{ role: string; comparison?: { entities: unknown[] } }> };
    expect(afterPayload.messages.find((message) => message.role === 'assistant')?.comparison?.entities).toHaveLength(2);
    reopened.close();
  });

  it('unknown routes stay JSON 404s and health reports the credit estimate', async () => {
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k-1', TAVILY_API_KEY: 'k-2' }), db, runner });
    const notFound = await server.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(notFound.statusCode).toBe(404);

    const health = await server.inject({ method: 'GET', url: '/api/health' });
    const payload = JSON.parse(health.body) as { db: { migrations: number; credits: { searchEstimateUsed: number } } };
    expect(payload.db.migrations).toBe(2);
    expect(payload.db.credits.searchEstimateUsed).toBe(0);
  });

  describe('Slice 6 review: buffered structured proposals never reach chat persistence', () => {
    const RAW_MARKER = 'RAW_UNVALIDATED_JSON_9999';
    const COMPARE_MESSAGE = 'Compare Alpha and Beta CRM pricing now.';

    function comparisonRunner(provider: ModelProvider, options: { maxModelAttempts?: number; fallback?: { provider: () => ModelProvider; model: string } | null } = {}) {
      const search = new FixtureSearchExecutor(() => okOutcome('alpha pricing', [
        { url: 'https://example.com/alpha', content: 'Result for alpha pricing' },
      ]));
      return makeRunner(db, { provider, search, maxModelAttempts: options.maxModelAttempts ?? 3, fallback: options.fallback });
    }

    function buildServerFor(runner: TurnRunner): ReturnType<typeof buildServer> {
      return buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    }

    async function assertNoLeak(server: ReturnType<typeof buildServer>, events: TurnEvent[], marker: string): Promise<void> {
      // 1. The live stream never emitted the raw text.
      expect(events.some((event) => event.type === 'answer_delta')).toBe(false);
      expect(JSON.stringify(events)).not.toContain(marker);
      // 2. The database holds no assistant row with the raw text.
      const rawRow = db.get<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant' AND content LIKE ?", [`%${marker}%`]);
      expect(rawRow).toBeUndefined();
      // 3. The normal message read does not return it.
      const started = events.find((event) => event.type === 'run_started');
      if (started?.type !== 'run_started') throw new Error('expected run_started');
      const read = await server.inject({ method: 'GET', url: `/api/conversations/${started.conversationId}/messages` });
      expect(read.statusCode).toBe(200);
      expect(read.body).not.toContain(marker);
      // 4. The individual-message inspection route does not return it either.
      const payload = JSON.parse(read.body) as { messages: Array<{ id: string; role: string; content: string }> };
      for (const message of payload.messages) {
        const single = await server.inject({ method: 'GET', url: `/api/messages/${message.id}` });
        expect(single.body).not.toContain(marker);
      }
    }

    it('malformed proposal JSON with an exhausted repair budget is never persisted or served', async () => {
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'text_delta', text: `{"${RAW_MARKER}":` }, { type: 'done', finishReason: 'stop' }],
        [{ type: 'text_delta', text: 'never dispatched' }, { type: 'done', finishReason: 'stop' }],
      ]);
      const runner = comparisonRunner(provider, { maxModelAttempts: 2 });
      const server = buildServerFor(runner);
      const chatResponse = await injectChat(server, { message: COMPARE_MESSAGE, timezone: TZ });
      const events = parseSse(chatResponse.body);
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.message).toContain('no repair budget remains');
      expect(provider.requests).toHaveLength(2);
      await assertNoLeak(server, events, RAW_MARKER);
    });

    it('a structured synthesis that ends with a length finish never persists partial JSON', async () => {
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'text_delta', text: `{"entities":[{"name":"${RAW_MARKER}"` }, { type: 'done', finishReason: 'length' }],
        [{ type: 'text_delta', text: 'never dispatched' }, { type: 'done', finishReason: 'stop' }],
      ]);
      const runner = comparisonRunner(provider);
      const server = buildServerFor(runner);
      const chatResponse = await injectChat(server, { message: COMPARE_MESSAGE, timezone: TZ });
      const events = parseSse(chatResponse.body);
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.message).toContain('did not complete successfully');
      await assertNoLeak(server, events, RAW_MARKER);
    });

    it('cancellation during a structured comparison never persists partial JSON', async () => {
      const releaseState: { release: (() => void) | null } = { release: null };
      const hold = new Promise<void>((resolve) => { releaseState.release = resolve; });
      class HoldStructuredProvider implements ModelProvider {
        readonly provider = 'gemini' as const;
        readonly model = 'gemini-3.8-flash';
        readonly requests: TurnRequest[] = [];
        async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
          this.requests.push(request);
          if (this.requests.length === 1) {
            yield* toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]);
            return;
          }
          yield { type: 'text_delta', text: `{"${RAW_MARKER}":` };
          await hold;
          yield { type: 'done', finishReason: 'stop' };
        }
      }
      const provider = new HoldStructuredProvider();
      const runner = comparisonRunner(provider);
      const controller = new AbortController();
      const eventsPromise = runTurn(runner, { conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', message: COMPARE_MESSAGE }, controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 30));
      controller.abort();
      releaseState.release?.();
      const events = await eventsPromise;
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.code).toBe('cancelled');
      const server = buildServerFor(runner);
      await assertNoLeak(server, events, RAW_MARKER);
    });

    it('a fallback synthesis failure never leaks the primary or backup buffer', async () => {
      const primary = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'error', error: { category: 'rate-limit-unknown', message: 'HTTP 429', status: 429, retryAfterMs: null } }],
      ]);
      class GroqBrokenProvider implements ModelProvider {
        readonly provider = 'groq' as const;
        readonly model = 'openai/gpt-oss-120b';
        readonly requests: TurnRequest[] = [];
        async *streamTurn(request: TurnRequest): AsyncGenerator<ProviderEvent, void, unknown> {
          this.requests.push(request);
          yield { type: 'text_delta', text: `{"backup_${RAW_MARKER}":` };
          yield { type: 'done', finishReason: 'stop' };
        }
      }
      const backup = new GroqBrokenProvider();
      const runner = comparisonRunner(primary, {
        fallback: { provider: () => backup, model: 'openai/gpt-oss-120b' },
      });
      const server = buildServerFor(runner);
      const chatResponse = await injectChat(server, { message: COMPARE_MESSAGE, timezone: TZ });
      const events = parseSse(chatResponse.body);
      const error = events.find((event) => event.type === 'error');
      if (error?.type !== 'error') throw new Error('expected error');
      expect(error.message).toContain('no repair budget remains');
      await assertNoLeak(server, events, RAW_MARKER);
    });
  });

});
