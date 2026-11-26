import { z } from 'zod';

/**
 * App-owned turn events streamed to the browser (POST /api/chat, SSE).
 * Raw provider events, argument fragments, opaque provider state and internal
 * telemetry never appear here. `done` means a successfully completed answer —
 * failures and cancellations are terminal `error` events.
 */

export const SourceSummarySchema = z.object({
  alias: z.string(),
  sourceId: z.string(),
  url: z.string(),
  title: z.string().nullable(),
  retrievedAtUtc: z.string(),
  query: z.string(),
});
export type SourceSummary = z.infer<typeof SourceSummarySchema>;

export const CitationSchema = z.object({
  alias: z.string(),
  sourceId: z.string(),
  url: z.string(),
  /**
   * False when the cited source no longer exists (its conversation was
   * deleted): the reference is shown as UNAVAILABLE, never remapped to
   * another source (Slice 7 Phase 3).
   */
  available: z.boolean().optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const TurnUsageSchema = z.object({
  modelRequests: z.number().int().nonnegative(),
  searchQueries: z.number().int().nonnegative(),
  uniqueQueries: z.number().int().nonnegative(),
  failedQueries: z.number().int().nonnegative(),
  /** Time from run start to the FIRST answer text (status events excluded). */
  firstAnswerLatencyMs: z.number().int().nonnegative().nullable(),
  /** Provider-reported token usage; null means unknown, never zero. */
  usage: z
    .object({
      inputTokens: z.number().nullable(),
      outputTokens: z.number().nullable(),
      totalTokens: z.number().nullable(),
      reasoningTokens: z.number().nullable(),
    })
    .nullable(),
});
export type TurnUsage = z.infer<typeof TurnUsageSchema>;

export const TurnErrorCodeSchema = z.enum([
  'invalid-request',
  'busy',
  'configuration',
  'model-error',
  'search-unavailable',
  'search-limit-exceeded',
  'budget-exceeded',
  'deadline',
  'cancelled',
  'internal',
]);
export type TurnErrorCode = z.infer<typeof TurnErrorCodeSchema>;

/**
 * Verification/coverage status, kept separate from transport completion:
 * 'checked' = searches ran and produced sources (failures reported
 * separately); 'unchecked' = an explicit current-fact request was answered
 * without evidence; 'explanation' = ordinary direct answer.
 */
export type VerificationStatus = 'checked' | 'unchecked' | 'explanation';
export const VerificationStatusSchema = z.enum(['checked', 'unchecked', 'explanation']);

export const ComparisonAmountsSchema = z.object({
  total: z.string().nullable(),
  currency: z.string().nullable(),
  basis: z.string().nullable(),
});
export type ComparisonAmounts = z.infer<typeof ComparisonAmountsSchema>;

/** Stable server-owned evidence dependencies behind a validated row (Slice 8
 * Phase 0): the actual source rows backing each side, so a deletion can
 * invalidate the derived conclusion honestly instead of leaving a stale
 * confirmed outcome. */
export const ComparisonDependenciesSchema = z.object({
  baselineSourceId: z.string().nullable(),
  currentSourceId: z.string().nullable(),
});

export const ComparisonEntityResultSchema = z.object({
  name: z.string(),
  dependencies: ComparisonDependenciesSchema.optional(),
  baseline: z.object({
    value: z.string().nullable(),
    source: z.string(),
    /** Authenticated observation time of the archived value support (null when the baseline is not archived evidence). */
    observedAtUtc: z.string().nullable(),
    evidence: z.array(z.object({ ref: z.string(), valid: z.boolean(), kind: z.string().optional() })),
  }),
  current: z.object({
    value: z.string().nullable(),
    evidence: z.array(z.object({ ref: z.string(), valid: z.boolean(), kind: z.string().optional() })),
  }),
  qualifiers: z.record(z.string(), z.unknown()).nullable(),
  outcome: z.string(),
  caveat: z.string().nullable(),
  amounts: ComparisonAmountsSchema.nullable(),
  deltaPercent: z.string().nullable(),
});
export type ComparisonEntityResult = z.infer<typeof ComparisonEntityResultSchema>;

export const ComparisonResultSchema = z.object({
  schemaVersion: z.number().int(),
  entities: z.array(ComparisonEntityResultSchema),
  coverageNotes: z.string(),
  generatedAtUtc: z.string(),
});
export type ComparisonResult = z.infer<typeof ComparisonResultSchema>;

export const TurnEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('run_started'),
    runId: z.string(),
    conversationId: z.string(),
    userMessageId: z.string(),
    startedAtUtc: z.string(),
    timezone: z.string(),
  }),
  z.object({
    type: z.literal('status'),
    stage: z.enum(['planning', 'searching', 'synthesizing']),
    note: z.string().optional(),
  }),
  z.object({ type: z.literal('answer_delta'), text: z.string() }),
  z.object({ type: z.literal('sources'), sources: z.array(SourceSummarySchema) }),
  z.object({
    type: z.literal('comparison'),
    runId: z.string(),
    conversationId: z.string(),
    messageId: z.string(),
    comparison: ComparisonResultSchema,
  }),
  z.object({
    type: z.literal('done'),
    runId: z.string(),
    conversationId: z.string(),
    messageId: z.string(),
    citations: z.array(CitationSchema),
    unresolvedAliases: z.array(z.string()),
    /**
     * Distinguishes completing an explanation from actually checking current
     * evidence: 'checked' = searches ran (failures reported separately),
     * 'unchecked' = an explicit current-fact request was answered without
     * evidence, 'explanation' = ordinary direct answer.
     */
    verification: VerificationStatusSchema,
    usage: TurnUsageSchema,
  }),
  z.object({ type: z.literal('error'), code: TurnErrorCodeSchema, message: z.string() }),
]);
export type TurnEvent = z.infer<typeof TurnEventSchema>;

export const ChatRequestBodySchema = z.object({
  conversationId: z.string().min(8).max(64).optional(),
  message: z
    .string()
    .min(1)
    .max(8000)
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, { message: 'message must not be empty' }),
  timezone: z.string().min(1).max(64),
});
export type ChatRequestBody = z.infer<typeof ChatRequestBodySchema>;

export const RelatedHistoryItemSchema = z.object({
  ref: z.string(),
  messageId: z.string(),
  conversationId: z.string(),
  localDate: z.string(),
  role: z.string(),
  status: z.string(),
  origin: z.string(),
  /** Full original content (owner-scoped inspection surface). */
  content: z.string(),
  /** False when the original no longer exists (deleted) — shown unavailable. */
  available: z.boolean().optional(),
});
export type RelatedHistoryItem = z.infer<typeof RelatedHistoryItemSchema>;



export const ConversationMessagesResponseSchema = z.object({
  conversationId: z.string(),
  messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(['user', 'assistant']),
      content: z.string(),
      createdAtUtc: z.string(),
      status: z.string(),
      citations: z.array(CitationSchema),
      unresolvedAliases: z.array(z.string()),
      verification: VerificationStatusSchema.optional(),
      relatedHistory: z.array(RelatedHistoryItemSchema).optional(),
      comparison: ComparisonResultSchema.optional(),
    }),
  ),
});
export type ConversationMessagesResponse = z.infer<typeof ConversationMessagesResponseSchema>;
