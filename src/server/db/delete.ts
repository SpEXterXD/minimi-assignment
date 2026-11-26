import { randomUUID } from 'node:crypto';
import type { AppDatabase } from './database.ts';
import { insertMessage } from './messages.ts';
import { LOCAL_OWNER_ID } from '../owner.ts';

/**
 * Deletion semantics (Slice 7 Phase 3). Owner-scoped, explicit, and honest:
 *
 * - Deleting a conversation removes its messages, runs, searches, sources and
 *   FTS entries (the schema cascades runs/searches/sources from their owning
 *   message rows, and the FTS triggers keep the index in sync).
 * - "Delete all local data" additionally removes derived local metadata
 *   (settings/credit estimates) for this owner. Logical SQLite deletion is
 *   NOT forensic erasure and does NOT affect anything providers already
 *   received — both are disclosed, never claimed otherwise.
 * - Cross-conversation lineage: before deleting, the affected message ids and
 *   source ids are recorded so retained conversations' derived metadata can
 *   be marked honestly (their read paths surface deleted references as
 *   unavailable rather than remapping them). Independently retained original
 *   messages in OTHER conversations are never rewritten or deleted.
 */

export interface DeletionLineage {
  /** Message ids that existed in the deleted scope. */
  deletedMessageIds: string[];
  /** Source ids that existed in the deleted scope. */
  deletedSourceIds: string[];
}

export interface LineageMark {
  messageId: string;
  conversationId: string;
  removedCitations: number;
  removedHistoryRefs: number;
}

export function collectDeletionLineage(db: AppDatabase, conversationId: string, ownerId: string): DeletionLineage {
  const messages = db.all<{ id: string }>(
    'SELECT id FROM messages WHERE owner_id = ? AND conversation_id = ?',
    [ownerId, conversationId],
  );
  const sources = db.all<{ id: string }>(
    `SELECT s.id
     FROM sources AS s
     JOIN searches AS sch ON sch.id = s.search_id
     JOIN runs AS r ON r.id = sch.run_id
     WHERE r.owner_id = ? AND r.conversation_id = ?`,
    [ownerId, conversationId],
  );
  return {
    deletedMessageIds: messages.map((row) => row.id),
    deletedSourceIds: sources.map((row) => row.id),
  };
}

/**
 * Marks retained assistant messages in OTHER conversations whose derived
 * metadata cites the deleted scope. Metadata gains a truthful
 * `staleReferences` record; nothing is remapped and no retained original is
 * rewritten.
 */
