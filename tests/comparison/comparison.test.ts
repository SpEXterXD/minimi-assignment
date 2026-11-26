import { describe, expect, it } from 'vitest';
import { parseDecimalString, multiplyDecimal, formatDecimal, computeTotal, deltaPercent } from '../../src/server/comparison/calc.ts';
import { resolveEvidenceItem, valueInPassage, type EvidenceLookup, type ResolvedEvidenceItem } from '../../src/server/comparison/evidence.ts';
import { enforceOutcome } from '../../src/server/comparison/outcomes.ts';
import type { Qualifier } from '../../src/server/comparison/schema.ts';
import { isComparisonIntent } from '../../src/server/comparison/intent.ts';
import type { SideSupport } from '../../src/server/comparison/outcomes.ts';
import type { EvidenceRef } from '../../src/server/comparison/schema.ts';
import {
  COMPARISON_RESPONSE_JSON_SCHEMA,
  ComparisonProposalSchema,
  checkQualifierWireParity,
  qualifierWireSchema,
  validateWireValue,
} from '../../src/server/comparison/schema.ts';

function item(passage: string, provenance: ResolvedEvidenceItem['provenance'], extra?: Partial<ResolvedEvidenceItem>): ResolvedEvidenceItem {
  const ref: EvidenceRef = {
    kind: provenance === 'current-evidence' ? 'current-alias' : 'historical-ref',
    ref: provenance === 'current-evidence' ? 'S1' : 'H1',
    passage,
  };
  return {
    ref,
    valid: true,
    reason: null,
    provenance,
    checkedContent: passage,
    archivedSourceId: provenance === 'archived-evidence' ? 'src-1' : null,
    archivedRetrievedAtUtc: provenance === 'archived-evidence' ? '2026-11-09T05:01:00.000Z' : null,
    dateSupport: provenance === 'archived-evidence' ? 'contemporaneous' : null,
    messageId: provenance === 'current-evidence' ? null : 'm1',
    ...extra,
  };
}

function currentSide(value: string, qualifiers: Qualifier | null = { currency: 'USD', unit: 'per-seat' }): SideSupport {
  return {
    value,
    items: [item(`The price is ${value} per seat`, 'current-evidence')],
    qualifiers,
  };
}
function historicalSide(value: string, qualifiers: Qualifier | null = { currency: 'USD', unit: 'per-seat' }, dateSupport: ResolvedEvidenceItem['dateSupport'] = 'contemporaneous'): SideSupport {
  return {
    value,
    items: [item(`The archived page lists ${value}`, 'archived-evidence', { dateSupport })],
    qualifiers,
  };
}
function assertionSide(value: string | null, qualifiers: Qualifier | null = { currency: 'USD', unit: 'per-seat' }): SideSupport {
  return {
    value,
    items: value === null ? [] : [item(`The earlier answer quoted ${value}`, 'stored-assertion')],
    qualifiers,
  };
}
function baseEntity(overrides: Record<string, unknown>): Parameters<typeof enforceOutcome>[0] {
  return {
    name: 'Alpha',
    baseline: { value: '$10 per seat', source: 'stored-assertion', evidence: [] },
    current: { value: '$12 per seat', evidence: [] },
    qualifiers: { currency: 'USD', unit: 'per-seat' },
    proposedOutcome: 'changed-observation',
    ...overrides,
  } as Parameters<typeof enforceOutcome>[0];
}

const FULL_QUALIFIERS: Qualifier = { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 };

