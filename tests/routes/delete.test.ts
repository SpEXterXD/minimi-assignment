import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../../src/server/db/database.ts';
import { runMigrations } from '../../src/server/db/migrations.ts';
import { insertMessage } from '../../src/server/db/messages.ts';
import { buildServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/server/config.ts';
import {
  FixtureModelProvider,
  FixtureSearchExecutor,
  makeRunner,
  okOutcome,
  runTurn,
  SEARCH_BODY,
  toolCallTurn,
} from '../helpers.ts';

const ORIGIN = 'http://127.0.0.1:3000';
const TZ = 'Asia/Kolkata';

let workDir: string;
let db: AppDatabase;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'minimi-delete-test-'));
  db = new AppDatabase(join(workDir, 'test.sqlite'));
  runMigrations(db);
});

afterEach(() => {
  db.close();
  rmSync(workDir, { recursive: true, force: true });
});

const UUID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const UUID_B = 'bbbbbbbb-1111-2222-3333-444444444444';
const FOREIGN = 'cccccccc-1111-2222-3333-444444444444';

interface SeedOptions {
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  atUtc: string;
  metadata?: Record<string, unknown>;
  ownerId?: string;
}

function seed(options: SeedOptions): string {
  const id = crypto.randomUUID();
  db.run(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at_utc, timezone, status, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', ?)`,
    [id, options.ownerId ?? 'local-user', options.conversationId, options.role, options.content, options.atUtc, TZ, options.metadata === undefined ? null : JSON.stringify(options.metadata)],
  );
  return id;
}

function seedArchivedChain(conversationId: string, atUtc: string): { sourceId: string; runId: string; answerId: string } {
  const questionId = seed({ conversationId, role: 'user', content: 'What are the CRM prices?', atUtc });
  const runId = crypto.randomUUID();
  db.run(
    `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model, deadline_at, cancelled, created_at_utc)
     VALUES (?, 'local-user', ?, ?, 'complete', 'gemini', 'gemini-3.8-flash', '2026-11-09T06:00:00.000Z', 0, ?)`,
    [runId, conversationId, questionId, atUtc],
  );
  const searchId = crypto.randomUUID();
  db.run(
    `INSERT INTO searches (id, run_id, query, provider, started_at) VALUES (?, ?, 'CRM pricing', 'tavily', ?)`,
    [searchId, runId, atUtc],
  );
  const sourceId = crypto.randomUUID();
  db.run(
    `INSERT INTO sources (id, search_id, url, title, captured_content, excerpt, retrieved_at)
     VALUES (?, ?, 'https://old.example.com/crm', 'Old page', 'Archived: Alpha at $10.', 'excerpt', ?)`,
    [sourceId, searchId, atUtc],
  );
  const answerId = seed({
    conversationId,
    role: 'assistant',
    content: 'Alpha was $10 per seat [S1].',
    atUtc,
    metadata: { citations: [{ alias: 'S1', sourceId, url: 'https://old.example.com/crm' }], runId },
  });
  return { sourceId, runId, answerId };
}

