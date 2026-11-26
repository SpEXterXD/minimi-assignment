import { z } from 'zod';
import type { AppDatabase } from './database.ts';
import { buildFtsQuery } from './fts.ts';

export const MessageRoleSchema = z.enum(['user', 'assistant', 'system']);
export const MessageStatusSchema = z.enum(['pending', 'complete', 'cancelled', 'failed']);
export type MessageRole = z.infer<typeof MessageRoleSchema>;
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const InsertMessageInputSchema = z.object({
  ownerId: z.string().min(1),
  conversationId: z.string().min(1),
  role: MessageRoleSchema,
  content: z.string().min(1),
  /** Frozen ISO-8601 UTC instant of message creation. */
  createdAtUtc: z.string().min(1),
  /** Browser-reported IANA timezone, validated by the caller. */
  timezone: z.string().min(1),
  status: MessageStatusSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type InsertMessageInput = z.infer<typeof InsertMessageInputSchema>;

export interface StoredMessage {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  createdAtUtc: string;
  timezone: string;
  status: MessageStatus;
}

export function insertMessage(db: AppDatabase, input: InsertMessageInput): string {
  const parsed = InsertMessageInputSchema.parse(input);
  const id = crypto.randomUUID();
  db.run(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at_utc, timezone, status, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      parsed.ownerId,
      parsed.conversationId,
      parsed.role,
      parsed.content,
      parsed.createdAtUtc,
      parsed.timezone,
      parsed.status,
      parsed.metadata === undefined ? null : JSON.stringify(parsed.metadata),
    ],
  );
  return id;
}

export function getMessageById(
  db: AppDatabase,
  ownerId: string,
  id: string,
): StoredMessage | null {
  const row = db.get<StoredMessage>(
    `SELECT id, conversation_id AS conversationId, role, content,
            created_at_utc AS createdAtUtc, timezone, status
     FROM messages
     WHERE id = ? AND owner_id = ?`,
    [id, ownerId],
  );
  return row ?? null;
}

/**
 * Owner-scoped full-text search over message content. The raw query is
 * sanitized via `buildFtsQuery`; empty input yields no results rather than a
 * full-table match.
 */
export function searchMessages(
  db: AppDatabase,
  options: { ownerId: string; query: string; limit?: number },
): StoredMessage[] {
  const match = buildFtsQuery(options.query);
  if (match === null) return [];
  const limit = options.limit ?? 20;
  return db.all<StoredMessage>(
    `SELECT m.id, m.conversation_id AS conversationId, m.role, m.content,
            m.created_at_utc AS createdAtUtc, m.timezone, m.status
     FROM messages_fts
     JOIN messages AS m ON m.rowid = messages_fts.rowid
     WHERE messages_fts MATCH ? AND m.owner_id = ?
     ORDER BY rank
     LIMIT ?`,
    [match, options.ownerId, limit],
  );
}

export function countMessages(db: AppDatabase, ownerId?: string): number {
  const row = ownerId
    ? db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE owner_id = ?', [ownerId])
    : db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages');
  return row?.n ?? 0;
}

/** Owner-scoped delete. The FTS triggers keep the derived index in sync. */
export function deleteMessage(db: AppDatabase, options: { ownerId: string; id: string }): boolean {
  const result = db.run('DELETE FROM messages WHERE id = ? AND owner_id = ?', [
    options.id,
    options.ownerId,
  ]);
  return result.changes > 0;
}
