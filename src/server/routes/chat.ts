import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.ts';
import type { AppDatabase } from '../db/database.ts';
import { LOCAL_OWNER_ID } from '../owner.ts';
import { isAllowedOrigin } from '../http/origin.ts';
import { localDayWindow } from '../history/dates.ts';
import { isValidIanaTimeZone } from '../clock.ts';
import {
  ChatRequestBodySchema,
  ConversationMessagesResponseSchema,
  type TurnEvent,
} from '../../shared/chat-events.ts';
import type { TurnRunner } from '../turn/runner.ts';
import { collectDeletionLineage, deleteAllLocalData, deleteConversation } from '../db/delete.ts';

export interface ChatRouteDeps {
  config: AppConfig;
  db: AppDatabase;
  runner: TurnRunner;
}

interface AssistantMetadata {
  citations?: Array<{ alias: string; sourceId: string; url: string }>;
  unresolvedAliases?: string[];
  verification?: 'checked' | 'unchecked' | 'explanation';
  comparison?: Record<string, unknown>;
  historyResolution?: {
    selected?: Array<{
      ref: string;
      messageId: string;
      conversationId: string;
      localDate: string;
      role: string;
      status: string;
      origin: string;
    }>;
  };
}

function isAssistantMetadata(value: unknown): value is AssistantMetadata {
  return typeof value === 'object' && value !== null;
}

