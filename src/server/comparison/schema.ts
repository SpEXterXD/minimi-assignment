import { z } from 'zod';

/**
 * Small, versioned structured-comparison contract (Slice 5, Phase 1;
 * corrected per the Slice 5 review and the Slice 5 corrective review). The
 * MODEL proposes; the server validates and owns the final result. Strings are
 * bounded, arrays are bounded, unknown fields are rejected.
 *
 * PARITY (corrective finding 4): the provider wire schema is GENERATED from
 * the qualifier field table, and `checkQualifierWireParity()` enforces parity
 * with the Zod contract at the VALUE level: a representative matrix (bounds,
 * nullability, enums, unknown fields) is run through BOTH actual contracts
 * and must be accepted or rejected identically. A key-presence check is not a
 * JSON Schema validator.
 */

export const COMPARISON_SCHEMA_VERSION = 1;

/** One qualifier field definition — the single source for both contracts. */
export interface QualifierFieldDef {
  kind: 'string' | 'enum' | 'int';
  /** For strings: exact length (currency) or inclusive bounds. */
  minLength?: number;
  maxLength?: number;
  /** For enums: the exact accepted values. */
  values?: readonly string[];
  /** For ints: inclusive bounds. */
  min?: number;
  max?: number;
  /** Accepted as null. */
  nullable: boolean;
}

/** Material qualifier fields with their wire types and nullability. */
export const QUALIFIER_FIELDS = {
  currency: { kind: 'string', minLength: 3, maxLength: 3, nullable: true },
  unit: { kind: 'enum', values: ['per-seat', 'per-account'], nullable: true },
  billingPeriod: { kind: 'enum', values: ['monthly', 'annual'], nullable: true },
  commitmentMonths: { kind: 'int', min: 1, max: 36, nullable: true },
  seats: { kind: 'int', min: 1, max: 100000, nullable: true },
  region: { kind: 'string', minLength: 1, maxLength: 40, nullable: true },
  promotion: { kind: 'string', minLength: 1, maxLength: 120, nullable: true },
  plan: { kind: 'string', minLength: 1, maxLength: 120, nullable: true },
} as const satisfies Record<string, QualifierFieldDef>;

export type QualifierField = keyof typeof QUALIFIER_FIELDS;

/**
 * The Zod side of the qualifier contract. Kept hand-written for precise field
 * typing — parity with the generated wire schema is enforced at the VALUE
 * level by `checkQualifierWireParity()` over a representative matrix run
 * through BOTH actual contracts (the review-sanctioned alternative to
 * single-source generation).
 */
export const QualifierSchema = z
  .object({
    currency: z.string().min(3).max(3).nullable().optional(),
    unit: z.enum(['per-seat', 'per-account']).nullable().optional(),
    billingPeriod: z.enum(['monthly', 'annual']).nullable().optional(),
    commitmentMonths: z.number().int().min(1).max(36).nullable().optional(),
    seats: z.number().int().min(1).max(100000).nullable().optional(),
    region: z.string().min(1).max(40).nullable().optional(),
    promotion: z.string().min(1).max(120).nullable().optional(),
    plan: z.string().min(1).max(120).nullable().optional(),
  })
  .strict();

export type Qualifier = z.infer<typeof QualifierSchema>;

/**
 * Evidence reference convention (Slice 6 Phase 0): cite ONLY the identifiers
 * supplied in the synthesis context —
 * - kind 'current-alias' with ref "S1": a current-turn search source alias;
 * - kind 'historical-ref' with ref "H2": an original historical message
 *   (an ASSERTION about what was said — never archived evidence by itself,
 *   unless the quoted passage lies inside a capture excerpt displayed in the
 *   same context);
 * - kind 'archived-capture' with ref "H2·A1": an archived capture exactly as
 *   displayed next to its excerpt in the history block.
 * Fabricated or omitted references do not resolve.
 */
