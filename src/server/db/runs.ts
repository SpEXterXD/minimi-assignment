import type { AppDatabase } from './database.ts';

export type RunState = 'started' | 'planning' | 'searching' | 'synthesizing' | 'complete' | 'failed' | 'cancelled';

export interface RunBudgets {
  maxModelAttempts: number;
  maxSearchQueries: number;
  turnDeadlineMs: number;
  maxContextChars: number;
}

export interface RunUsageRecord {
  modelRequests: number;
  searchQueries: number;
  uniqueQueries: number;
  failedQueries: number;
  firstAnswerLatencyMs: number | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    reasoningTokens: number | null;
  } | null;
  [key: string]: unknown;
}

export function insertRun(
  db: AppDatabase,
  input: {
    id: string;
    ownerId: string;
    conversationId: string;
    userMessageId: string;
    provider: string;
    model: string;
    deadlineAtUtc: string;
    budgets: RunBudgets;
    createdAtUtc: string;
  },
): void {
  db.run(
    `INSERT INTO runs (id, owner_id, conversation_id, user_message_id, state, provider, model,
                       deadline_at, budgets_json, usage_json, error_json, cancelled, created_at_utc)
     VALUES (?, ?, ?, ?, 'started', ?, ?, ?, ?, NULL, NULL, 0, ?)`,
    [
      input.id,
      input.ownerId,
      input.conversationId,
      input.userMessageId,
      input.provider,
      input.model,
      input.deadlineAtUtc,
      JSON.stringify(input.budgets),
      input.createdAtUtc,
    ],
  );
}

/** Record an actual provider/model switch (Slice 6 Phase 3) on the run row. */
export function setRunProvider(db: AppDatabase, runId: string, ownerId: string, provider: string, model: string): void {
  db.run('UPDATE runs SET provider = ?, model = ? WHERE id = ? AND owner_id = ?', [provider, model, runId, ownerId]);
}

/** Set a transient run state (started → planning/searching/synthesizing). */
export function setRunState(db: AppDatabase, runId: string, ownerId: string, state: RunState): void {
  db.run('UPDATE runs SET state = ? WHERE id = ? AND owner_id = ?', [state, runId, ownerId]);
}

export interface RunFinish {
  id: string;
  ownerId: string;
  state: 'complete' | 'failed' | 'cancelled';
  error: { code: string; message: string } | null;
  usage: RunUsageRecord | null;
  contextCoverage: Record<string, unknown> | null;
}

/**
 * Terminal run transition. A finished run can never later "commit as
 * completed": complete transitions are only accepted when the row is not
 * already marked cancelled.
 */
export function finishRun(db: AppDatabase, finish: RunFinish): 'applied' | 'skipped-cancelled' {
  if (finish.state === 'complete') {
    const row = db.get<{ cancelled: number }>('SELECT cancelled FROM runs WHERE id = ? AND owner_id = ?', [
      finish.id,
      finish.ownerId,
    ]);
    if (row?.cancelled === 1) return 'skipped-cancelled';
  }
  db.run(
    `UPDATE runs SET state = ?, error_json = ?, usage_json = ?, cancelled = ? WHERE id = ? AND owner_id = ?`,
    [
      finish.state,
      finish.error === null ? null : JSON.stringify(finish.error),
      finish.usage === null ? null : JSON.stringify({ ...finish.usage, contextCoverage: finish.contextCoverage }),
      finish.state === 'cancelled' ? 1 : 0,
      finish.id,
      finish.ownerId,
    ],
  );
  return 'applied';
}

/**
 * Startup sweep (Slice 6 Phase 4): runs left in a transient state by an
 * application shutdown are marked FAILED at startup — never revived as
 * complete on restart. Persisted usage/attempts stay as they were (an
 * interrupted request is not claimed to be free); the error names the
 * interruption. Returns the number of swept runs.
 */
export function failAbandonedRuns(db: AppDatabase, reason: string): number {
  const result = db.run(
    `UPDATE runs SET state = 'failed', error_json = ?
     WHERE state IN ('started', 'planning', 'searching', 'synthesizing')`,
    [JSON.stringify({ code: 'internal', message: reason })],
  );
  return result.changes;
}

export function getRunById(db: AppDatabase, ownerId: string, runId: string): Record<string, unknown> | null {
  const row = db.get<Record<string, unknown>>(
    `SELECT id, conversation_id, user_message_id, state, provider, model, deadline_at,
            budgets_json, usage_json, error_json, cancelled, created_at_utc
     FROM runs WHERE id = ? AND owner_id = ?`,
    [runId, ownerId],
  );
  return row ?? null;
}
