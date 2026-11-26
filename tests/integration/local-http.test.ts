import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AppDatabase } from '../../src/server/db/database.ts';
import { runMigrations } from '../../src/server/db/migrations.ts';
import { buildServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/server/config.ts';
import { getRunById } from '../../src/server/db/runs.ts';
import {
  FixtureModelProvider,
  FixtureSearchExecutor,
  makeRunner,
  okOutcome,
  SEARCH_BODY,
  textAnswer,
  toolCallTurn,
} from '../helpers.ts';
import type { TurnEvent } from '../../src/shared/chat-events.ts';

/**
 * REAL loopback HTTP lifecycle tests (review finding 1). These use actual
 * sockets against test-owned listeners on ephemeral ports with per-scenario
 * databases and injected model/search fixtures — no model or search API is
 * contacted. They run under a SEPARATE vitest config (`npm run test:http`)
 * without the offline fetch boundary, which stays enforced for the default
 * unit suite. Only the test-owned listeners are closed.
 */

const ORIGIN = 'http://127.0.0.1:3000';
const serversToClose: Array<ReturnType<typeof buildServer>> = [];
const dbsToClose: AppDatabase[] = [];
const dirsToClose: string[] = [];

afterAll(async () => {
  for (const server of serversToClose) await server.close();
  for (const db of dbsToClose) db.close();
  // Best-effort cleanup: Windows can briefly lock freshly closed SQLite files.
  for (const dir of dirsToClose) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Leftover temp dirs are harmless.
    }
  }
});

interface Scenario {
  db: AppDatabase;
  baseUrl: string;
}

async function setupScenario(provider: FixtureModelProvider, search?: FixtureSearchExecutor): Promise<Scenario> {
  const dir = mkdtempSync(join(tmpdir(), 'minimi-http-scenario-'));
  dirsToClose.push(dir);
  const db = new AppDatabase(join(dir, 'scenario.sqlite'));
  dbsToClose.push(db);
  runMigrations(db);
  const runner = makeRunner(db, { provider, search });
  const server = buildServer({ config: loadConfig({ GEMINI_API_KEY: 'k-1', TAVILY_API_KEY: 'k-2' }), db, runner });
  serversToClose.push(server);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { db, baseUrl: `http://127.0.0.1:${port}` };
}

async function postChat(baseUrl: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  });
}

function parseEvents(text: string): TurnEvent[] {
  return text
    .split('\n\n')
    .filter((frame) => frame.startsWith('data:'))
    .map((frame) => JSON.parse(frame.slice(5).trim()) as TurnEvent);
}

describe('real loopback HTTP lifecycle (review finding 1)', () => {
  it('a normal request with a delayed fixture provider completes fully (no retroactive cancellation)', async () => {
    // 100 ms delayed provider: the request BODY completes long before the answer.
    const delayedProvider = new FixtureModelProvider([textAnswer('Delayed but complete answer.')], {
      gates: [async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }],
    });
    const { db, baseUrl } = await setupScenario(delayedProvider);
    const response = await postChat(baseUrl, { message: 'Hello there', timezone: 'UTC' });
    expect(response.status).toBe(200);
    const events = parseEvents(await response.text());
    expect(events.some((event) => event.type === 'done')).toBe(true);
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    const run = getRunById(db, 'local-user', done.runId);
    expect(run?.state).toBe('complete');
    expect(run?.cancelled).toBe(0);
  });

  it('a genuine mid-response client abort cancels the run and persists cancelled (not failed/complete)', async () => {
    const heldProvider = new FixtureModelProvider([textAnswer('This answer never arrives.')], {
      gates: [() => new Promise<void>(() => {})], // holds until the abort tears the stream down
    });
    const { db, baseUrl } = await setupScenario(heldProvider);
    const controller = new AbortController();
    const response = await postChat(baseUrl, { message: 'Abort me', timezone: 'UTC' }, controller.signal);
    expect(response.status).toBe(200);
    // Read until run_started arrives, then abort for real mid-response.
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('no body');
    const decoder = new TextDecoder();
    let buffer = '';
    let sawRunStarted = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('"type":"run_started"')) {
        sawRunStarted = true;
        break;
      }
    }
    expect(sawRunStarted).toBe(true);
    controller.abort();
    // Give the server a moment to classify and persist the cancelled state.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const runs = db.all<{ id: string; state: string; cancelled: number }>('SELECT id, state, cancelled FROM runs');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.state).toBe('cancelled');
    expect(runs[0]?.cancelled).toBe(1);
    // No complete assistant answer exists for an aborted run.
    const completeAssistant = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND status = 'complete'",
    );
    expect(completeAssistant?.n).toBe(0);
  });

  it('research flow with real HTTP completes with citations (tool calls + injected search)', async () => {
    const provider = new FixtureModelProvider([
      toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]),
      textAnswer('Postgres hosting is $15/mo [S1].'),
    ]);
    const search = new FixtureSearchExecutor(() => okOutcome('postgres hosting pricing', [
      { url: 'https://example.com/pricing', content: 'Pricing content.', title: 'Pricing' },
    ]));
    const { db, baseUrl } = await setupScenario(provider, search);
    const response = await postChat(baseUrl, { message: 'What does Postgres hosting cost?', timezone: 'UTC' });
    const events = parseEvents(await response.text());
    const types = events.map((event) => event.type);
    expect(types).toContain('sources');
    expect(types).toContain('answer_delta');
    expect(types).toContain('done');
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('expected done');
    expect(done.citations.length).toBeGreaterThan(0);
    const run = getRunById(db, 'local-user', done.runId);
    expect(run?.state).toBe('complete');
  });
});