describe('decimal-safe calculations (Slice 5, Phase 4)', () => {
  it('computes the brief example exactly: 19.99 x 20 seats x 12 months = 4797.60', () => {
    const result = computeTotal({ unitPrice: '19.99', seats: 20, months: 12 });
    if (result.kind !== 'ok') throw new Error(result.reason);
    expect(result.amount).toBe('4797.60');
  });

  it('rejects malformed, non-finite and oversized inputs', () => {
    expect(computeTotal({ unitPrice: 'abc', seats: 20, months: 12 }).kind).toBe('error');
    expect(computeTotal({ unitPrice: '1e10', seats: 20, months: 12 }).kind).toBe('error');
    expect(computeTotal({ unitPrice: '999999999999999.99', seats: 20, months: 12 }).kind).toBe('error');
    expect(computeTotal({ unitPrice: '19.99', seats: 0, months: 12 }).kind).toBe('error');
    expect(computeTotal({ unitPrice: '19.99', seats: 20, months: 0 }).kind).toBe('error');
  });

  it('zero baseline percentage yields null, never infinity/NaN', () => {
    expect(deltaPercent('0', '10')).toBeNull();
    expect(deltaPercent('10', '12')).toBe('20.00');
    expect(deltaPercent('abc', '12')).toBeNull();
  });

  it('1 to 1.23456 rounds half-up to 23.46% (no early truncation)', () => {
    expect(deltaPercent('1', '1.23456')).toBe('23.46');
  });

  it('multiplication is exact across scales', () => {
    const a = parseDecimalString('12.5');
    const b = parseDecimalString('4.25');
    if (a === null || b === null) throw new Error('parse failed');
    const product = multiplyDecimal(a, b);
    expect(formatDecimal(product, 4)).toBe('53.1250');
  });

  it('numeric equality is normalized: 10.0 == 10.00 (review finding 3)', () => {
    const entity = baseEntity({
      proposedOutcome: 'changed-observation',
      baseline: { value: '10.0', source: 'historical-evidence', evidence: [], qualifiers: FULL_QUALIFIERS },
      current: { value: '10.00', evidence: [], qualifiers: FULL_QUALIFIERS },
    });
    const enforcement = enforceOutcome(entity, historicalSide('10.0', FULL_QUALIFIERS), currentSide('10.00', FULL_QUALIFIERS));
    expect(enforcement.outcome).toBe('same-observed-value');
  });
});

describe('value-in-passage binding (corrective finding 1: numeric token strength)', () => {
  it('matches a number as a full token, never a substring of another number', () => {
    expect(valueInPassage('10', 'Alpha cost 10 USD per seat')).toBe(true);
    expect(valueInPassage('10', 'Alpha cost 100 USD per seat')).toBe(false);
    expect(valueInPassage('10', 'Alpha cost 110 USD per seat')).toBe(false);
    expect(valueInPassage('10.00', 'price 10 per seat')).toBe(true);
    expect(valueInPassage('999', 'Alpha cost 10 USD per seat')).toBe(false);
    expect(valueInPassage('$12', 'Alpha costs $12 per seat')).toBe(true);
    expect(valueInPassage('12.5', 'cost 12.50 USD')).toBe(true);
    expect(valueInPassage('monthly', 'billed monthly per seat')).toBe(true);
    expect(valueInPassage('annually', 'billed monthly per seat')).toBe(false);
  });
});

