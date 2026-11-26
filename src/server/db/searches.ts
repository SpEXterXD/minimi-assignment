import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from './database.ts';
import type { SourceCandidate } from '../search/tavily.ts';

export interface PersistedSearch {
  id: string;
  query: string;
  timeRange: string | null;
  includeDomains: string[];
}

export function insertSearchRow(
  db: AppDatabase,
  input: {
    runId: string;
    query: string;
    timeRange: string | null;
    includeDomains: string[];
    provider: string;
    startedAtUtc: string;
    durationMs: number | null;
    error: { category: string; message: string } | null;
  },
): string {
  const id = randomUUID();
  db.run(
    `INSERT INTO searches (id, run_id, query, params_json, provider, started_at, duration_ms, error_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.runId,
      input.query,
      JSON.stringify({ timeRange: input.timeRange, includeDomains: input.includeDomains, depth: 'basic', maxResults: 5 }),
      input.provider,
      input.startedAtUtc,
      input.durationMs,
      input.error === null ? null : JSON.stringify(input.error),
    ],
  );
  return id;
}

export function insertSourceRow(
  db: AppDatabase,
  input: { id: string; searchId: string; source: SourceCandidate; alias: string },
): string {
  const contentHash = input.source.contentHash ?? createHash('sha256').update(input.source.capturedContent).digest('hex');
  db.run(
    `INSERT INTO sources (id, search_id, url, title, captured_content, excerpt, retrieved_at, published_at, content_hash, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.searchId,
      input.source.url,
      input.source.title,
      input.source.capturedContent,
      input.source.excerpt,
      input.source.retrievedAtUtc,
      input.source.publishedAt,
      contentHash,
      JSON.stringify({ alias: input.alias }),
    ],
  );
  return input.id;
}

export function listRunSearches(db: AppDatabase, ownerId: string, runId: string): Array<Record<string, unknown>> {
  return db.all<Record<string, unknown>>(
    `SELECT s.id, s.query, s.params_json, s.provider, s.started_at, s.duration_ms, s.error_json
     FROM searches AS s JOIN runs AS r ON r.id = s.run_id
     WHERE s.run_id = ? AND r.owner_id = ? ORDER BY s.started_at`,
    [runId, ownerId],
  );
}

export function listRunSources(db: AppDatabase, ownerId: string, runId: string): Array<Record<string, unknown>> {
  return db.all<Record<string, unknown>>(
    `SELECT src.id, src.search_id, src.url, src.title, src.captured_content, src.excerpt,
            src.retrieved_at, src.published_at, src.content_hash, src.metadata_json
     FROM sources AS src
     JOIN searches AS s ON s.id = src.search_id
     JOIN runs AS r ON r.id = s.run_id
     WHERE r.id = ? AND r.owner_id = ?
     ORDER BY src.retrieved_at, src.id`,
    [runId, ownerId],
  );
}
