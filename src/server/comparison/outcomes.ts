import type { EntityProposal, Qualifier } from './schema.ts';
import { alignScaleOf, normalizeDecimalString } from './calc.ts';
import { valueInPassage, type ResolvedEvidenceItem } from './evidence.ts';

/**
 * Comparability and qualified outcomes (Slice 5, Phase 3; corrected per the
 * Slice 5 review and the Slice 5 corrective review). The model's proposed
 * outcome is a PROPOSAL — application code enforces the supported constraints
 * from RESOLVED evidence items (never raw proposal fields):
 *
 * - Per-item provenance decides: an observation is only fact-supported when a
 *   VALID item whose own provenance is evidence-grade (archived capture or
 *   current search result) contains the observed value in its supporting
 *   passage. A stored assertion authenticates the statement, not the price
 *   fact; one strong item never authenticates a weaker sibling.
 * - Material qualifiers are PER SIDE ONLY — there is NO fallback to the
 *   entity-level request assumptions. Unknown material facts (currency, unit,
 *   billing period, commitment) block CONFIRMED EQUALITY as well as confirmed
 *   change; known incompatibilities force not-comparable.
 * - `needs-correction` establishment is UNSUPPORTED in this slice: correcting
 *   an earlier answer would require independently established period evidence
 *   contradicting a stored assertion, which this slice does not implement.
 *   The outcome therefore always downgrades to unverified (documented cut).
 * - Endpoint caveats are always appended for changed/same outcomes.
 */

export type EnforcedOutcome =
  | 'changed-observation'
  | 'same-observed-value'
  | 'needs-correction'
  | 'not-comparable'
  | 'unverified';

export interface SideSupport {
  value: string | null;
  /** RESOLVED evidence items (per-item provenance from the unified boundary). */
  items: readonly ResolvedEvidenceItem[];
  /** Per-side qualifiers ONLY (null when the model supplied none). */
  qualifiers: Qualifier | null;
}

export interface OutcomeEnforcement {
  outcome: EnforcedOutcome;
  changedFromProposal: boolean;
  caveatAdditions: string[];
}

function known(value: string | number | null | undefined): boolean {
  return value !== null && value !== undefined;
}

function materialMismatch(a: Qualifier, b: Qualifier): string | null {
  if (known(a.currency) && known(b.currency) && a.currency !== b.currency) return 'currency';
  if (known(a.unit) && known(b.unit) && a.unit !== b.unit) return 'unit';
  if (known(a.billingPeriod) && known(b.billingPeriod) && a.billingPeriod !== b.billingPeriod) {
    return 'billing period';
  }
  if (known(a.commitmentMonths) && known(b.commitmentMonths) && a.commitmentMonths !== b.commitmentMonths) {
    return 'billing commitment';
  }
  if (known(a.region) && known(b.region) && a.region !== b.region) return 'region';
  if (known(a.plan) && known(b.plan) && a.plan !== b.plan) return 'plan';
  return null;
}

function promotionMismatch(a: Qualifier, b: Qualifier): boolean {
  // An introductory/promotional price and a regular price are different offers
  // even when the amounts happen to match.
  const aPromo = typeof a.promotion === 'string' && a.promotion.length > 0;
  const bPromo = typeof b.promotion === 'string' && b.promotion.length > 0;
  return aPromo !== bPromo;
}

/** Material facts that must be known for a price comparison to be verified. */
function hasMaterialUnknown(a: Qualifier | null, b: Qualifier | null): boolean {
  // For price comparisons the currency, unit, rate period AND commitment are
  // material: an unknown fact on either side prevents establishing equal OR
  // changed comparable prices (identical numbers do not establish this).
  return (
    !known(a?.currency) || !known(b?.currency) ||
    !known(a?.unit) || !known(b?.unit) ||
    !known(a?.billingPeriod) || !known(b?.billingPeriod) ||
    !known(a?.commitmentMonths) || !known(b?.commitmentMonths)
  );
}

