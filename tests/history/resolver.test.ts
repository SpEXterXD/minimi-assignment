import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { AppDatabase } from '../../src/server/db/database.ts';
import { runMigrations } from '../../src/server/db/migrations.ts';
import { insertMessage } from '../../src/server/db/messages.ts';
import { insertRun } from '../../src/server/db/runs.ts';
import { resolveReferences } from '../../src/server/history/resolver.ts';
import { buildHistoryBlock, looksLikePastedTranscript } from '../../src/server/history/assemble.ts';

let workDir: string;
let db: AppDatabase;

// Frozen clock: Saturday 2026-11-14 12:00 Asia/Kolkata (Nov 10 and Nov 3 are Tuesdays, Nov 9 is a Monday).
const NOW_KOLKATA = DateTime.fromISO('2026-11-14T12:00:00', { zone: 'Asia/Kolkata' });
const TZ = 'Asia/Kolkata';
const OWNER = 'local-user';

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'minimi-history-test-'));
  db = new AppDatabase(join(workDir, 'test.sqlite'));
  runMigrations(db);
});

afterEach(() => {
  db.close();
  rmSync(workDir, { recursive: true, force: true });
});

function seedMessage(input: {
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  atUtc: string;
  status?: 'complete' | 'failed' | 'cancelled' | 'pending';
  metadata?: Record<string, unknown>;
}): string {
  return insertMessage(db, {
    ownerId: OWNER,
    conversationId: input.conversationId,
    role: input.role,
    content: input.content,
    createdAtUtc: input.atUtc,
    timezone: TZ,
    status: input.status ?? 'complete',
    metadata: input.metadata ?? {},
  });
}

function seedRun(input: { userMessageId: string; state: string; conversationId: string }): string {
  const runId = `run-${Math.random().toString(36).slice(2, 10)}`;
  insertRun(db, {
    id: runId,
    ownerId: OWNER,
    conversationId: input.conversationId,
    userMessageId: input.userMessageId,
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    deadlineAtUtc: '2026-11-14T13:00:00.000Z',
    budgets: { maxModelAttempts: 3, maxSearchQueries: 12, turnDeadlineMs: 60000, maxContextChars: 6000 },
    createdAtUtc: '2026-11-14T12:00:00.000Z',
  });
  db.run('UPDATE runs SET state = ? WHERE id = ?', [input.state, runId]);
  return runId;
}

function resolve(message: string, conversationId = 'conv-main', timezone = TZ) {
  return resolveReferences({
    db,
    ownerId: OWNER,
    conversationId,
    message,
    now: NOW_KOLKATA,
    timezone,
  });
}

