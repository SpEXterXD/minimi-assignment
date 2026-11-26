import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/server/db/database.ts';
import { assertFts5, buildFtsQuery } from '../src/server/db/fts.ts';
import {
  countMessages,
  deleteMessage,
  getMessageById,
  insertMessage,
  searchMessages,
  type InsertMessageInput,
} from '../src/server/db/messages.ts';
import { runMigrations } from '../src/server/db/migrations.ts';

let workDir: string;
let db: AppDatabase;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'minimi-db-test-'));
  db = new AppDatabase(join(workDir, 'test.sqlite'));
  runMigrations(db);
  assertFts5(db);
});

afterEach(() => {
  db.close();
  rmSync(workDir, { recursive: true, force: true });
});

function sampleMessage(overrides: Partial<InsertMessageInput> = {}): InsertMessageInput {
  return {
    ownerId: 'local-user',
    conversationId: 'conversation-1',
    role: 'user',
    content: 'What did I ask about Postgres hosting?',
    createdAtUtc: '2026-11-10T10:00:00.000Z',
    timezone: 'Asia/Kolkata',
    status: 'complete',
    ...overrides,
  };
}

describe('database lifecycle', () => {
  it('persists messages across close and reopen, with FTS search and delete working', () => {
    const id = insertMessage(db, sampleMessage());
    expect(countMessages(db)).toBe(1);

    const hits = searchMessages(db, { ownerId: 'local-user', query: 'Postgres hosting' });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe(id);

    const filePath = db.filePath;
    db.close();

    const reopened = new AppDatabase(filePath);
    // Idempotent: no new migration should apply on reopen.
    expect(runMigrations(reopened)).toBe(0);

    expect(countMessages(reopened)).toBe(1);
    expect(getMessageById(reopened, 'local-user', id)?.content).toContain('Postgres');
    expect(searchMessages(reopened, { ownerId: 'local-user', query: 'postgres' })[0]?.content).toContain(
      'Postgres',
    );

    // Deleting the message must also remove it from the FTS index.
    expect(deleteMessage(reopened, { ownerId: 'local-user', id })).toBe(true);
    expect(searchMessages(reopened, { ownerId: 'local-user', query: 'postgres' })).toHaveLength(0);
    expect(getMessageById(reopened, 'local-user', id)).toBeNull();
    expect(countMessages(reopened)).toBe(0);
    reopened.close();
  });

  it('enforces foreign keys on runs', () => {
    expect(() =>
      db.run(
        `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model, created_at_utc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'run-1',
          'local-user',
          'conversation-1',
          'no-such-message',
          'planning',
          'gemini',
          'gemini-3.8-flash',
          '2026-11-12T00:00:00.000Z',
        ],
      ),
    ).toThrowError(/FOREIGN KEY/);
  });

  it('cascades deletes from messages through runs, searches and sources', () => {
    const messageId = insertMessage(db, sampleMessage());
    db.run(
      `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model, created_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['run-2', 'local-user', 'conversation-1', messageId, 'complete', 'gemini', 'gemini-3.8-flash', '2026-11-12T00:01:00.000Z'],
    );
    db.run(
      `INSERT INTO searches (id, run_id, query, provider) VALUES (?, ?, ?, ?)`,
      ['search-1', 'run-2', 'Postgres pricing', 'tavily'],
    );
    db.run(
      `INSERT INTO sources (id, search_id, url, title) VALUES (?, ?, ?, ?)`,
      ['source-1', 'search-1', 'https://example.com/pricing', 'Example pricing page'],
    );

    expect(deleteMessage(db, { ownerId: 'local-user', id: messageId })).toBe(true);
    expect(db.get('SELECT id FROM runs WHERE id = ?', ['run-2'])).toBeUndefined();
    expect(db.get('SELECT id FROM searches WHERE id = ?', ['search-1'])).toBeUndefined();
    expect(db.get('SELECT id FROM sources WHERE id = ?', ['source-1'])).toBeUndefined();
  });

  it('scopes search and delete by owner', () => {
    const id = insertMessage(db, sampleMessage({ ownerId: 'owner-a' }));
    insertMessage(db, sampleMessage({ ownerId: 'owner-b', content: 'Unrelated note about CRM pricing' }));

    expect(searchMessages(db, { ownerId: 'owner-a', query: 'Postgres' })).toHaveLength(1);
    expect(searchMessages(db, { ownerId: 'owner-b', query: 'Postgres' })).toHaveLength(0);
    expect(searchMessages(db, { ownerId: 'owner-c', query: 'CRM' })).toHaveLength(0);
    expect(searchMessages(db, { ownerId: 'owner-b', query: 'CRM pricing' })).toHaveLength(1);

    // Deleting with the wrong owner must not remove another owner's message.
    expect(deleteMessage(db, { ownerId: 'owner-b', id })).toBe(false);
    expect(countMessages(db)).toBe(2);
  });

  it('sanitizes FTS queries so query syntax cannot escape literal matching', () => {
    expect(buildFtsQuery('postgres hosting')).toBe('"postgres" "hosting"');
    expect(buildFtsQuery('   ')).toBeNull();
    expect(buildFtsQuery('"')).toBeNull();
    expect(buildFtsQuery('a"b')).toBe('"ab"');

    // Malicious or malformed FTS syntax is treated as literal terms, not operators.
    expect(() => searchMessages(db, { ownerId: 'local-user', query: '" OR 1=1 --' })).not.toThrow();
    expect(searchMessages(db, { ownerId: 'local-user', query: '" OR 1=1 --' })).toHaveLength(0);
    expect(() =>
      searchMessages(db, { ownerId: 'local-user', query: 'Postgres NEAR hosting' }),
    ).not.toThrow();
    expect(searchMessages(db, { ownerId: 'local-user', query: 'postgres*' })).toHaveLength(0);
  });

  it('validates message input with the shared zod schema', () => {
    expect(() => insertMessage(db, sampleMessage({ role: 'tool' as 'user' }))).toThrowError();
    expect(() => insertMessage(db, sampleMessage({ content: '' }))).toThrowError();
    expect(() => insertMessage(db, sampleMessage({ status: 'archived' as 'complete' }))).toThrowError();
    expect(() => insertMessage(db, sampleMessage({ ownerId: '' }))).toThrowError();
  });

  it('rejects role and status values outside the schema constraints', () => {
    expect(() =>
      db.run(
        `INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at_utc, timezone, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ['m-1', 'local-user', 'c', 'tool', 'hello', '2026-11-12T00:00:00.000Z', 'UTC', 'complete'],
      ),
    ).toThrowError(/CHECK/);
  });
});
