import type { AppDatabase } from './database.ts';

interface Migration {
  id: number;
  name: string;
  sql: string;
}

/**
 * Migration 001: the four core tables (messages, runs, searches, sources) with
 * foreign keys, indexes, and an FTS5 index over message content kept in sync by
 * triggers. Migration 002: a minimal settings table (local search-credit
 * estimate). Writes are idempotent (`IF NOT EXISTS`) and applied in a
 * transaction so a failed migration cannot leave a half-built schema.
 */
const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'core-tables-and-messages-fts',
    sql: `
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL,
        created_at_utc TEXT NOT NULL,
        timezone TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'cancelled', 'failed')),
        metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_owner_conversation_time
        ON messages (owner_id, conversation_id, created_at_utc);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        deadline_at TEXT,
        budgets_json TEXT,
        usage_json TEXT,
        error_json TEXT,
        cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
        created_at_utc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_owner_conversation
        ON runs (owner_id, conversation_id);

      CREATE TABLE IF NOT EXISTS searches (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        query TEXT NOT NULL,
        params_json TEXT,
        provider TEXT NOT NULL,
        started_at TEXT,
        duration_ms INTEGER,
        error_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_searches_run ON searches (run_id);

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        search_id TEXT NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        title TEXT,
        captured_content TEXT,
        excerpt TEXT,
        retrieved_at TEXT,
        published_at TEXT,
        content_hash TEXT,
        metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sources_search ON sources (search_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS messages_fts_insert
      AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_delete
      AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content)
          VALUES ('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_update
      AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content)
          VALUES ('delete', old.rowid, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
    `,
  },
  {
    id: 2,
    name: 'settings-table-for-local-ledger',
    sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at_utc TEXT NOT NULL
      );
    `,
  },
];

export interface AppliedMigration {
  version: number;
  name: string;
}

export function appliedMigrations(db: AppDatabase): AppliedMigration[] {
  return db.all<AppliedMigration>(
    'SELECT version, name FROM schema_migrations ORDER BY version',
  );
}

export function runMigrations(db: AppDatabase): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at_utc TEXT NOT NULL
    );
  `);
  const alreadyApplied = new Set(appliedMigrations(db).map((row) => row.version));
  let newlyApplied = 0;
  for (const migration of MIGRATIONS) {
    if (alreadyApplied.has(migration.id)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.run(
        'INSERT INTO schema_migrations (version, name, applied_at_utc) VALUES (?, ?, ?)',
        [migration.id, migration.name, new Date().toISOString()],
      );
    });
    newlyApplied += 1;
  }
  return newlyApplied;
}