describe('reference resolver — challenge prompts under stored history', () => {
  it('challenge 1: "On Monday we shortlisted 5 CRM tools…" recovers the Monday episode, replacement and constraints', () => {
    const q1 = seedMessage({
      conversationId: 'conv-crm',
      role: 'user',
      content: 'On Monday we shortlisted 5 CRM tools for a 20-person sales team.',
      atUtc: '2026-11-09T05:00:00.000Z', // Monday 10:30 IST
    });
    const a1 = seedMessage({
      conversationId: 'conv-crm',
      role: 'assistant',
      content: 'Shortlisted for 20 seats: Zoho, HubSpot, Pipedrive, Freshsales, Attio.',
      atUtc: '2026-11-09T05:01:00.000Z',
    });
    const q2 = seedMessage({
      conversationId: 'conv-crm',
      role: 'user',
      content: 'Actually replace Attio with Copper — the team size stays 20 people.',
      atUtc: '2026-11-11T05:00:00.000Z',
    });
    const a2 = seedMessage({
      conversationId: 'conv-crm',
      role: 'assistant',
      content: 'Updated shortlist: Zoho, HubSpot, Pipedrive, Freshsales, Copper.',
      atUtc: '2026-11-11T05:01:00.000Z',
    });

    const resolution = resolve(
      'On Monday we shortlisted 5 CRM tools for a 20-person sales team. Has any of them changed pricing or shipped something big since?',
      'conv-crm',
    );
    expect(resolution.requested).toBe(true);
    expect(resolution.status).toBe('resolved');
    expect(resolution.windows.some((window) => window.localDate === '2026-11-09')).toBe(true);
    const ids = resolution.selected.map((record) => record.messageId);
    // Both the original shortlist episode AND its later revision are supplied.
    expect(ids).toContain(q1);
    expect(ids).toContain(a1);
    expect(ids).toContain(q2);
    expect(ids).toContain(a2);
    const answer = resolution.selected.find((record) => record.messageId === a1);
    expect(answer?.origin).toBe('adjacent');
  });

  it('challenge 2: "What did I ask you on 3 November?" returns the COMPLETE day set across conversations, including a UTC/local day boundary', () => {
    // 2026-11-02T20:00:00Z = 2026-11-03 01:30 IST → belongs to Nov 3 locally.
    const q1 = seedMessage({
      conversationId: 'conv-a',
      role: 'user',
      content: 'How do I index a large Postgres table?',
      atUtc: '2026-11-02T20:00:00.000Z',
    });
    seedMessage({
      conversationId: 'conv-a',
      role: 'assistant',
      content: 'Use CREATE INDEX CONCURRENTLY.',
      atUtc: '2026-11-02T20:01:00.000Z',
    });
    const q2 = seedMessage({
      conversationId: 'conv-b',
      role: 'user',
      content: 'What is a good boilerplate-free web framework?',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    // An unrelated Nov 2 IST question must NOT be in the Nov 3 window.
    seedMessage({
      conversationId: 'conv-a',
      role: 'user',
      content: 'Unrelated question asked on Nov 2 local time.',
      atUtc: '2026-11-02T04:00:00.000Z', // 09:30 IST Nov 2
    });

    const resolution = resolve('What did I ask you on 3 November? Is your answer still correct today?');
    expect(resolution.requested).toBe(true);
    expect(resolution.status).toBe('resolved');
    const window = resolution.windows.find((entry) => entry.localDate === '2026-11-03');
    expect(window?.startUtc).toBe('2026-11-02T18:30:00.000Z');
    expect(window?.endUtc).toBe('2026-11-03T18:30:00.000Z');
    const ids = resolution.selected.filter((record) => record.role === 'user').map((record) => record.messageId);
    expect(ids).toContain(q1);
    expect(ids).toContain(q2);
    expect(resolution.coverage.dateQuestionTotal).toBe(2);
    expect(resolution.coverage.dateQuestionReturned).toBe(2);
  });

  it('challenge 3: "Last Tuesday … Postgres hosting" resolves the single plausible Tuesday without a redundant question', () => {
    const q = seedMessage({
      conversationId: 'conv-pg',
      role: 'user',
      content: 'What should I look for in Postgres hosting for a small team?',
      atUtc: '2026-11-10T05:00:00.000Z', // Tuesday Nov 10
    });
    seedMessage({
      conversationId: 'conv-pg',
      role: 'assistant',
      content: 'Look for managed backups, PITR and connection pooling.',
      atUtc: '2026-11-10T05:01:00.000Z',
    });

    const resolution = resolve('Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?');
    expect(resolution.status).toBe('resolved');
    expect(resolution.clarification).toBeNull();
    expect(resolution.selected.some((record) => record.messageId === q)).toBe(true);
    const tuesdayWindows = resolution.windows.filter((window) => window.basis === 'weekday-phrase');
    expect(tuesdayWindows.map((window) => window.localDate)).toEqual(['2026-11-10', '2026-11-03']);
  });

  it('two plausible weekday episodes → ambiguous with one focused clarification (not a silent guess)', () => {
    seedMessage({
      conversationId: 'conv-t1',
      role: 'user',
      content: 'Postgres hosting options for a startup?',
      atUtc: '2026-11-03T05:00:00.000Z', // Tuesday Nov 3
    });
    seedMessage({
      conversationId: 'conv-t2',
      role: 'user',
      content: 'Postgres hosting backup strategy?',
      atUtc: '2026-11-10T05:00:00.000Z', // Tuesday Nov 10
    });
    const resolution = resolve('Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?');
    expect(resolution.status).toBe('ambiguous');
    expect(resolution.clarification?.options).toHaveLength(2);
    expect(resolution.clarification?.question).toContain('Which date');
  });

  it('mixed topics on the same weekday: the unrelated Tuesday episode is not selected', () => {
    seedMessage({
      conversationId: 'conv-x',
      role: 'user',
      content: 'Best keyboard for programming?',
      atUtc: '2026-11-10T05:00:00.000Z', // Tuesday Nov 10
    });
    const pg = seedMessage({
      conversationId: 'conv-pg',
      role: 'user',
      content: 'Postgres hosting decision for our team.',
      atUtc: '2026-11-03T05:00:00.000Z', // Tuesday Nov 3
    });
    const resolution = resolve('Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?');
    // The topic matches Nov 3 even though Nov 10 also holds a same-weekday question.
    expect(resolution.status).toBe('resolved');
    expect(resolution.selected.some((record) => record.messageId === pg)).toBe(true);
    expect(resolution.selected.every((record) => record.content.includes('Postgres') || record.role === 'assistant')).toBe(true);
  });

  it('same topic on an unrelated date is not pulled in by an explicit-date query', () => {
    seedMessage({
      conversationId: 'conv-a',
      role: 'user',
      content: 'How do I index a large Postgres table?',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    seedMessage({
      conversationId: 'conv-a',
      role: 'user',
      content: 'Postgres vacuum tuning question on another day.',
      atUtc: '2026-11-05T09:00:00.000Z',
    });
    const resolution = resolve('What did I ask you on 3 November?');
    const users = resolution.selected.filter((record) => record.role === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.content).toContain('index a large Postgres table');
  });
});

describe('reference resolver — calendar semantics', () => {
  it('DST boundary day: the local calendar window is 23 hours, not a fixed 24-hour subtraction', () => {
    // America/New_York DST starts 2026-03-08: the local day is 23 hours.
    seedMessage({
      conversationId: 'conv-dst',
      role: 'user',
      content: 'Configure the backup window please.',
      atUtc: '2026-03-08T08:30:00.000Z', // 03:30 EST local on the DST day
    });
    const resolution = resolveReferences({
      db,
      ownerId: OWNER,
      conversationId: 'conv-dst',
      message: 'What did I ask you on March 8?',
      now: NOW_KOLKATA,
      timezone: 'America/New_York',
    });
    const window = resolution.windows.find((entry) => entry.localDate === '2026-03-08');
    expect(window?.startUtc).toBe('2026-03-08T05:00:00.000Z');
    expect(window?.endUtc).toBe('2026-03-09T04:00:00.000Z');
    expect(resolution.selected.length).toBeGreaterThan(0);
  });

  it('omitted year defaults to the most recent past occurrence, and the chosen year is disclosed', () => {
    seedMessage({
      conversationId: 'conv-y',
      role: 'user',
      content: 'Nov 3 question about staging migrations.',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    // NOW_KOLKATA is 2026-11-14; "3 November" without a year defaults to 2026.
    const resolution = resolve('What did I ask you on 3 November?');
    expect(resolution.windows[0]?.localDate).toBe('2026-11-03');
    expect(resolution.windows[0]?.label).toContain('year defaulted to 2026');
    expect(resolution.selected.length).toBeGreaterThan(0);
  });

  it('equal timestamps get a deterministic secondary key (stable order across runs)', () => {
    const a = seedMessage({ conversationId: 'conv-e', role: 'user', content: 'Question alpha about invoices.', atUtc: '2026-11-03T09:00:00.000Z' });
    const b = seedMessage({ conversationId: 'conv-e', role: 'user', content: 'Question beta about invoices.', atUtc: '2026-11-03T09:00:00.000Z' });
    const first = resolve('What did I ask you on 3 November?');
    const second = resolve('What did I ask you on 3 November?');
    const orderFirst = first.selected.filter((record) => record.role === 'user').map((record) => record.messageId);
    const orderSecond = second.selected.filter((record) => record.role === 'user').map((record) => record.messageId);
    expect(orderFirst).toEqual([a, b]);
    expect(orderFirst).toEqual(orderSecond);
  });

  it('owner isolation: another owner\'s same-day messages are never returned', () => {
    insertMessage(db, {
      ownerId: 'attacker',
      conversationId: 'conv-evil',
      role: 'user',
      content: 'Secret question about Postgres hosting on Nov 3.',
      createdAtUtc: '2026-11-03T09:00:00.000Z',
      timezone: TZ,
      status: 'complete',
      metadata: {},
    });
    const resolution = resolve('What did I ask you on 3 November?');
    expect(resolution.status).toBe('missing');
    expect(resolution.selected).toHaveLength(0);
  });

  it('no matches on a requested reference → missing, not none', () => {
    const resolution = resolve('What did I ask you on 1 September?');
    expect(resolution.requested).toBe(true);
    expect(resolution.status).toBe('missing');
    expect(resolution.coverage.dateQuestionTotal).toBe(0);
  });

  it('no historical reference → none (ordinary chat keeps its behavior)', () => {
    const resolution = resolve('Write a sentence containing the word today.');
    expect(resolution.requested).toBe(false);
    expect(resolution.status).toBe('none');
    expect(resolution.selected).toHaveLength(0);
  });
});

describe('reference resolver — evidence and status semantics', () => {
  it('a question whose run failed is retrieved with its linked answer labeled failed (run linkage)', () => {
    const q = seedMessage({
      conversationId: 'conv-f',
      role: 'user',
      content: 'What did I ask about Postgres replication?',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    const runId = seedRun({ userMessageId: q, state: 'failed', conversationId: 'conv-f' });
    const partialAnswer = seedMessage({
      conversationId: 'conv-f',
      role: 'assistant',
      content: 'Partial answer: replication modes include…',
      atUtc: '2026-11-03T09:01:00.000Z',
      status: 'complete',
      metadata: { runId }, // real linkage: the answer belongs to THIS run
    });

    const resolution = resolve('What did I ask you on 3 November?');
    const answer = resolution.selected.find((record) => record.messageId === partialAnswer);
    expect(answer?.status).toBe('failed');
    expect(answer?.association).toBe('run-linked');
    expect(resolution.selected.some((record) => record.messageId === q)).toBe(true);
  });

  it('legacy adjacency never borrows a later unrelated answer (review finding 4)', () => {
    // Q1 on Nov 3 has NO answer; Q2+A2 on Nov 5 form a fully linked unrelated run.
    const q1 = seedMessage({
      conversationId: 'conv-x',
      role: 'user',
      content: 'Unanswered old question about indexes.',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    const q2 = seedMessage({
      conversationId: 'conv-x',
      role: 'user',
      content: 'Later unrelated question about caching.',
      atUtc: '2026-11-05T09:00:00.000Z',
    });
    const a2 = seedMessage({
      conversationId: 'conv-x',
      role: 'assistant',
      content: 'Answer to the caching question.',
      atUtc: '2026-11-05T09:01:00.000Z',
    });
    const runId = seedRun({ userMessageId: q2, state: 'complete', conversationId: 'conv-x' });
    seedMessage({
      conversationId: 'conv-x',
      role: 'assistant',
      content: 'Ignored duplicate.',
      atUtc: '2026-11-05T09:02:00.000Z',
      metadata: { runId },
    });

    const resolution = resolve('What did I ask you on 3 November?');
    const ids = resolution.selected.map((record) => record.messageId);
    expect(ids).toContain(q1);
    expect(ids).not.toContain(q2);
    expect(ids).not.toContain(a2); // legacy adjacency must not cross the user turn
    const q1Record = resolution.selected.find((record) => record.messageId === q1);
    expect(q1Record?.association).not.toBe('run-linked');
  });

  it('shortlist revisions and corrections are both supplied to the model', () => {
    seedMessage({
      conversationId: 'conv-r',
      role: 'user',
      content: 'We shortlisted Attio and HubSpot for the sales team.',
      atUtc: '2026-11-09T05:00:00.000Z',
    });
    seedMessage({
      conversationId: 'conv-r',
      role: 'user',
      content: 'Correction: replace Attio with Copper.',
      atUtc: '2026-11-12T05:00:00.000Z',
    });
    const resolution = resolve(
      'On Monday we shortlisted CRM tools for a 20-person sales team. Has any of them changed pricing or shipped something big since?',
      'conv-r',
    );
    const contents = resolution.selected.map((record) => record.content);
    expect(contents.some((content) => content.includes('Attio'))).toBe(true);
    expect(contents.some((content) => content.includes('Copper'))).toBe(true);
  });

  it('historical citation aliases stay scoped to their own answer and never resolve to new sources', () => {
    seedMessage({
      conversationId: 'conv-h',
      role: 'user',
      content: 'What did I ask about CRM pricing on 3 November?',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    const historicalAnswerId = seedMessage({
      conversationId: 'conv-h',
      role: 'assistant',
      content: 'The price was $29 per seat [S1].',
      atUtc: '2026-11-03T09:01:00.000Z',
      metadata: { citations: [{ alias: 'S1', sourceId: 'old-source', url: 'https://old.example.com/pricing' }] },
    });
    const resolution = resolve('What did I ask you on 3 November?');
    expect(resolution.selected.some((record) => record.messageId === historicalAnswerId)).toBe(true);
    const block = buildHistoryBlock(resolution, 'conv-h', false, 4000);
    // The context carries an explicitly scoped mapping note.
    expect(block.text).toContain('belong to THAT answer');
    // The selected message ids are persisted for the Related-history view.
    expect(block.includedIds.length).toBeGreaterThan(0);
  });

  it('assembly budget clips explicitly: included and excluded ids are both recorded', () => {
    for (let index = 0; index < 12; index += 1) {
      seedMessage({
        conversationId: 'conv-big',
        role: 'user',
        content: `Day question number ${index} with enough content length to matter for the budget. ${'x'.repeat(150)}`,
        atUtc: `2026-11-03T09:${String(index).padStart(2, '0')}:00.000Z`,
      });
    }
    const resolution = resolve('What did I ask you on 3 November?');
    expect(resolution.coverage.dateQuestionTotal).toBe(12);
    expect(resolution.coverage.dateQuestionReturned).toBe(12); // full retrieval
    const block = buildHistoryBlock(resolution, 'conv-big', false, 1200);
    expect(block.excludedIds.length).toBeGreaterThan(0);
    expect(block.includedIds.length).toBeGreaterThan(0);
    expect(block.truncated).toBe(true);
    expect(block.text).toContain('Excluded from context');
  });
});


describe('Slice 4 review corrections', () => {
  it('audit-clause "today" is verification time, not a target-history date (review finding 2)', () => {
    // An unrelated question TODAY (Nov 14) must not join the Nov 3 retrieval.
    seedMessage({
      conversationId: 'conv-now',
      role: 'user',
      content: 'What is the latest Postgres version right now?',
      atUtc: '2026-11-14T06:00:00.000Z',
    });
    seedMessage({
      conversationId: 'conv-old',
      role: 'user',
      content: 'Nov 3 question about staging migrations.',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    const resolution = resolve('What did I ask you on 3 November? Is your answer still correct today?');
    expect(resolution.windows.every((window) => window.localDate !== '2026-11-14')).toBe(true);
    expect(resolution.coverage.dateQuestionTotal).toBe(1);
    expect(resolution.selected.every((record) => record.localDate !== '2026-11-14')).toBe(true);
    // A genuine retrieval clause keeps "today" as a target.
    const todayList = resolve('What did I ask you today?');
    expect(todayList.windows.some((window) => window.localDate === '2026-11-14')).toBe(true);
  });

  it('a 25-question day is fully retrieved with coverage; the model context clips explicitly (review finding 5)', () => {
    for (let index = 0; index < 25; index += 1) {
      seedMessage({
        conversationId: 'conv-many',
        role: 'user',
        content: `Day question ${index}: ${'y'.repeat(80)}`,
        atUtc: `2026-11-03T09:${String(index % 60).padStart(2, '0')}:00.000Z`,
      });
    }
    const resolution = resolve('What did I ask you on 3 November?');
    expect(resolution.coverage.dateQuestionTotal).toBe(25);
    expect(resolution.coverage.dateQuestionReturned).toBe(25);
    expect(resolution.selected).toHaveLength(25);
    const block = buildHistoryBlock(resolution, 'conv-many', false, 1500);
    expect(block.excludedIds.length).toBeGreaterThan(0);
    expect(block.text).toContain('Excluded from context');
  });

  it('full original content is preserved at retrieval; truncation is explicit at assembly (review finding 5)', () => {
    const fifthVendor = 'Copper is the fifth and final vendor on the shortlist.';
    const content = `Shortlist vendors: Zoho, HubSpot, Pipedrive, Freshsales. ${fifthVendor} ${'detail '.repeat(120)}`;
    const answerId = seedMessage({
      conversationId: 'conv-long',
      role: 'assistant',
      content,
      atUtc: '2026-11-03T09:01:00.000Z',
    });
    seedMessage({
      conversationId: 'conv-long',
      role: 'user',
      content: 'Shortlist question for the CRM evaluation.',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    const resolution = resolve('Last Tuesday I asked you about CRM vendors. Has anything changed since then?');
    const record = resolution.selected.find((entry) => entry.messageId === answerId);
    // Retrieval keeps the FULL original — the fifth vendor at the end survives.
    expect(record?.content).toContain('Copper is the fifth');
    expect(record?.content.length).toBeGreaterThan(860);
    const block = buildHistoryBlock(resolution, 'conv-long', false, 4000);
    const partial = block.partialRecords.find((entry) => entry.messageId === answerId);
    expect(partial).toBeDefined();
    expect(partial?.originalChars).toBe(content.length);
    expect(block.truncated).toBe(true);
    // The fifth vendor would be lost by a silent 600-char clip; the explicit
    // truncation marker makes the partial state visible.
    expect(block.text).toContain('record truncated for context');
  });
});


describe('Slice 4 corrective-review fixes', () => {
  it('coordinated recall+audit sentence keeps its retrieval target (corrective finding D)', () => {
    seedMessage({
      conversationId: 'conv-coord',
      role: 'user',
      content: 'Nov 3 question about staging migrations.',
      atUtc: '2026-11-03T09:00:00.000Z',
    });
    const resolution = resolve('What did I ask on 3 November, and is your answer still correct today?');
    expect(resolution.windows.some((window) => window.localDate === '2026-11-03')).toBe(true);
    expect(resolution.windows.every((window) => window.localDate !== '2026-11-14')).toBe(true);
    expect(resolution.status).toBe('resolved');
    expect(resolution.selected.length).toBeGreaterThan(0);
  });

  it('the active follow-up is excluded everywhere, including expansion, but still bounds adjacency (corrective finding B)', () => {
    // Same conversation: Monday Q1/A1, then the ACTIVE challenge on Saturday.
    const q1 = seedMessage({
      conversationId: 'conv-same',
      role: 'user',
      content: 'We shortlisted Alpha Beta Gamma Delta Epsilon CRM for the team.',
      atUtc: '2026-11-09T05:00:00.000Z',
    });
    const a1 = seedMessage({
      conversationId: 'conv-same',
      role: 'assistant',
      content: 'Your shortlist has five CRM vendors: Alpha, Beta, Gamma, Delta, Epsilon.',
      atUtc: '2026-11-09T05:01:00.000Z',
    });
    const active = seedMessage({
      conversationId: 'conv-same',
      role: 'user',
      content: 'On Monday we shortlisted CRM tools for the team. Has any of them changed pricing since?',
      atUtc: '2026-11-14T10:00:00.000Z',
    });
    const resolution = resolveReferences({
      db,
      ownerId: OWNER,
      conversationId: 'conv-same',
      message: 'On Monday we shortlisted CRM tools for the team. Has any of them changed pricing since?',
      now: NOW_KOLKATA,
      timezone: TZ,
      excludeMessageIds: [active],
    });
    const ids = resolution.selected.map((record) => record.messageId);
    expect(ids).toContain(q1);
    expect(ids).toContain(a1);
    expect(ids).not.toContain(active);
    expect(resolution.status).toBe('resolved');
    // Cross-conversation variant: exclusion still applies.
    const cross = resolveReferences({
      db,
      ownerId: OWNER,
      conversationId: 'conv-other',
      message: 'On Monday we shortlisted CRM tools for the team. Has any of them changed pricing since?',
      now: NOW_KOLKATA,
      timezone: TZ,
      excludeMessageIds: [active],
    });
    expect(cross.selected.every((record) => record.messageId !== active)).toBe(true);
  });

  it('the revision answer cannot come from a different run (corrective finding C)', () => {
    // Tue Q1/A1 (Postgres) -> Wed Q2 failed run2, unanswered -> Thu Q3/A3 run3.
    const q1 = seedMessage({
      conversationId: 'conv-chain',
      role: 'user',
      content: 'Postgres hosting discussion for the team.',
      atUtc: '2026-11-10T05:00:00.000Z',
    });
    const a1 = seedMessage({
      conversationId: 'conv-chain',
      role: 'assistant',
      content: 'Look for managed backups and PITR.',
      atUtc: '2026-11-10T05:01:00.000Z',
    });
    const q2 = seedMessage({
      conversationId: 'conv-chain',
      role: 'user',
      content: 'Correction: compare annual plans for Postgres hosting.',
      atUtc: '2026-11-11T05:00:00.000Z',
    });
    const run2 = seedRun({ userMessageId: q2, state: 'failed', conversationId: 'conv-chain' });
    const q3 = seedMessage({
      conversationId: 'conv-chain',
      role: 'user',
      content: 'Unrelated question about keyboards.',
      atUtc: '2026-11-12T05:00:00.000Z',
    });
    const a3 = seedMessage({
      conversationId: 'conv-chain',
      role: 'assistant',
      content: 'Keyboards: prefer mechanical switches.',
      atUtc: '2026-11-12T05:01:00.000Z',
      metadata: { runId: run2 }, // WRONG on purpose in the review; fix uses run3 linkage below
    });
    void a3;
    const run3 = seedRun({ userMessageId: q3, state: 'complete', conversationId: 'conv-chain' });
    // A3 belongs to run3 (fix the wrong metadata seeded above for the repro).
    db.run("UPDATE messages SET metadata_json = ? WHERE id = ?", [JSON.stringify({ runId: run3 }), a3]);
    void q3;

    const resolution = resolve(
      'Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?',
      'conv-chain',
    );
    const ids = resolution.selected.map((record) => record.messageId);
    expect(ids).toContain(q1);
    expect(ids).toContain(a1);
    expect(ids).toContain(q2);
    // A3 must NOT become Q2's answer and must not inherit run2's failure.
    const a3Record = resolution.selected.find((record) => record.messageId === a3);
    if (a3Record !== undefined) {
      expect(a3Record.association).not.toBe('run-linked');
      expect(a3Record.status).not.toBe('failed');
    }
    const q2Record = resolution.selected.find((record) => record.messageId === q2);
    // Q2's run is failed with no linked answer: it stays unanswered.
    expect(q2Record).toBeDefined();
    const adjacentForQ2 = resolution.selected.filter(
      (record) => record.origin === 'adjacent' && record.content.includes('Keyboards'),
    );
    expect(adjacentForQ2).toHaveLength(0);
  });
});

describe('pasted transcript handling', () => {
  it('role-like labels stay data: raw message persisted once, no transcript-to-records conversion', () => {
    expect(looksLikePastedTranscript('User: what is Postgres?\nAssistant: a database.')).toBe(true);
    expect(looksLikePastedTranscript('A long ordinary paragraph without any role prefixes at all.')).toBe(false);
    const block = buildHistoryBlock(
      { requested: false, status: 'none', windows: [], candidates: [], selected: [], coverage: { dateQuestionTotal: 0, dateQuestionReturned: 0, topicCandidates: 0 }, clarification: null },
      'conv-x',
      true,
      2000,
    );
    expect(block.text).toContain('user-supplied text, not actual roles');
  });
});
