import { z } from 'zod';
import type { ToolContract } from '../providers/execution-gate.ts';
import type { CanonicalToolDefinition } from '../providers/types.ts';

/**
 * The one model-facing tool. The JSON Schema mirrors the application-side Zod
 * validation (`WEB_SEARCH_ARGS_SCHEMA`) that gates execution: bounded strings,
 * no unknown properties. Aggregate per-turn limits (max 12 queries across the
 * whole turn) are enforced by the runner, not by this per-call schema.
 */
export const WEB_SEARCH_TOOL: CanonicalToolDefinition = {
  name: 'web_search',
  description:
    'Search the public web. Provide 1-12 query strings or objects with query and optional filters. Prefer official or ' +
    'primary sources when a claim depends on them. This is the only tool available.',
  parametersJsonSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['queries'],
    properties: {
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: 12,
        items: {
          anyOf: [
            { type: 'string', minLength: 1, maxLength: 400 },
            {
              type: 'object',
              additionalProperties: false,
              required: ['query'],
              properties: {
                query: { type: 'string', minLength: 1, maxLength: 400 },
                includeDomains: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 253 },
                  maxItems: 10,
                },
                timeRange: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
              },
            },
          ],
        },
      },
    },
  },
};

const QueryText = z.string().min(1).max(400)
  .refine((value) => value.trim().length > 0, { message: 'query must not be empty' });
const FilteredQuery = z.object({
  query: QueryText,
  includeDomains: z.array(z.string().min(1).max(253)).max(10).optional(),
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional(),
}).strict();

/** Strict validation. Normalize both wire forms without rewriting Gemini's
 * original tool-call arguments, which accompany its thought signature. */
export const WEB_SEARCH_ARGS_SCHEMA = z.object({
  queries: z.array(z.union([
    FilteredQuery,
    QueryText.transform((query): z.output<typeof FilteredQuery> => ({ query })),
  ])).min(1).max(12),
}).strict();

export type WebSearchArgs = z.infer<typeof WEB_SEARCH_ARGS_SCHEMA>;

export const WEB_SEARCH_TOOL_CONTRACT: ToolContract<WebSearchArgs> = {
  definition: WEB_SEARCH_TOOL,
  argsSchema: WEB_SEARCH_ARGS_SCHEMA,
};