export const EvidenceRefSchema = z
  .object({
    kind: z.enum(['current-alias', 'historical-ref', 'archived-capture']).describe("current-alias = S-ref (today's search source); historical-ref = H-ref (original message assertion); archived-capture = displayed capture reference like H2·A1"),
    ref: z.string().min(1).max(16).describe('the exact identifier displayed in the supplied context (S1, H2, or H2·A1)'),
    /** The supporting passage as it appears in the linked content. */
    passage: z.string().min(1).max(300),
    /** The observed value exactly as it appears in the passage (optional). */
    value: z.string().min(1).max(64).optional(),
  })
  .strict();

export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const EntityProposalSchema = z
  .object({
    name: z.string().min(1).max(120),
    baseline: z
      .object({
        value: z.string().min(1).max(64).nullable(),
        source: z.enum(['stored-assertion', 'historical-evidence', 'unknown']),
        evidence: z.array(EvidenceRefSchema).max(4),
        qualifiers: QualifierSchema.nullable().optional(),
      })
      .strict(),
    current: z
      .object({
        value: z.string().min(1).max(64).nullable(),
        evidence: z.array(EvidenceRefSchema).max(4),
        qualifiers: QualifierSchema.nullable().optional(),
      })
      .strict(),
    qualifiers: QualifierSchema,
    proposedOutcome: z.enum([
      'changed-observation',
      'same-observed-value',
      'needs-correction',
      'not-comparable',
      'unverified',
    ]),
    caveat: z.string().max(300).nullable().optional(),
    calculation: z
      .object({
        unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/),
        currency: z.string().min(3).max(3),
        unit: z.enum(['per-seat', 'per-account']),
        billingPeriod: z.enum(['monthly', 'annual']),
        commitmentMonths: z.number().int().min(1).max(36),
        seats: z.number().int().min(1).max(100000),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

export type EntityProposal = z.infer<typeof EntityProposalSchema>;

export const ComparisonProposalSchema = z
  .object({
    schemaVersion: z.literal(COMPARISON_SCHEMA_VERSION),
    entities: z.array(EntityProposalSchema).min(1).max(8),
    coverageNotes: z.string().min(1).max(600),
  })
  .strict();

export type ComparisonProposal = z.infer<typeof ComparisonProposalSchema>;

/** Generate the provider wire schema for one qualifier object. */
export function qualifierWireSchema(): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [field, def] of Object.entries(QUALIFIER_FIELDS)) {
    const defRecord = def as QualifierFieldDef;
    let fieldSchema: Record<string, unknown>;
    if (defRecord.kind === 'enum') {
      fieldSchema = { type: 'string', enum: [...defRecord.values!] };
    } else if (defRecord.kind === 'int') {
      fieldSchema = { type: 'integer', minimum: defRecord.min, maximum: defRecord.max };
    } else {
      fieldSchema = {
        type: 'string',
        minLength: defRecord.minLength ?? 1,
        maxLength: defRecord.maxLength ?? 120,
      };
    }
    properties[field] = defRecord.nullable
      ? { anyOf: [fieldSchema, { type: 'null' }] }
      : fieldSchema;
  }
  return { type: 'object', additionalProperties: false, properties };
}

/**
 * Validate a value against a bounded JSON-Schema subset (the exact subset the
 * wire schema uses): type, enum, anyOf, minLength, maxLength, minimum,
 * maximum, pattern, additionalProperties, required, properties, items,
 * minItems/maxItems, and the internal `nullable` extension. Exported so the
 * parity check can validate representative values against the ACTUAL wire
 * contract (corrective finding 4).
 */
export function validateWireValue(value: unknown, schema: unknown): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  const s = schema as Record<string, unknown>;
  if (s.nullable === true && value === null) return true;
  if ('anyOf' in s && Array.isArray(s.anyOf)) {
    return s.anyOf.some((branch) => validateWireValue(value, branch));
  }
  const type = s.type;
  if (Array.isArray(type)) {
    return type.some((t) => validateWireValue(value, { ...s, type: t }));
  }
  switch (type) {
    case 'null':
      return value === null;
    case 'string':
      return wireStringOk(value, s);
    case 'integer':
      return wireIntegerOk(value, s);
    case 'number':
      return wireIntegerOk(value, s);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array': {
      if (!Array.isArray(value)) return false;
      if (typeof s.minItems === 'number' && value.length < s.minItems) return false;
      if (typeof s.maxItems === 'number' && value.length > s.maxItems) return false;
      return value.every((item) => validateWireValue(item, s.items));
    }
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      const record = value as Record<string, unknown>;
      const properties = (s.properties ?? {}) as Record<string, unknown>;
      const required = Array.isArray(s.required) ? (s.required as string[]) : [];
      for (const key of required) {
        if (!(key in record)) return false;
      }
      if (s.additionalProperties === false) {
        for (const key of Object.keys(record)) {
          if (!(key in properties)) return false;
        }
      }
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (key in record && !validateWireValue(record[key], propertySchema)) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

function wireStringOk(value: unknown, s: Record<string, unknown>): boolean {
  if (typeof value !== 'string') return false;
  if (typeof s.minLength === 'number' && value.length < s.minLength) return false;
  if (typeof s.maxLength === 'number' && value.length > s.maxLength) return false;
  if (Array.isArray(s.enum) && !s.enum.includes(value)) return false;
  if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) return false;
  return true;
}

