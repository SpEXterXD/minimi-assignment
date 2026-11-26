import type { AppDatabase } from './database.ts';

/**
 * Probe FTS5 availability on the actual SQLite build in use. Throws with the
 * observed error if FTS5 is missing, so startup fails loudly instead of
 * pretending full-text search works.
 */
export function assertFts5(db: AppDatabase): void {
  try {
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts5_probe USING fts5(probe_text)');
    db.exec('DROP TABLE IF EXISTS temp.fts5_probe');
    db.fts5Available = true;
  } catch (error) {
    db.fts5Available = false;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`FTS5 is not available in the current SQLite build: ${message}`);
  }
}

/**
 * Convert free user text into a safe FTS5 MATCH expression. Every
 * whitespace-separated token becomes a quoted phrase, so FTS operators
 * (AND/OR/NEAR/NOT), column filters and unbalanced quotes are treated as
 * literal search terms instead of query syntax. Quote characters are stripped
 * from tokens entirely. Returns null for empty input.
 */
export function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll('"', ''))
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"`).join(' ');
}
