import { z } from 'zod';

/**
 * Public, validated health payload shared by the API and the UI.
 * Contains only status/presence booleans and derived local counters — never
 * secret values. `credits.searchEstimateUsed` is a conservative LOCAL estimate
 * of search credits spent, not the provider's authoritative balance.
 */
export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.literal('minimi-api'),
  db: z.object({
    fts5: z.boolean(),
    messages: z.number().int().nonnegative(),
    migrations: z.number().int().nonnegative(),
    dbPath: z.string(),
    credits: z.object({
      searchEstimateUsed: z.number().int().nonnegative(),
    }),
  }),
  config: z.object({
    modelProvider: z.string(),
    geminiModel: z.string(),
    searchProvider: z.string(),
    fallbackProvider: z.string(),
    fallbackReady: z.boolean().optional(),
    fallbackUnavailableReason: z.string().nullable().optional(),
    freeOnly: z.boolean(),
    keys: z.object({
      gemini: z.boolean(),
      tavily: z.boolean(),
      groq: z.boolean(),
    }),
    missingKeys: z.array(z.string()),
    primaryKeysConfigured: z.boolean(),
  }),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