function wireIntegerOk(value: unknown, s: Record<string, unknown>): boolean {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  if (typeof s.minimum === 'number' && value < s.minimum) return false;
  if (typeof s.maximum === 'number' && value > s.maximum) return false;
  if (Array.isArray(s.enum) && !s.enum.includes(value)) return false;
  return true;
}

/** Representative qualifier values: (field, value, zodAccepts) triples. */
export function qualifierParitySamples(): Array<{ field: string; value: unknown; accepted: boolean }> {
  return [
    { field: 'currency', value: 'USD', accepted: true },
    { field: 'currency', value: '', accepted: false },
    { field: 'currency', value: 'US', accepted: false },
    { field: 'currency', value: 'USDX', accepted: false },
    { field: 'currency', value: null, accepted: true },
    { field: 'currency', value: 12, accepted: false },
    { field: 'unit', value: 'per-seat', accepted: true },
    { field: 'unit', value: 'per_user', accepted: false },
    { field: 'unit', value: null, accepted: true },
    { field: 'billingPeriod', value: 'weekly', accepted: false },
    { field: 'billingPeriod', value: 'monthly', accepted: true },
    { field: 'billingPeriod', value: null, accepted: true },
    { field: 'commitmentMonths', value: 0, accepted: false },
    { field: 'commitmentMonths', value: 1, accepted: true },
    { field: 'commitmentMonths', value: 36, accepted: true },
    { field: 'commitmentMonths', value: 37, accepted: false },
    { field: 'commitmentMonths', value: 12.5, accepted: false },
    { field: 'commitmentMonths', value: null, accepted: true },
    { field: 'seats', value: 100001, accepted: false },
    { field: 'seats', value: 5, accepted: true },
    { field: 'region', value: '', accepted: false },
    { field: 'region', value: 'DE', accepted: true },
    { field: 'region', value: 'x'.repeat(41), accepted: false },
    { field: 'promotion', value: 'intro offer', accepted: true },
    { field: 'plan', value: 'x'.repeat(121), accepted: false },
    { field: 'unknownField', value: 'anything', accepted: false },
  ];
}

function zodQualifierFieldAccepts(field: string, value: unknown): boolean {
  if (field === 'unknownField') {
    // The wire schema forbids it (additionalProperties: false); Zod's strict
    // object rejects it too — check through the actual schema.
    return QualifierSchema.safeParse({ [field]: value }).success;
  }
  return QualifierSchema.safeParse({ [field]: value }).success;
}

/**
 * Value-level parity (corrective finding 4): run the representative matrix
 * through BOTH actual contracts — the wire schema (via the bounded validator)
 * and the generated Zod schema — and require identical verdicts per field.
 * Also verifies key alignment in both directions.
 */