describe('evidence binding (Slice 5, Phase 2; unified boundary)', () => {
  const lookup: EvidenceLookup = {
    currentAlias: (alias: string) =>
      alias === 'S1' ? { content: 'Alpha costs $12 per seat today.', url: 'https://example.com/a' } : null,
    historicalRef: (ref: string) =>
      ref === 'H1'
        ? { content: 'On Monday we shortlisted Alpha, Beta, Gamma, Delta, Epsilon for 20 seats.', messageId: 'm1', createdAtUtc: '2026-11-09T05:01:00.000Z' }
        : null,
    archivedCaptureRef: () => null,
    exposedCapturesForParent: () => [],
  };

  it('accepts a passage that appears in the linked content with its value', () => {
    const validation = resolveEvidenceItem(
      { kind: 'current-alias', ref: 'S1', passage: 'Alpha costs $12 per seat today', value: '$12' },
      'current',
      lookup,
    );
    expect(validation.valid).toBe(true);
    expect(validation.provenance).toBe('current-evidence');
  });

  it('rejects fabricated passages and values that lack support', () => {
    const fabricated = resolveEvidenceItem(
      { kind: 'current-alias', ref: 'S1', passage: 'Alpha costs $3 per seat today' },
      'current',
      lookup,
    );
    expect(fabricated.valid).toBe(false);
    const unknownAlias = resolveEvidenceItem(
      { kind: 'current-alias', ref: 'S9', passage: 'anything' },
      'current',
      lookup,
    );
    expect(unknownAlias.valid).toBe(false);
    const valueElsewhere = resolveEvidenceItem(
      { kind: 'current-alias', ref: 'S1', passage: 'Alpha costs $12 per seat today', value: '$99' },
      'current',
      lookup,
    );
    expect(valueElsewhere.valid).toBe(false);
    expect(valueElsewhere.reason).toContain('does not appear in the supporting passage');
  });

  it('a value is never certified by the model-supplied ref.value alone (token-bound to the passage)', () => {
    const fabricated = resolveEvidenceItem(
      { kind: 'current-alias', ref: 'S1', passage: 'Alpha costs $12 per seat today', value: '99' },
      'current',
      lookup,
    );
    expect(fabricated.valid).toBe(false);
  });

  it('historical references are rejected as current-side evidence (wrong side)', () => {
    const wrongSide = resolveEvidenceItem(
      { kind: 'historical-ref', ref: 'H1', passage: 'On Monday we shortlisted Alpha', value: '20' },
      'current',
      lookup,
    );
    expect(wrongSide.valid).toBe(false);
    expect(wrongSide.reason).toContain('cannot be relabeled');
  });

  it('current aliases are rejected as baseline-side evidence (wrong side)', () => {
    const wrongSide = resolveEvidenceItem(
      { kind: 'current-alias', ref: 'S1', passage: 'Alpha costs $12 per seat today' },
      'baseline',
      lookup,
    );
    expect(wrongSide.valid).toBe(false);
  });

  it('archived captures resolve through run linkage with date support', () => {
    const runLookup: EvidenceLookup = {
      ...lookup,
      historicalRef: (ref: string) =>
        ref === 'H1'
          ? { content: 'The answer said 10 USD.', messageId: 'm1', createdAtUtc: '2026-11-03T05:01:00.000Z' }
          : null,
      archivedCaptureRef: (captureRef: string) =>
        captureRef === 'H1·A1'
          ? { captureRef: 'H1·A1', parentRef: 'H1', messageId: 'm1', sourceId: 'src-9', retrievedAtUtc: '2026-11-03T05:01:00.000Z', parentCreatedAtUtc: '2026-11-03T05:01:00.000Z', excerpt: 'Alpha cost 10 USD per seat per month, billed annually.' }
          : null,
      exposedCapturesForParent: (messageId: string) =>
        messageId === 'm1'
          ? [{ captureRef: 'H1·A1', parentRef: 'H1', messageId: 'm1', sourceId: 'src-9', retrievedAtUtc: '2026-11-03T05:01:00.000Z', parentCreatedAtUtc: '2026-11-03T05:01:00.000Z', excerpt: 'Alpha cost 10 USD per seat per month, billed annually.' }]
          : [],
    };
    const resolved = resolveEvidenceItem(
      { kind: 'historical-ref', ref: 'H1', passage: 'Alpha cost 10 USD per seat per month, billed annually', value: '10' },
      'baseline',
      runLookup,
    );
    expect(resolved.valid).toBe(true);
    expect(resolved.provenance).toBe('archived-evidence');
    expect(resolved.archivedSourceId).toBe('src-9');
    expect(resolved.dateSupport).toBe('contemporaneous');

    // A capture retrieved long after the answer without a dated notice does
    // not establish the baseline date.
    const lateLookup: EvidenceLookup = {
      ...runLookup,
      archivedCaptureRef: (captureRef: string) =>
        captureRef === 'H1·A1'
          ? { captureRef: 'H1·A1', parentRef: 'H1', messageId: 'm1', sourceId: 'src-9', retrievedAtUtc: '2026-11-14T05:01:00.000Z', parentCreatedAtUtc: '2026-11-03T05:01:00.000Z', excerpt: 'Alpha cost 10 USD per seat per month, billed annually.' }
          : null,
      exposedCapturesForParent: () => [
        { captureRef: 'H1·A1', parentRef: 'H1', messageId: 'm1', sourceId: 'src-9', retrievedAtUtc: '2026-11-14T05:01:00.000Z', parentCreatedAtUtc: '2026-11-03T05:01:00.000Z', excerpt: 'Alpha cost 10 USD per seat per month, billed annually.' },
      ],
    };
    const late = resolveEvidenceItem(
      { kind: 'historical-ref', ref: 'H1', passage: 'Alpha cost 10 USD per seat per month, billed annually', value: '10' },
      'baseline',
      lateLookup,
    );
    expect(late.valid).toBe(true);
    expect(late.dateSupport).toBe('unestablished');

    // An explicit dated notice in the capture re-establishes the period.
    const noticeLookup: EvidenceLookup = {
      ...lateLookup,
      archivedCaptureRef: (captureRef: string) =>
        captureRef === 'H1·A1'
          ? { captureRef: 'H1·A1', parentRef: 'H1', messageId: 'm1', sourceId: 'src-9', retrievedAtUtc: '2026-11-14T05:01:00.000Z', parentCreatedAtUtc: '2026-11-03T05:01:00.000Z', excerpt: 'Effective 1 November 2026, Alpha cost 10 USD per seat per month.' }
          : null,
      exposedCapturesForParent: () => [
        { captureRef: 'H1·A1', parentRef: 'H1', messageId: 'm1', sourceId: 'src-9', retrievedAtUtc: '2026-11-14T05:01:00.000Z', parentCreatedAtUtc: '2026-11-03T05:01:00.000Z', excerpt: 'Effective 1 November 2026, Alpha cost 10 USD per seat per month.' },
      ],
    };
    const notice = resolveEvidenceItem(
      { kind: 'historical-ref', ref: 'H1', passage: 'Effective 1 November 2026, Alpha cost 10 USD per seat per month', value: '10' },
      'baseline',
      noticeLookup,
    );
    expect(notice.dateSupport).toBe('dated-notice');
  });
});