export function markRetainedLineage(
  db: AppDatabase,
  lineage: DeletionLineage,
  deletedConversationId: string,
  ownerId: string,
): LineageMark[] {
  if (lineage.deletedMessageIds.length === 0 && lineage.deletedSourceIds.length === 0) return [];
  const deletedMessages = new Set(lineage.deletedMessageIds);
  const deletedSources = new Set(lineage.deletedSourceIds);
  const rows = db.all<{ id: string; conversation_id: string; metadata_json: string | null }>(
    `SELECT id, conversation_id, metadata_json
     FROM messages
     WHERE owner_id = ? AND role = 'assistant' AND conversation_id != ?
       AND metadata_json IS NOT NULL`,
    [ownerId, deletedConversationId],
  );
  const marks: LineageMark[] = [];
  for (const row of rows) {
    let metadata: Record<string, unknown>;
    try {
      metadata = row.metadata_json === null ? {} : (JSON.parse(row.metadata_json) as Record<string, unknown>);
    } catch {
      continue;
    }
    const citations = Array.isArray(metadata.citations)
      ? (metadata.citations as Array<{ sourceId?: string; alias?: string }>)
      : [];
    const removedCitations = citations.filter((citation) => typeof citation.sourceId === 'string' && deletedSources.has(citation.sourceId)).length;
    let removedHistoryRefs = 0;
    const historyResolution = metadata.historyResolution as
      | { selected?: Array<{ messageId?: string }>; includedIds?: Array<{ messageId?: string }> }
      | undefined;
    if (historyResolution !== undefined) {
      for (const entry of historyResolution.selected ?? []) {
        if (typeof entry.messageId === 'string' && deletedMessages.has(entry.messageId)) removedHistoryRefs += 1;
      }
      for (const entry of historyResolution.includedIds ?? []) {
        if (typeof entry.messageId === 'string' && deletedMessages.has(entry.messageId)) removedHistoryRefs += 1;
      }
    }
    const relatedHistory = Array.isArray(metadata.relatedHistory)
      ? (metadata.relatedHistory as Array<{ messageId?: string }>)
      : [];
    removedHistoryRefs += relatedHistory.filter((entry) => typeof entry.messageId === 'string' && deletedMessages.has(entry.messageId)).length;

    // Comparison rows carry stable server-owned dependency ids (Slice 8
    // Phase 0). A deleted backing source invalidates the derived conclusion
    // honestly: a confirmed historical change becomes unverified, its delta
    // disappears, and the invalidated side loses its valid flags — while
    // independently supported current evidence and totals SURVIVE.
    let invalidatedComparisons = 0;
    const comparison = metadata.comparison as
      | { entities?: Array<Record<string, unknown>> }
      | undefined;
    if (comparison !== undefined && Array.isArray(comparison.entities)) {
      for (const entity of comparison.entities) {
        const dependencies = entity.dependencies as
          | { baselineSourceId?: string | null; currentSourceId?: string | null }
          | undefined;
        if (dependencies === undefined) continue;
        const baselineDeleted =
          typeof dependencies.baselineSourceId === 'string' && deletedSources.has(dependencies.baselineSourceId);
        const currentDeleted =
          typeof dependencies.currentSourceId === 'string' && deletedSources.has(dependencies.currentSourceId);
        if (!baselineDeleted && !currentDeleted) continue;
        const outcome = typeof entity.outcome === 'string' ? entity.outcome : '';
        if (outcome === 'changed-observation' || outcome === 'same-observed-value') {
          entity.outcome = 'unverified';
        }
        entity.deltaPercent = null;
        const baseline = entity.baseline as
          | { source?: string; evidence?: Array<{ valid?: boolean }> }
          | undefined;
        if (baselineDeleted && baseline !== undefined) {
          baseline.source = 'unknown';
          for (const item of baseline.evidence ?? []) item.valid = false;
        }
        if (currentDeleted) {
          const current = entity.current as { evidence?: Array<{ valid?: boolean }> } | undefined;
          for (const item of current?.evidence ?? []) item.valid = false;
          entity.amounts = null;
        }
        const caveatPrefix = 'The stored evidence backing this row was deleted; the earlier conclusion is no longer supported.';
        const existingCaveat = typeof entity.caveat === 'string' && entity.caveat.length > 0 ? entity.caveat : null;
        entity.caveat = existingCaveat !== null && existingCaveat.includes('deleted')
          ? existingCaveat
          : `${caveatPrefix}${existingCaveat !== null ? ` ${existingCaveat}` : ''}`;
        invalidatedComparisons += 1;
      }
    }

    if (removedCitations === 0 && removedHistoryRefs === 0 && invalidatedComparisons === 0) continue;
    const staleSourceHits = [...deletedSources].filter((id) =>
      citations.some((citation) => citation.sourceId === id) ||
      (comparison?.entities ?? []).some((entity) => {
        const dependencies = entity.dependencies as { baselineSourceId?: string | null; currentSourceId?: string | null } | undefined;
        return dependencies?.baselineSourceId === id || dependencies?.currentSourceId === id;
      }),
    );
    const staleMessageHits = [...deletedMessages].filter((id) =>
      (historyResolution?.selected ?? []).some((entry) => entry.messageId === id) ||
      (historyResolution?.includedIds ?? []).some((entry) => entry.messageId === id) ||
      relatedHistory.some((entry) => entry.messageId === id),
    );
    // Accumulate across MULTIPLE deletions (Slice 8 Phase 0): prior
    // missing-reference knowledge is unioned, never overwritten.
    const priorStale = metadata.staleReferences as
      | { deletedSourceIds?: string[]; deletedMessageIds?: string[]; deletedConversationIds?: string[] }
      | undefined;
    metadata.staleReferences = {
      deletedConversationIds: [
        ...new Set([...(priorStale?.deletedConversationIds ?? []), deletedConversationId]),
      ],
      removedCitations: (priorStale?.deletedSourceIds ?? []).length === 0 ? removedCitations : undefined,
      removedHistoryRefs: (priorStale?.deletedMessageIds ?? []).length === 0 ? removedHistoryRefs : undefined,
      invalidatedComparisons: invalidatedComparisons > 0 ? invalidatedComparisons : undefined,
      deletedSourceIds: [...new Set([...(priorStale?.deletedSourceIds ?? []), ...staleSourceHits])],
      deletedMessageIds: [...new Set([...(priorStale?.deletedMessageIds ?? []), ...staleMessageHits])],
    };
    db.run('UPDATE messages SET metadata_json = ? WHERE id = ? AND owner_id = ?', [
      JSON.stringify(metadata),
      row.id,
      ownerId,
    ]);
    marks.push({ messageId: row.id, conversationId: row.conversation_id, removedCitations, removedHistoryRefs });
  }
  return marks;
}