function writeSseStart(reply: FastifyReply): void {
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function emitSse(reply: FastifyReply, event: TurnEvent): void {
  reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
}

/**
 * Chat routes. Write routes validate browser origins against the loopback UI
 * origin set; owner identity always comes from the server. The SSE stream
 * emits app-owned events only — raw provider events, argument fragments and
 * provider state never reach the browser.
 *
 * Disconnect detection (review finding 1): completing the REQUEST body is NOT
 * a disconnect. Cancellation binds to the RESPONSE lifecycle — a response
 * 'close' before the stream finished writing means the client is gone. Both
 * listeners are removed reliably in the finally block.
 */
export function registerChatRoutes(app: FastifyInstance, deps: ChatRouteDeps): void {
  app.post('/api/chat', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAllowedOrigin(request.headers.origin, deps.config.port)) {
      return reply.code(403).send({ error: 'Forbidden origin for write routes.' });
    }
    const parsed = ChatRequestBodySchema.safeParse(request.body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return reply.code(400).send({ error: `Invalid request: ${detail}` });
    }
    const conversationId = parsed.data.conversationId;
    if (conversationId !== undefined && deps.runner.isActive(conversationId)) {
      return reply.code(409).send({ error: 'A run is already in progress for this conversation.' });
    }

    writeSseStart(reply);
    const disconnect = new AbortController();
    let settled = false;
    // Response closed before the streamed answer finished writing: the client
    // is gone mid-response.
    const onResponseClose = (): void => {
      if (settled) return;
      if (!reply.raw.writableEnded) disconnect.abort();
    };
    // Request aborted before/while the body was received (premature close).
    const onRequestAborted = (): void => {
      if (settled) return;
      disconnect.abort();
    };
    reply.raw.on('close', onResponseClose);
    request.raw.on('aborted', onRequestAborted);
    const emit = (event: TurnEvent): void => {
      if (!reply.raw.writableEnded) emitSse(reply, event);
    };
    try {
      await deps.runner.run(
        {
          conversationId: conversationId ?? null,
          message: parsed.data.message,
          timezone: parsed.data.timezone,
        },
        emit,
        disconnect.signal,
      );
    } finally {
      settled = true;
      reply.raw.off('close', onResponseClose);
      request.raw.off('aborted', onRequestAborted);
      if (!reply.raw.writableEnded) reply.raw.end();
    }
    return reply;
  });

  app.get('/api/conversations/:id/messages', async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { id?: string };
    const conversationId = params.id ?? '';
    if (!/^[0-9a-f-]{8,64}$/i.test(conversationId)) {
      return reply.code(400).send({ error: 'Invalid conversation id.' });
    }
    const rows = deps.db.all<{
      id: string;
      role: string;
      content: string;
      createdAtUtc: string;
      status: string;
      metadataJson: string | null;
    }>(
      `SELECT id, role, content, created_at_utc AS createdAtUtc, status, metadata_json AS metadataJson
       FROM messages
       WHERE owner_id = ? AND conversation_id = ? AND role IN ('user', 'assistant')
       ORDER BY created_at_utc, rowid`,
      [LOCAL_OWNER_ID, conversationId],
    );
    // Related-history originals become inspectable: fetch the referenced
    // messages' full content owner-scoped, so the UI can show what was used.
    const referencedIds = new Set<string>();
    for (const row of rows) {
      let metadata: AssistantMetadata = {};
      if (row.metadataJson !== null) {
        try {
          const candidate = JSON.parse(row.metadataJson) as unknown;
          if (isAssistantMetadata(candidate)) metadata = candidate;
        } catch {
          metadata = {};
        }
      }
      for (const item of metadata.historyResolution?.selected ?? []) referencedIds.add(item.messageId);
    }
    const contentById = new Map<string, string>();
    if (referencedIds.size > 0) {
      const placeholders = [...referencedIds].map(() => '?').join(', ');
      const originals = deps.db.all<{ id: string; content: string }>(
        `SELECT id, content FROM messages WHERE owner_id = ? AND id IN (${placeholders})`,
        [LOCAL_OWNER_ID, ...referencedIds],
      );
      for (const original of originals) contentById.set(original.id, original.content);
    }
    // Availability (Slice 7 Phase 3): a deleted original or source is shown
    // UNAVAILABLE — never remapped to another record.
    const sourceIds = new Set<string>();
    for (const row of rows) {
      let metadata: AssistantMetadata = {};
      if (row.metadataJson !== null) {
        try {
          const candidate = JSON.parse(row.metadataJson) as unknown;
          if (isAssistantMetadata(candidate)) metadata = candidate;
        } catch {
          metadata = {};
        }
      }
      for (const citation of metadata.citations ?? []) {
        if (typeof citation.sourceId === 'string') sourceIds.add(citation.sourceId);
      }
    }
    const existingSourceIds = new Set<string>();
    if (sourceIds.size > 0) {
      const placeholders = [...sourceIds].map(() => '?').join(', ');
      const found = deps.db.all<{ id: string }>(
        `SELECT s.id
         FROM sources AS s
         JOIN searches AS sch ON sch.id = s.search_id
         JOIN runs AS r ON r.id = sch.run_id
         WHERE r.owner_id = ? AND s.id IN (${placeholders})`,
        [LOCAL_OWNER_ID, ...sourceIds],
      );
      for (const foundRow of found) existingSourceIds.add(foundRow.id);
    }
    const response = ConversationMessagesResponseSchema.parse({
      conversationId,
      messages: rows.map((row) => {
        let metadata: AssistantMetadata = {};
        if (row.metadataJson !== null) {
          try {
            const candidate = JSON.parse(row.metadataJson) as unknown;
            if (isAssistantMetadata(candidate)) metadata = candidate;
          } catch {
            metadata = {};
          }
        }
        return {
          id: row.id,
          role: row.role,
          content: row.content,
          createdAtUtc: row.createdAtUtc,
          status: row.status,
          citations: (Array.isArray(metadata.citations) ? metadata.citations : []).map((citation) => ({
            ...citation,
            available: typeof citation.sourceId === 'string' ? existingSourceIds.has(citation.sourceId) : false,
          })),
          unresolvedAliases: Array.isArray(metadata.unresolvedAliases) ? metadata.unresolvedAliases : [],
          ...(metadata.verification !== undefined ? { verification: metadata.verification } : {}),
          ...(metadata.comparison !== undefined ? { comparison: metadata.comparison } : {}),
          ...(Array.isArray(metadata.historyResolution?.selected)
            ? {
                relatedHistory: metadata.historyResolution.selected.map((item) => ({
                  ...item,
                  content: contentById.get(item.messageId) ?? '',
                  available: contentById.has(item.messageId),
                })),
              }
            : {}),
        };
      }),
    });
    return reply.send(response);
  });

  // Owner-scoped inspection of one original message (full content, metadata,
  // citations) — the "inspectable originals" surface (review finding 5).
  app.get('/api/messages/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { id?: string };
    const messageId = params.id ?? '';
    if (!/^[0-9a-f-]{8,64}$/i.test(messageId)) {
      return reply.code(400).send({ error: 'Invalid message id.' });
    }
    const row = deps.db.get<{
      id: string;
      conversation_id: string;
      role: string;
      content: string;
      created_at_utc: string;
      timezone: string;
      status: string;
      metadataJson: string | null;
    }>(
      `SELECT id, conversation_id, role, content, created_at_utc, timezone, status, metadata_json AS metadataJson
       FROM messages WHERE id = ? AND owner_id = ?`,
      [messageId, LOCAL_OWNER_ID],
    );
    if (row === undefined) return reply.code(404).send({ error: 'Message not found.' });
    let metadata: AssistantMetadata & { historyResolution?: { status?: string; coverage?: unknown } } = {};
    if (row.metadataJson !== null) {
      try {
        const candidate = JSON.parse(row.metadataJson) as unknown;
        if (typeof candidate === 'object' && candidate !== null) metadata = candidate;
      } catch {
        metadata = {};
      }
    }
    return reply.send({
      id: row.id,
      conversationId: row.conversation_id,
      role: row.role,
      content: row.content,
      createdAtUtc: row.created_at_utc,
      timezone: row.timezone,
      status: row.status,
      citations: Array.isArray(metadata.citations) ? metadata.citations : [],
      unresolvedAliases: Array.isArray(metadata.unresolvedAliases) ? metadata.unresolvedAliases : [],
      ...(metadata.verification !== undefined ? { verification: metadata.verification } : {}),
      ...(metadata.historyResolution !== undefined ? { historyResolution: metadata.historyResolution } : {}),
      ...(metadata.comparison !== undefined ? { comparison: metadata.comparison } : {}),
    });
  });

  // Complete owner-scoped listing of user questions for one local calendar
  // day — the continuation/listing surface behind the date-question behavior
  // (review finding 5). Returns every question, full content, regardless of
  // what fit the model context.
  app.get('/api/history/day', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as { date?: string; timezone?: string };
    const date = query.date ?? '';
    const timezone = query.timezone ?? 'UTC';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return reply.code(400).send({ error: 'date must be YYYY-MM-DD.' });
    }
    if (!isValidIanaTimeZone(timezone)) {
      return reply.code(400).send({ error: `Unknown IANA timezone "${timezone}".` });
    }
    const window = localDayWindow(date, timezone);
    const rows = deps.db.all<{
      id: string;
      conversation_id: string;
      content: string;
      created_at_utc: string;
      status: string;
    }>(
      `SELECT id, conversation_id, content, created_at_utc, status
       FROM messages
       WHERE owner_id = ? AND role = 'user' AND status IN ('complete', 'failed', 'cancelled', 'pending')
         AND created_at_utc >= ? AND created_at_utc < ?
       ORDER BY created_at_utc, rowid`,
      [LOCAL_OWNER_ID, window.startUtc, window.endUtc],
    );
    const questions = rows.map((row) => {
      const run = deps.db.get<{ state: string }>(
        'SELECT state FROM runs WHERE user_message_id = ? AND owner_id = ? ORDER BY created_at_utc DESC LIMIT 1',
        [row.id, LOCAL_OWNER_ID],
      );
      return {
        messageId: row.id,
        conversationId: row.conversation_id,
        content: row.content,
        createdAtUtc: row.created_at_utc,
        status: row.status,
        runState: run?.state ?? null,
      };
    });
    return reply.send({
      date,
      timezone,
      startUtc: window.startUtc,
      endUtc: window.endUtc,
      total: questions.length,
      questions,
    });
  });

  // Conversation selector (Slice 7 Phase 1): reviewable history without
  // deleting anything. Ordered by most recent activity.
  app.get('/api/conversations', async (_request: FastifyRequest, reply: FastifyReply) => {
    const rows = deps.db.all<{
      conversation_id: string;
      messages: number;
      lastActivity: string;
      firstQuestion: string | null;
    }>(
      `SELECT m.conversation_id,
              COUNT(*) AS messages,
              MAX(m.created_at_utc) AS lastActivity,
              (SELECT content FROM messages q
                WHERE q.owner_id = m.owner_id AND q.conversation_id = m.conversation_id AND q.role = 'user'
                ORDER BY q.created_at_utc ASC, q.rowid ASC LIMIT 1) AS firstQuestion
       FROM messages m
       WHERE m.owner_id = ? AND m.role IN ('user', 'assistant')
       GROUP BY m.conversation_id
       ORDER BY lastActivity DESC`,
      [LOCAL_OWNER_ID],
    );
    return reply.send({
      conversations: rows.map((row) => ({
        conversationId: row.conversation_id,
        messageCount: row.messages,
        lastActivityUtc: row.lastActivity,
        preview: row.firstQuestion !== null && row.firstQuestion.length > 80
          ? `${row.firstQuestion.slice(0, 80)}…`
          : (row.firstQuestion ?? '(no content)'),
      })),
    });
  });

  // Explicit conversation deletion (Slice 7 Phase 3): aborts any in-flight
  // turn first, tombstones the id so nothing can be recreated, removes the
  // messages/runs/searches/sources (schema cascade) and marks retained
  // conversations' derived metadata honestly.
  app.delete('/api/conversations/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAllowedOrigin(request.headers.origin, deps.config.port)) {
      return reply.code(403).send({ error: 'Forbidden origin for write routes.' });
    }
    const params = request.params as { id?: string };
    const conversationId = params.id ?? '';
    if (!/^[0-9a-f-]{8,64}$/i.test(conversationId)) {
      return reply.code(400).send({ error: 'Invalid conversation id.' });
    }
    // Cancel in-flight work and block late persistence BEFORE removing rows.
    deps.runner.markConversationDeleted(conversationId);
    const lineage = collectDeletionLineage(deps.db, conversationId, LOCAL_OWNER_ID);
    const result = deleteConversation(deps.db, LOCAL_OWNER_ID, conversationId);
    return reply.send({
      deletedMessages: result.deletedMessages,
      deletedSources: lineage.deletedSourceIds.length,
      staleReferencesMarked: result.retainedMarks.length,
    });
  });

  // Delete ALL local data for this owner: messages/runs/searches/sources
  // (cascade), derived settings/credit estimates. NOT provider-held data and
  // NOT forensic erasure — disclosed, never claimed otherwise.
  app.delete('/api/local-data', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAllowedOrigin(request.headers.origin, deps.config.port)) {
      return reply.code(403).send({ error: 'Forbidden origin for write routes.' });
    }
    const conversations = deps.db.all<{ conversation_id: string }>(
      'SELECT DISTINCT conversation_id FROM messages WHERE owner_id = ?',
      [LOCAL_OWNER_ID],
    );
    for (const row of conversations) {
      deps.runner.markConversationDeleted(row.conversation_id);
    }
    const result = deleteAllLocalData(deps.db, LOCAL_OWNER_ID);
    return reply.send(result);
  });
}