describe('qualified outcomes (Slice 5, Phase 3; corrected)', () => {
  it('unsupported baseline stays unverified even when current search finds another price', () => {
    const enforcement = enforceOutcome(baseEntity({}), assertionSide('$10 per seat'), currentSide('$12 per seat'));
    expect(enforcement.outcome).toBe('unverified');
    expect(enforcement.caveatAdditions.some((c) => c.includes('assertion'))).toBe(true);
  });

  it('currency mismatch forces not-comparable (per-side qualifiers)', () => {
    const entity = baseEntity({
      baseline: { value: '$10 per seat', source: 'historical-evidence', evidence: [], qualifiers: { currency: 'EUR', unit: 'per-seat' } },
      current: { value: '$12 per seat', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat' } },
    });
    const enforcement = enforceOutcome(
      entity,
      historicalSide('$10 per seat', { currency: 'EUR', unit: 'per-seat' }),
      currentSide('$12 per seat', { currency: 'USD', unit: 'per-seat' }),
    );
    expect(enforcement.outcome).toBe('not-comparable');
  });

  it('needs-correction always downgrades to unverified (documented unsupported establishment)', () => {
    const enforcement = enforceOutcome(baseEntity({ proposedOutcome: 'needs-correction' }), assertionSide('$10 per seat'), currentSide('$12 per seat'));
    expect(enforcement.outcome).toBe('unverified');
    expect(enforcement.caveatAdditions.some((c) => c.includes('not be established in this slice'))).toBe(true);
  });

  it('supported equal observations stay same-observed-value with endpoint caveat', () => {
    const enforcement = enforceOutcome(
      baseEntity({}),
      historicalSide('$10 per month', FULL_QUALIFIERS),
      currentSide('$10 per month', FULL_QUALIFIERS),
    );
    expect(enforcement.outcome).toBe('same-observed-value');
    expect(enforcement.caveatAdditions.some((c) => c.includes('never changed between'))).toBe(true);
  });

  it('supported differing observations are changed-observation with endpoint caveat', () => {
    const enforcement = enforceOutcome(
      baseEntity({}),
      historicalSide('$10 per month', FULL_QUALIFIERS),
      currentSide('$12 per month', FULL_QUALIFIERS),
    );
    expect(enforcement.outcome).toBe('changed-observation');
    expect(enforcement.caveatAdditions.some((c) => c.includes('exact date'))).toBe(true);
  });

  it('missing billing period/commitment downgrades differing observations to unverified (review finding 2)', () => {
    const entity = baseEntity({
      baseline: { value: '$10 per seat', source: 'historical-evidence', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat' } },
      current: { value: '$12 per seat', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat' } },
    });
    const enforcement = enforceOutcome(
      entity,
      historicalSide('$10 per seat', { currency: 'USD', unit: 'per-seat' }),
      currentSide('$12 per seat', { currency: 'USD', unit: 'per-seat' }),
    );
    expect(enforcement.outcome).toBe('unverified');
    expect(enforcement.caveatAdditions.some((c) => c.includes('material qualifier'))).toBe(true);
  });

  it('equal numbers with unknown material qualifiers stay unverified (corrective finding 2)', () => {
    const entity = baseEntity({
      proposedOutcome: 'same-observed-value',
      baseline: { value: '10', source: 'historical-evidence', evidence: [], qualifiers: {} },
      current: { value: '10', evidence: [], qualifiers: {} },
    });
    const enforcement = enforceOutcome(entity, historicalSide('10', {}), currentSide('10', {}));
    expect(enforcement.outcome).toBe('unverified');
    expect(enforcement.caveatAdditions.some((c) => c.includes('equal numbers do not establish'))).toBe(true);
  });

  it('shared request assumptions never fill missing per-side qualifiers (corrective finding 2)', () => {
    const entity = baseEntity({
      qualifiers: FULL_QUALIFIERS,
      baseline: { value: '10', source: 'historical-evidence', evidence: [] },
      current: { value: '12', evidence: [] },
    });
    const enforcement = enforceOutcome(entity, historicalSide('10', null), currentSide('12', null));
    expect(enforcement.outcome).toBe('unverified');
  });

  it('a late capture without a dated notice blocks confirmed endpoints (corrective finding 1: dates)', () => {
    const entity = baseEntity({});
    const enforcement = enforceOutcome(
      entity,
      historicalSide('10 per seat', FULL_QUALIFIERS, 'unestablished'),
      currentSide('12 per seat', FULL_QUALIFIERS),
    );
    expect(enforcement.outcome).toBe('unverified');
    expect(enforcement.caveatAdditions.some((c) => c.includes('retrieved'))).toBe(true);
  });

  it('a dated notice in the capture supports the endpoint (corrective finding 1: positive)', () => {
    const entity = baseEntity({});
    const enforcement = enforceOutcome(
      entity,
      historicalSide('10 per seat', FULL_QUALIFIERS, 'dated-notice'),
      currentSide('12 per seat', FULL_QUALIFIERS),
    );
    expect(enforcement.outcome).toBe('changed-observation');
  });

  it('promotion type mismatch forces not-comparable', () => {
    const entity = baseEntity({
      baseline: { value: '$10 per seat', source: 'historical-evidence', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat', promotion: 'introductory offer' } },
      current: { value: '$10 per seat', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat' } },
    });
    const enforcement = enforceOutcome(
      entity,
      historicalSide('$10 per seat', { currency: 'USD', unit: 'per-seat', promotion: 'introductory offer' }),
      currentSide('$10 per seat', { currency: 'USD', unit: 'per-seat' }),
    );
    expect(enforcement.outcome).toBe('not-comparable');
  });

  it('plan mismatch forces not-comparable', () => {
    const entity = baseEntity({
      baseline: { value: '$10 per seat', source: 'historical-evidence', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat', plan: 'Starter' } },
      current: { value: '$10 per seat', evidence: [], qualifiers: { currency: 'USD', unit: 'per-seat', plan: 'Pro' } },
    });
    const enforcement = enforceOutcome(
      entity,
      historicalSide('$10 per seat', { currency: 'USD', unit: 'per-seat', plan: 'Starter' }),
      currentSide('$10 per seat', { currency: 'USD', unit: 'per-seat', plan: 'Pro' }),
    );
    expect(enforcement.outcome).toBe('not-comparable');
  });
});

describe('comparison intent (Slice 5, Phase 1)', () => {
  const resolvedResolution = {
    requested: true,
    status: 'resolved',
    windows: [],
    candidates: [],
    selected: [{ ref: 'H1', messageId: 'm', conversationId: 'c', role: 'user', content: 'x', createdAtUtc: '', localDate: '2026-11-03', status: 'complete', origin: 'date', association: 'direct' }],
    coverage: { dateQuestionTotal: 1, dateQuestionReturned: 1, topicCandidates: 0 },
    clarification: null,
  } as unknown as Parameters<typeof isComparisonIntent>[1];
  const noneResolution = { requested: false, status: 'none' } as unknown as Parameters<typeof isComparisonIntent>[1];

  it('pricing cue over resolved history triggers comparison mode', () => {
    expect(isComparisonIntent('Has any of them changed pricing since?', resolvedResolution)).toBe(true);
  });

  it('explicit compare verb triggers comparison mode even without history', () => {
    expect(isComparisonIntent('Compare Alpha and Beta CRM pricing now.', noneResolution)).toBe(true);
  });

  it('writing requests and plain recall never trigger comparison mode', () => {
    expect(isComparisonIntent('Write a sentence containing the word pricing.', resolvedResolution)).toBe(false);
    expect(isComparisonIntent('Tell me a joke about prices.', noneResolution)).toBe(false);
  });

  it('recall over resolved history does not trigger comparison mode', () => {
    expect(isComparisonIntent('What did I ask you on 3 November?', resolvedResolution)).toBe(false);
  });
});


describe('wire/Zod value-level parity (corrective finding 4)', () => {
  it('standalone qualifier wire schema matches Zod field-by-field over the sample matrix', () => {
    checkQualifierWireParity(qualifierWireSchema());
  });

  it('entity-level and per-side qualifier wire schemas match Zod too', () => {
    const entities = COMPARISON_RESPONSE_JSON_SCHEMA.properties as Record<string, Record<string, unknown>>;
    const itemProperties = (entities.entities!.items as Record<string, Record<string, unknown>>).properties!;
    checkQualifierWireParity(itemProperties.qualifiers as Record<string, unknown>);
    // Per-side qualifier schemas ride under the side schemas (with the
    // nullable wrapper); verify them in place.
    const baselineProperties = (itemProperties.baseline as Record<string, Record<string, unknown>>).properties!;
    const currentProperties = (itemProperties.current as Record<string, Record<string, unknown>>).properties!;
    checkQualifierWireParity(baselineProperties.qualifiers as Record<string, unknown>);
    checkQualifierWireParity(currentProperties.qualifiers as Record<string, unknown>);
    // The side schemas must also validate a null qualifiers value (nullable wrapper).
    expect(validateWireValue({ value: null, source: 'unknown', evidence: [], qualifiers: null }, itemProperties.baseline)).toBe(true);
    expect(validateWireValue({ value: null, evidence: [], qualifiers: null }, itemProperties.current)).toBe(true);
  });

  it('a complete valid proposal is accepted by BOTH the wire schema and Zod', () => {
    const proposal = {
      schemaVersion: 1,
      entities: [{
        name: 'Alpha',
        baseline: {
          value: '10',
          source: 'historical-evidence',
          evidence: [{ kind: 'historical-ref', ref: 'H2', passage: 'Alpha at 10', value: '10' }],
          qualifiers: { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 },
        },
        current: {
          value: '12',
          evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Alpha at 12', value: '12' }],
          qualifiers: { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 },
        },
        qualifiers: { currency: 'USD', unit: 'per-seat' },
        proposedOutcome: 'changed-observation',
        calculation: { unitPrice: '12', currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12, seats: 20 },
      }],
      coverageNotes: 'Checked both endpoints.',
    };
    expect(validateWireValue(proposal, COMPARISON_RESPONSE_JSON_SCHEMA)).toBe(true);
    expect(ComparisonProposalSchema.safeParse(proposal).success).toBe(true);
  });

  it('empty currency is rejected by BOTH contracts (the old key-only check missed this)', () => {
    const proposal = {
      schemaVersion: 1,
      entities: [{
        name: 'Alpha',
        baseline: { value: null, source: 'unknown', evidence: [], qualifiers: { currency: '', unit: 'per-seat' } },
        current: { value: '12', evidence: [], qualifiers: null },
        qualifiers: {},
        proposedOutcome: 'unverified',
      }],
      coverageNotes: 'Bad currency.',
    };
    expect(validateWireValue(proposal, COMPARISON_RESPONSE_JSON_SCHEMA)).toBe(false);
    expect(ComparisonProposalSchema.safeParse(proposal).success).toBe(false);
  });

  it('a baseline without its required source property is rejected by BOTH (wire once lacked the property)', () => {
    const proposal = {
      schemaVersion: 1,
      entities: [{
        name: 'Alpha',
        baseline: { value: '10', evidence: [] },
        current: { value: '12', evidence: [] },
        qualifiers: {},
        proposedOutcome: 'unverified',
      }],
      coverageNotes: 'Missing source.',
    };
    expect(validateWireValue(proposal, COMPARISON_RESPONSE_JSON_SCHEMA)).toBe(false);
    expect(ComparisonProposalSchema.safeParse(proposal).success).toBe(false);
  });

  it('unknown fields and out-of-bounds numbers are rejected by BOTH contracts', () => {
    const proposal = {
      schemaVersion: 1,
      entities: [{
        name: 'Alpha',
        baseline: { value: null, source: 'unknown', evidence: [], qualifiers: { commitmentMonths: 99 } },
        current: { value: '12', evidence: [], qualifiers: { unexpected: true } },
        qualifiers: {},
        proposedOutcome: 'unverified',
      }],
      coverageNotes: 'Bad bounds and unknown field.',
    };
    expect(validateWireValue(proposal, COMPARISON_RESPONSE_JSON_SCHEMA)).toBe(false);
    expect(ComparisonProposalSchema.safeParse(proposal).success).toBe(false);
  });

  it('null qualifiers and omitted optional fields are accepted by BOTH contracts', () => {
    const proposal = {
      schemaVersion: 1,
      entities: [{
        name: 'Alpha',
        baseline: { value: null, source: 'unknown', evidence: [], qualifiers: null },
        current: { value: '12', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Alpha at 12' }] },
        qualifiers: {},
        proposedOutcome: 'unverified',
        caveat: null,
        calculation: null,
      }],
      coverageNotes: 'Nulls and omissions.',
    };
    expect(validateWireValue(proposal, COMPARISON_RESPONSE_JSON_SCHEMA)).toBe(true);
    expect(ComparisonProposalSchema.safeParse(proposal).success).toBe(true);
  });
});