export interface DeleteConversationResult {
  deletedMessages: number;
  lineage: DeletionLineage;
  retainedMarks: LineageMark[];
}

export function deleteConversation(db: AppDatabase, ownerId: string, conversationId: string): DeleteConversationResult {
  const lineage = collectDeletionLineage(db, conversationId, ownerId);
  const retainedMarks = markRetainedLineage(db, lineage, conversationId, ownerId);
  const result = db.run(
    'DELETE FROM messages WHERE owner_id = ? AND conversation_id = ?',
    [ownerId, conversationId],
  );
  // Runs/searches/sources cascade from their owning message rows (schema FKs);
  // FTS stays in sync through its triggers. The credit-estimate metadata is
  // derived usage accounting, not provider-held data — it is intentionally
  // retained (it estimates what was already spent).
  return { deletedMessages: result.changes, lineage, retainedMarks };
}

export interface DeleteAllResult {
  deletedMessages: number;
  deletedSettingsRows: number;
  conversationsCleared: number;
}

export function deleteAllLocalData(db: AppDatabase, ownerId: string): DeleteAllResult {
  const before = db.get<{ n: number; conversations: number }>(
    'SELECT COUNT(*) AS n, COUNT(DISTINCT conversation_id) AS conversations FROM messages WHERE owner_id = ?',
    [ownerId],
  );
  // The settings table is a local single-owner key/value store (no owner
  // column): all of it is local derived data and is removed.
  const settingsResult = db.run('DELETE FROM settings');
  const result = db.run('DELETE FROM messages WHERE owner_id = ?', [ownerId]);
  return {
    deletedMessages: result.changes,
    deletedSettingsRows: settingsResult.changes,
    conversationsCleared: before?.conversations ?? 0,
  };
}

/**
 * Tombstone guard for in-flight turns (Slice 7 Phase 3): a deletion aborts
 * the active run and records the id; a delayed provider response must not
 * recreate messages, runs or complete answers afterwards.
 */
export class DeletionGuard {
  private readonly tombstones = new Set<string>();

  markDeleted(conversationId: string): void {
    this.tombstones.add(conversationId);
  }

  isDeleted(conversationId: string): boolean {
    return this.tombstones.has(conversationId);
  }

  /** Tombstones live for the process lifetime: ids are never reused. */
  forget(conversationId: string): void {
    void conversationId;
    // Intentionally not removed — a deleted id must never be resurrected.
  }
}

/** Integration point used by the chat route to persist with the guard. */
export function persistUnlessDeleted(
  guard: DeletionGuard,
  conversationId: string,
  persist: () => string,
): string | null {
  if (guard.isDeleted(conversationId)) return null;
  return persist();
}

/** Test/ops helper: a fresh owner-scoped conversation for isolation. */
export function newConversationId(): string {
  return randomUUID();
}

// Re-export for route wiring convenience.
export { LOCAL_OWNER_ID, insertMessage };
