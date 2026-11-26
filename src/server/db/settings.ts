import type { AppDatabase } from './database.ts';

/**
 * Minimal settings table (brief §8 allows one when necessary). Currently used
 * only for the conservative local search-credit estimate, which is NOT the
 * provider's authoritative balance — a fresh local database does not reset
 * provider quota.
 */
export function addSearchCreditEstimate(db: AppDatabase, delta: number, nowIsoUtc: string): number {
  return db.transaction(() => {
    const row = db.get<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'search_credit_estimate'",
    );
    const current = Number(row?.value ?? '0');
    const next = (Number.isFinite(current) ? current : 0) + delta;
    db.run(
      `INSERT INTO settings (key, value, updated_at_utc) VALUES ('search_credit_estimate', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_utc = excluded.updated_at_utc`,
      [String(next), nowIsoUtc],
    );
    return next;
  });
}

export function getSearchCreditEstimate(db: AppDatabase): number {
  const row = db.get<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'search_credit_estimate'",
  );
  const value = Number(row?.value ?? '0');
  return Number.isFinite(value) ? value : 0;
}