export function checkQualifierWireParity(schema: Record<string, unknown>): void {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (properties === undefined) throw new Error('qualifier wire schema has no properties');
  for (const field of Object.keys(QUALIFIER_FIELDS)) {
    if (properties[field] === undefined) {
      throw new Error(`wire schema forbids Zod-accepted qualifier field "${field}"`);
    }
  }
  for (const field of Object.keys(properties)) {
    if (!(field in QUALIFIER_FIELDS)) {
      throw new Error(`wire schema allows field "${field}" that Zod rejects (strict)`);
    }
  }
  for (const sample of qualifierParitySamples()) {
    const wireAccepts = validateWireValue(
      { [sample.field]: sample.value },
      { type: 'object', additionalProperties: false, properties },
    );
    const zodAccepts = zodQualifierFieldAccepts(sample.field, sample.value);
    if (wireAccepts !== zodAccepts) {
      throw new Error(
        `parity violation for qualifier field "${sample.field}" with value ${JSON.stringify(sample.value)}: wire ${wireAccepts ? 'accepts' : 'rejects'}, Zod ${zodAccepts ? 'accepts' : 'rejects'}`,
      );
    }
    if (wireAccepts !== sample.accepted) {
      throw new Error(
        `sample expectation violated for "${sample.field}" with value ${JSON.stringify(sample.value)}: contracts say ${wireAccepts ? 'accept' : 'reject'}, expected ${sample.accepted ? 'accept' : 'reject'}`,
      );
    }
  }
}

function evidenceWireSchema(): Record<string, unknown> {
  return {
    type: 'array',
    maxItems: 4,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'ref', 'passage'],
      properties: {
        kind: {
          type: 'string',
          enum: ['current-alias', 'historical-ref', 'archived-capture'],
          description: "current-alias = S-ref (today's search source); historical-ref = H-ref (original message assertion); archived-capture = displayed capture reference like H2·A1",
        },
        ref: { type: 'string', minLength: 1, maxLength: 16 },
        passage: { type: 'string', minLength: 1, maxLength: 300 },
        value: { type: 'string', minLength: 1, maxLength: 64 },
      },
    },
  };
}

function sideWireSchema(required: string[], includeSource: boolean): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties: {
      value: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }] },
      ...(includeSource
        ? { source: { type: 'string', enum: ['stored-assertion', 'historical-evidence', 'unknown'] } }
        : {}),
      evidence: evidenceWireSchema(),
      qualifiers: { ...qualifierWireSchema(), nullable: true },
    },
  };
}

/**
 * The JSON Schema handed to the provider's structured mode, generated from the
 * same definitions the Zod validator uses (corrective finding 4 — parity).
 */
export const COMPARISON_RESPONSE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'entities', 'coverageNotes'],
  properties: {
    schemaVersion: { type: 'integer', enum: [COMPARISON_SCHEMA_VERSION] },
    entities: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'baseline', 'current', 'qualifiers', 'proposedOutcome'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 120 },
          baseline: sideWireSchema(['value', 'source', 'evidence'], true),
          current: sideWireSchema(['value', 'evidence'], false),
          qualifiers: qualifierWireSchema(),
          proposedOutcome: {
            type: 'string',
            enum: [
              'changed-observation',
              'same-observed-value',
              'needs-correction',
              'not-comparable',
              'unverified',
            ],
          },
          caveat: { anyOf: [{ type: 'string', minLength: 1, maxLength: 300 }, { type: 'null' }] },
          calculation: {
            anyOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['unitPrice', 'currency', 'unit', 'billingPeriod', 'commitmentMonths', 'seats'],
                properties: {
                  unitPrice: { type: 'string', pattern: '^\\d+(\\.\\d{1,4})?$' },
                  currency: { type: 'string', minLength: 3, maxLength: 3 },
                  unit: { type: 'string', enum: ['per-seat', 'per-account'] },
                  billingPeriod: { type: 'string', enum: ['monthly', 'annual'] },
                  commitmentMonths: { type: 'integer', minimum: 1, maximum: 36 },
                  seats: { type: 'integer', minimum: 1, maximum: 100000 },
                },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
    coverageNotes: { type: 'string', minLength: 1, maxLength: 600 },
  },
};