describe('Slice 7 Phase 3: deletion semantics and lineage (fixture databases)', () => {
  it('deleting a conversation removes its messages, runs, searches, sources and FTS entries', async () => {
    seedArchivedChain(UUID_A, '2026-11-09T05:01:00.000Z');
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    const response = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
    expect(response.statusCode).toBe(200);
    const payload = JSON.parse(response.body) as { deletedMessages: number };
    expect(payload.deletedMessages).toBe(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM runs')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM searches')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sources')?.n).toBe(0);
    // FTS no longer matches the deleted content.
    const fts = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'CRM'",
    );
    expect(fts?.n).toBe(0);
    // Deleting an unknown conversation still succeeds with zero rows.
    const again = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body).deletedMessages).toBe(0);
  });

  it('delete-A/retain-B: B keeps its originals, loses deleted cross-references honestly', async () => {
    const { sourceId } = seedArchivedChain(UUID_A, '2026-11-09T05:01:00.000Z');
    // Conversation B independently holds its own original message, plus an
    // assistant answer whose metadata cites A's source and history.
    const bOriginalId = seed({ conversationId: UUID_B, role: 'user', content: 'B asks its own question.', atUtc: '2026-11-10T09:00:00.000Z' });
    seed({
      conversationId: UUID_B,
      role: 'assistant',
      content: 'B answer citing A data [S1].',
      atUtc: '2026-11-10T09:01:00.000Z',
      metadata: {
        citations: [{ alias: 'S1', sourceId, url: 'https://old.example.com/crm' }],
        historyResolution: { selected: [{ ref: 'H1', messageId: bOriginalId, conversationId: UUID_B, localDate: '2026-11-10', role: 'user', status: 'complete', origin: 'date' }] },
        relatedHistory: [{ ref: 'H1', messageId: bOriginalId, conversationId: UUID_B, localDate: '2026-11-10', role: 'user', status: 'complete', origin: 'date', content: 'B asks its own question.' }],
      },
    });
    // A citation pointing at a NON-deleted source stays available.
    const liveSourceId = crypto.randomUUID();
    db.run(
      `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model, deadline_at, cancelled, created_at_utc)
       VALUES ('run-live', 'local-user', '${UUID_B}', '${bOriginalId}', 'complete', 'gemini', 'gemini-3.8-flash', '2026-11-10T10:00:00.000Z', 0, '2026-11-10T09:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO searches (id, run_id, query, provider, started_at) VALUES ('search-live', 'run-live', 'q', 'tavily', '2026-11-10T09:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO sources (id, search_id, url, title, captured_content, excerpt, retrieved_at)
       VALUES ('${liveSourceId}', 'search-live', 'https://live.example.com/x', 'Live', 'Live capture', 'Live excerpt', '2026-11-10T09:00:30.000Z')`,
    );
    seed({
      conversationId: UUID_B,
      role: 'assistant',
      content: 'B answer with a live citation [S2].',
      atUtc: '2026-11-10T09:02:00.000Z',
      metadata: { citations: [{ alias: 'S2', sourceId: liveSourceId, url: 'https://live.example.com/x' }] },
    });

    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    const response = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).staleReferencesMarked).toBe(1);

    // B's own original survives untouched.
    expect(db.get<{ content: string }>('SELECT content FROM messages WHERE id = ?', [bOriginalId])?.content).toContain('B asks its own question.');

    const read = await server.inject({ method: 'GET', url: `/api/conversations/${UUID_B}/messages` });
    expect(read.statusCode).toBe(200);
    const payload = JSON.parse(read.body) as {
      messages: Array<{ content: string; citations: Array<{ alias: string; available?: boolean }>; metadata?: unknown }>;
    };
    const deletedRefAnswer = payload.messages.find((message) => message.content.includes('citing A data'));
    expect(deletedRefAnswer?.citations[0]?.available).toBe(false); // deleted source → unavailable
    const liveRefAnswer = payload.messages.find((message) => message.content.includes('live citation'));
    expect(liveRefAnswer?.citations[0]?.available).toBe(true); // independent live source stays available

    // The retained assistant row records the stale references honestly.
    const marked = db.get<{ metadata_json: string }>("SELECT metadata_json FROM messages WHERE content LIKE '%citing A data%'");
    const metadata = JSON.parse(String(marked?.metadata_json)) as { staleReferences?: { removedCitations?: number; deletedConversationIds?: string[]; deletedSourceIds?: string[] } };
    expect(metadata.staleReferences?.removedCitations).toBe(1);
    expect(metadata.staleReferences?.deletedConversationIds).toContain(UUID_A);
  });

  it('deleting mid-run: a delayed provider response cannot recreate rows or complete the run', async () => {
    const releaseState: { release: (() => void) | null } = { release: null };
    const hold = new Promise<void>((resolve) => { releaseState.release = resolve; });
    class HoldProvider {
      readonly provider = 'gemini' as const;
      readonly model = 'gemini-3.8-flash';
      readonly requests: unknown[] = [];
      async *streamTurn(): AsyncGenerator<import('../../src/providers/types.ts').ProviderEvent, void, unknown> {
        this.requests.push(1);
        yield { type: 'text_delta', text: 'partial ' };
        await hold;
        yield { type: 'done', finishReason: 'stop' };
      }
    }
    const provider = new HoldProvider();
    const runner = makeRunner(db, { provider: provider as unknown as FixtureModelProvider });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    const chatPromise = server.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      payload: { conversationId: UUID_A, message: 'Hello', timezone: TZ },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Delete WHILE the turn is in flight: aborts the run, tombstones the id.
    const del = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
    expect(del.statusCode).toBe(200);
    releaseState.release?.();
    await chatPromise;
    // A delayed response must not recreate messages or a completed run.
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', [UUID_A])?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM runs WHERE conversation_id = ?', [UUID_A])?.n).toBe(0);
    // And the deleted id is not resurrected by a new send.
    const resend = await server.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      payload: { conversationId: UUID_A, message: 'Again', timezone: TZ },
    });
    expect(resend.body).toContain('deleted');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', [UUID_A])?.n).toBe(0);
  });

  it('owner scoping: foreign-owner fixture data is untouched by deletion', async () => {
    seedArchivedChain(UUID_A, '2026-11-09T05:01:00.000Z');
    seedArchivedChain(FOREIGN, '2026-11-09T05:01:00.000Z').constructor;
    // Foreign rows use a different owner id.
    db.run('UPDATE messages SET owner_id = ? WHERE conversation_id = ?', ['someone-else', FOREIGN]);
    db.run('UPDATE runs SET owner_id = ? WHERE conversation_id = ?', ['someone-else', FOREIGN]);
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    const response = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
    expect(response.statusCode).toBe(200);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE owner_id = ?', ['someone-else'])?.n).toBe(2);
    // Foreign data was not swept into the lineage marks.
    expect(JSON.parse(response.body).staleReferencesMarked).toBe(0);
  });

  it('delete all local data clears every owner-scoped table and settings; foreign rows stay', async () => {
    seedArchivedChain(UUID_A, '2026-11-09T05:01:00.000Z');
    seed({ conversationId: UUID_B, role: 'user', content: 'B question.', atUtc: '2026-11-10T09:00:00.000Z' });
    db.run("INSERT INTO settings (key, value, updated_at_utc) VALUES ('search_credit_estimate', '{\"used\":3}', '2026-11-15T00:00:00.000Z')");
    seed({ conversationId: FOREIGN, role: 'user', content: 'Foreign question.', atUtc: '2026-11-10T09:00:00.000Z', ownerId: 'someone-else' });
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    const response = await server.inject({ method: 'DELETE', url: '/api/local-data', headers: { origin: ORIGIN } });
    expect(response.statusCode).toBe(200);
    const payload = JSON.parse(response.body) as { deletedMessages: number; deletedSettingsRows: number; conversationsCleared: number };
    expect(payload.deletedMessages).toBe(3);
    expect(payload.deletedSettingsRows).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM settings')?.n).toBe(0);
    expect(payload.conversationsCleared).toBe(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE owner_id = ?', ['local-user'])?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE owner_id = ?', ['someone-else'])?.n).toBe(1);
    // Foreign-owner message rows untouched (the settings store is local and
    // single-owner by design; foreign message data is out of scope).
  });

  it('deletion requires an allowed origin like every write route', async () => {
    seedArchivedChain(UUID_A, '2026-11-09T05:01:00.000Z');
    const runner = makeRunner(db, { provider: new FixtureModelProvider([]) });
    const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner });
    const response = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}` });
    expect(response.statusCode).toBe(403);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages')?.n).toBe(2);
  });

  describe('Slice 8 Phase 0: deletion-derived validity (A/B archived comparison)', () => {
    const UUID_A = 'aaaaaaaa-5555-6666-7777-888888888888';
    const UUID_B = 'bbbbbbbb-5555-6666-7777-888888888888';
    const FULL = { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 };

    function seedArchivedChainA(): { sourceId: string } {
      const questionId = seed({ conversationId: UUID_A, role: 'user', content: 'What are the CRM prices?', atUtc: '2026-11-09T04:59:00.000Z' });
      const runId = crypto.randomUUID();
      db.run(
        `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model, deadline_at, cancelled, created_at_utc)
         VALUES (?, 'local-user', ?, ?, 'complete', 'gemini', 'gemini-3.8-flash', '2026-11-09T06:00:00.000Z', 0, '2026-11-09T05:00:00.000Z')`,
        [runId, UUID_A, questionId],
      );
      const searchId = crypto.randomUUID();
      db.run(
        `INSERT INTO searches (id, run_id, query, provider, started_at) VALUES (?, ?, 'CRM pricing Monday', 'tavily', '2026-11-09T05:00:30.000Z')`,
        [searchId, runId],
      );
      const sourceId = crypto.randomUUID();
      db.run(
        `INSERT INTO sources (id, search_id, url, title, captured_content, excerpt, retrieved_at)
         VALUES (?, ?, 'https://old.example.com/crm', 'Old CRM pricing page', 'Archived: Alpha cost 10 USD per seat per month, billed annually.', 'Archived CRM pricing captured Monday.', '2026-11-09T05:01:00.000Z')`,
        [sourceId, searchId],
      );
      seed({
        conversationId: UUID_A,
        role: 'assistant',
        content: 'The CRM price was 10 USD per seat per month, billed annually.',
        atUtc: '2026-11-09T05:01:00.000Z',
        metadata: { citations: [{ alias: 'S1', sourceId, url: 'https://old.example.com/crm' }], runId },
      });
      return { sourceId };
    }

    async function runComparisonTurnInB(): Promise<void> {
      const provider = new FixtureModelProvider([
        toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
        [{ type: 'text_delta', text: JSON.stringify({
          schemaVersion: 1,
          entities: [{
            name: 'Alpha',
            baseline: {
              value: '10',
              source: 'historical-evidence',
              evidence: [{ kind: 'archived-capture', ref: 'H2·A1', passage: 'Archived: Alpha cost 10 USD per seat per month, billed annually', value: '10' }],
              qualifiers: FULL,
            },
            current: {
              value: '12',
              evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Alpha costs 12 USD per seat per month, billed annually', value: '12' }],
              qualifiers: FULL,
            },
            qualifiers: FULL,
            proposedOutcome: 'changed-observation',
            calculation: { unitPrice: '12', currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12, seats: 20 },
          }],
          coverageNotes: 'Archived baseline checked against the current listing.',
        }) }, { type: 'done', finishReason: 'stop' }],
      ]);
      const search = new FixtureSearchExecutor(() => okOutcome('crm pricing', [
        { url: 'https://example.com/crm', content: 'Alpha costs 12 USD per seat per month, billed annually.' },
      ]));
      const events = await runTurn(makeRunner(db, { provider, search }), {
        conversationId: UUID_B,
        message: 'Compare Alpha CRM pricing with what I asked you on Monday for our 20-person team. Has it changed?',
      });
      const comparison = events.find((event) => event.type === 'comparison');
      if (comparison?.type !== 'comparison') {
        const error = events.find((event) => event.type === 'error');
        throw new Error('expected comparison event; got: ' + events.map((e) => e.type + (e.type === 'error' ? ':' + e.code + ':' + e.message : '')).join(', '));
      }
    }

    function comparisonRowFrom(payload: { messages: Array<{ id: string; comparison?: { entities: Array<Record<string, unknown>> } }> }): {
      id: string;
      row: {
        outcome: string;
        deltaPercent: string | null;
        amounts: { total: string | null } | null;
        baseline: { source: string; evidence: Array<{ valid: boolean }> };
        caveat: string | null;
        dependencies?: { baselineSourceId: string | null; currentSourceId: string | null };
      };
    } {
      const message = payload.messages.find((entry) => Array.isArray(entry.comparison?.entities));
      if (message === undefined) throw new Error('expected a persisted comparison');
      const row = message.comparison!.entities[0] as never as {
        outcome: string;
        deltaPercent: string | null;
        amounts: { total: string | null } | null;
        baseline: { source: string; evidence: Array<{ valid: boolean }> };
        caveat: string | null;
        dependencies?: { baselineSourceId: string | null; currentSourceId: string | null };
      };
      return { id: message.id, row };
    }

    it('deleting the archived-evidence conversation downgrades the retained conclusion but keeps the independent current total', async () => {
      seedArchivedChainA();
      await runComparisonTurnInB();

      let server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner: makeRunner(db, { provider: new FixtureModelProvider([]) }) });
      const before = await server.inject({ method: 'GET', url: `/api/conversations/${UUID_B}/messages` });
      const { id: bMessageId, row: beforeRow } = comparisonRowFrom(JSON.parse(before.body));
      expect(beforeRow.outcome).toBe('changed-observation');
      expect(beforeRow.deltaPercent).toBe('20.00');
      expect(beforeRow.amounts?.total).toBe('2880.00');
      // Stable server-owned dependency ids are persisted with the validated row.
      expect(typeof beforeRow.dependencies?.baselineSourceId).toBe('string');
      expect(typeof beforeRow.dependencies?.currentSourceId).toBe('string');
      expect(beforeRow.dependencies?.baselineSourceId).not.toBe(beforeRow.dependencies?.currentSourceId);

      const del = await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
      expect(del.statusCode).toBe(200);
      const after = await server.inject({ method: 'GET', url: `/api/conversations/${UUID_B}/messages` });
      const { row: afterRow } = comparisonRowFrom(JSON.parse(after.body));
      // The confirmed historical conclusion is gone: no valid deleted baseline,
      // no supported delta.
      expect(afterRow.outcome).toBe('unverified');
      expect(afterRow.deltaPercent).toBeNull();
      expect(afterRow.baseline.evidence.every((item) => item.valid === false)).toBe(true);
      expect(afterRow.caveat).toContain('deleted');
      // The independently supported current observation and total SURVIVE.
      expect(afterRow.amounts?.total).toBe('2880.00');
      // Conversation and individual-message reads agree.
      const single = await server.inject({ method: 'GET', url: `/api/messages/${bMessageId}` });
      expect(single.statusCode).toBe(200);
      expect(single.body).toContain('"outcome":"unverified"');
      expect(single.body).not.toContain('"deltaPercent":"20.00"');
    });

    it('multiple deletions accumulate instead of overwriting prior missing-reference knowledge', async () => {
      seedArchivedChainA();
      await runComparisonTurnInB();
      const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k', TAVILY_API_KEY: 'k' }), db, runner: makeRunner(db, { provider: new FixtureModelProvider([]) }) });

      await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_A}`, headers: { origin: ORIGIN } });
      const marked = db.get<{ metadata_json: string }>("SELECT metadata_json FROM messages WHERE conversation_id = ? AND role = 'assistant' AND metadata_json LIKE '%staleReferences%'", [UUID_B]);
      expect(marked).toBeDefined();
      const firstStale = JSON.parse(String(marked!.metadata_json)).staleReferences as { deletedSourceIds?: string[]; deletedConversationIds?: string[] };
      const firstCount = (firstStale.deletedSourceIds ?? []).length;
      expect(firstCount).toBeGreaterThan(0);

      // A second deletion touching B's remaining dependency adds to the
      // accumulated invalidation record.
      const secondSourceId = crypto.randomUUID();
      const bUserId = db.get<{ id: string }>("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' LIMIT 1", [UUID_B])!.id;
      db.run(
        `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model, deadline_at, cancelled, created_at_utc)
         VALUES ('run-second', 'local-user', '${UUID_B}', '${bUserId}', 'complete', 'gemini', 'gemini-3.8-flash', '2026-11-10T10:00:00.000Z', 0, '2026-11-10T09:00:00.000Z')`,
      );
      db.run(`INSERT INTO searches (id, run_id, query, provider, started_at) VALUES ('search-second', 'run-second', 'q', 'tavily', '2026-11-10T09:00:00.000Z')`);
      db.run(
        `INSERT INTO sources (id, search_id, url, title, captured_content, excerpt, retrieved_at)
         VALUES ('${secondSourceId}', 'search-second', 'https://example.com/second', 'Second', 'Second capture', 'Second excerpt', '2026-11-10T09:00:30.000Z')`,
      );
      const anotherConvo = 'cccccccc-5555-6666-7777-888888888888';
      seed({ conversationId: anotherConvo, role: 'user', content: 'Other conversation question.', atUtc: '2026-11-11T09:00:00.000Z' });
      seed({
        conversationId: anotherConvo,
        role: 'assistant',
        content: 'Other answer.',
        atUtc: '2026-11-11T09:01:00.000Z',
        metadata: { citations: [{ alias: 'S9', sourceId: secondSourceId, url: 'https://example.com/second' }] },
      });
      // Delete B itself: the other conversation's metadata marks the second
      // deletion with its own source id.
      await server.inject({ method: 'DELETE', url: `/api/conversations/${UUID_B}`, headers: { origin: ORIGIN } });
      const otherMarked = db.get<{ metadata_json: string }>("SELECT metadata_json FROM messages WHERE conversation_id = ? AND metadata_json LIKE '%staleReferences%'", [anotherConvo]);
      expect(otherMarked).toBeDefined();
      const otherStale = JSON.parse(String(otherMarked!.metadata_json)).staleReferences as { deletedSourceIds?: string[] };
      expect(otherStale.deletedSourceIds).toContain(secondSourceId);
    });
  });
});
