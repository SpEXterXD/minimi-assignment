import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type SqlParams = readonly unknown[];

export interface RunOutcome {
  changes: number;
  lastInsertRowid: number | bigint;
}

interface StatementResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

/**
 * Small wrapper around Node's built-in `node:sqlite` (SQLite 3.54 with FTS5
 * enabled). All SQLite specifics (open, pragmas, statement binding,
 * transactions) stay here so the rest of the app depends on this narrow
 * surface only. Foreign keys are always enforced.
 *
 * Chosen over `better-sqlite3` on 2026-11-13 after an observed fresh-install
 * failure on this machine: npm 11.20's install-script approval flow ran
 * better-sqlite3's `node-gyp rebuild` fallback, which failed (no working
 * compiler toolchain), making `npm install` drop the package entirely.
 * `node:sqlite` requires no native install step and ships with the supported
 * Node release line.
 */
export class AppDatabase {
  readonly filePath: string;

  /** Set by `assertFts5` after the FTS5 availability probe. */
  fts5Available = false;

  private readonly db: DatabaseSync;

  private closed = false;

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.filePath = filePath;
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
  }

  get foreignKeysEnabled(): boolean {
    const row = this.db.prepare('PRAGMA foreign_keys').get() as
      | { foreign_keys: number }
      | undefined;
    return row?.foreign_keys === 1;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  get<T = unknown>(sql: string, params: SqlParams = []): T | undefined {
    return this.db.prepare(sql).get(...(params as unknown as never[])) as T | undefined;
  }

  all<T = unknown>(sql: string, params: SqlParams = []): T[] {
    return this.db.prepare(sql).all(...(params as unknown as never[])) as T[];
  }

  run(sql: string, params: SqlParams = []): RunOutcome {
    const result = this.db.prepare(sql).run(...(params as unknown as never[])) as StatementResult;
    return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // If the transaction already aborted, the original error is what matters.
      }
      throw error;
    }
  }

  /** Idempotent close (node:sqlite throws on double close; callers may not track that). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