/** Numeric equality via normalized decimals: 10.0 == 10.00. Values that do
 * not parse as pure decimals (e.g. "$10 per month") compare as normalized
 * text; a decimal and a non-decimal are never equal. */
function numericEqual(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  const na = normalizeDecimalString(a);
  const nb = normalizeDecimalString(b);
  if (na === null || nb === null) {
    if (na !== null || nb !== null) return false;
    return a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();
  }
  const aligned = alignScaleOf(na, nb);
  return aligned.a === aligned.b;
}

/**
 * Does a valid, EVIDENCE-GRADE item support the observation's VALUE? The
 * value must appear in THAT item's supporting passage — a stored-assertion
 * item can never support the fact, and a strong item elsewhere on the side
 * cannot authenticate this one (per-reference provenance, corrective finding 1).
 */
export function valueSupportedByItems(
  value: string | null,
  items: readonly ResolvedEvidenceItem[],
): boolean {
  if (value === null) return false;
  return items.some(
    (item) =>
      item.valid &&
      (item.provenance === 'archived-evidence' || item.provenance === 'current-evidence') &&
      item.ref.passage.length > 0 &&
      valueInPassage(value, item.ref.passage),
  );
}

/**
 * The archived items that support the baseline value, for date-support gating.
 */
function valueSupportingArchivedItems(
  value: string | null,
  items: readonly ResolvedEvidenceItem[],
): ResolvedEvidenceItem[] {
  if (value === null) return [];
  return items.filter(
    (item) =>
      item.valid &&
      item.provenance === 'archived-evidence' &&
      item.ref.passage.length > 0 &&
      valueInPassage(value, item.ref.passage),
  );
}

/**
 * Enforce the supported outcome for one entity. Per-item provenance and
 * per-side qualifiers decide; the model's proposal, source enum and shared
 * assumptions are hints, never proof.
 */
export function enforceOutcome(
  proposal: EntityProposal,
  baselineSupport: SideSupport,
  currentSupport: SideSupport,
): OutcomeEnforcement {
  const additions: string[] = [];
  let outcome: EnforcedOutcome = proposal.proposedOutcome;
  let changedFromProposal = false;

  // NO shared fallback: a side without its own qualifiers stays unknown
  // (corrective finding 2). Request assumptions are persisted separately.
  const baselineQualifiers = baselineSupport.qualifiers;
  const currentQualifiers = currentSupport.qualifiers;

  const mismatch = baselineQualifiers !== null && currentQualifiers !== null
    ? materialMismatch(baselineQualifiers, currentQualifiers)
    : null;
  const promotionConflict = baselineQualifiers !== null && currentQualifiers !== null
    ? promotionMismatch(baselineQualifiers, currentQualifiers)
    : false;
  const baselineFactSupported = valueSupportedByItems(
    baselineSupport.value,
    baselineSupport.items,
  );
  const currentFactSupported = valueSupportedByItems(
    currentSupport.value,
    currentSupport.items,
  );
  const baselineProvenance =
    baselineFactSupported
      ? 'archived-evidence'
      : baselineSupport.items.some((item) => item.valid && item.provenance === 'stored-assertion')
        ? 'stored-assertion'
        : 'unknown';

  // Known incompatible material qualifiers or promotion type override
  // everything (both observations are still preserved in the row).
  if (mismatch !== null || promotionConflict) {
    const reason = mismatch !== null ? `${mismatch} differs` : 'one observation is promotional/introductory and the other is a regular price';
    outcome = 'not-comparable';
    additions.push(`Not comparable: ${reason} between the baseline and current observations.`);
    return { outcome, changedFromProposal: outcome !== proposal.proposedOutcome, caveatAdditions: additions };
  }

  if (outcome === 'changed-observation' || outcome === 'same-observed-value') {
    if (!baselineFactSupported || !currentFactSupported) {
      outcome = 'unverified';
      changedFromProposal = outcome !== proposal.proposedOutcome;
      if (!baselineFactSupported) {
        additions.push(
          baselineProvenance === 'stored-assertion'
            ? 'The earlier answer quoted a price without stored evidence; it remains an assertion, not a verified baseline.'
            : 'No supporting historical evidence was found for the baseline.',
        );
      }
      if (!currentFactSupported) {
        additions.push(
          currentSupport.value !== null
            ? 'The stated current value is not supported by the linked evidence passages.'
            : 'Current evidence does not support the stated current value.',
        );
      }
    } else if (hasMaterialUnknown(baselineQualifiers, currentQualifiers)) {
      // Both facts are supported, but a material fact is unknown on some
      // side: confirmed EQUALITY is blocked too — identical numbers do not
      // establish comparable prices (corrective finding 2).
      outcome = 'unverified';
      changedFromProposal = outcome !== proposal.proposedOutcome;
      additions.push(
        'A material qualifier (currency, unit, billing period or commitment) is unknown on at least one side, so the comparison is unverified; equal numbers do not establish comparable prices either.',
      );
    } else {
      const equal = numericEqual(baselineSupport.value, currentSupport.value);
      if (equal && outcome !== 'same-observed-value') {
        outcome = 'same-observed-value';
        changedFromProposal = true;
      }
      if (!equal && outcome !== 'changed-observation') {
        outcome = 'changed-observation';
        changedFromProposal = true;
      }
      if (outcome === 'changed-observation') {
        additions.push('Two endpoint observations establish the change between them but not the exact date pricing changed.');
      }
      if (outcome === 'same-observed-value') {
        additions.push('Endpoint observations agree; this does not establish that pricing never changed between them.');
      }
    }
  }

  // Baseline DATE support (corrective finding 1): a confirmed endpoint at the
  // earlier date needs either a contemporaneous capture or an explicitly
  // dated notice in the capture itself. A late retrieval attached to an old
  // message establishes neither.
  if (outcome === 'changed-observation' || outcome === 'same-observed-value') {
    const supporting = valueSupportingArchivedItems(baselineSupport.value, baselineSupport.items);
    const dateEstablished = supporting.some(
      (item) => item.dateSupport === 'contemporaneous' || item.dateSupport === 'dated-notice',
    );
    if (supporting.length > 0 && !dateEstablished) {
      const retrievedAt = supporting[0]?.archivedRetrievedAtUtc ?? 'an unestablished time';
      outcome = 'unverified';
      changedFromProposal = true;
      additions.push(
        `The archived capture supporting the baseline was retrieved ${retrievedAt}, after the earlier answer, and the passage carries no explicit dated notice; a late retrieval alone cannot establish the price at the earlier date.`,
      );
    }
  }

  if (outcome === 'needs-correction') {
    // Documented UNSUPPORTED (corrective finding 2): establishing a genuine
    // correction of an earlier answer would require independently established
    // period evidence contradicting the stored assertion — a combination this
    // slice does not implement. Never report an unreachable branch as
    // implemented; always downgrade honestly.
    outcome = 'unverified';
    changedFromProposal = true;
    additions.push(
      'A correction of the earlier answer cannot be established in this slice; the earlier price remains an assertion unless independently dated evidence contradicts it, which is not implemented yet.',
    );
  }

  // Preserve the baseline observation even when change is unverified.
  if (outcome === 'unverified' && baselineSupport.value !== null && baselineProvenance === 'archived-evidence') {
    additions.push('The archived baseline observation is preserved below for reference.');
  }
  if (outcome === 'unverified' && baselineSupport.value !== null && baselineProvenance === 'stored-assertion') {
    additions.push(`The earlier answer quoted ${baselineSupport.value}; today's source lists ${currentSupport.value ?? 'a different price'} — whether pricing actually changed since then is not established.`);
  }

  return { outcome, changedFromProposal, caveatAdditions: additions };
}
