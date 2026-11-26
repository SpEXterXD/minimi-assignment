import type { ReferenceResolution } from '../history/resolver.ts';

/**
 * Bounded comparison-intent detection (Slice 5, Phase 1). NO extra model
 * call: uses the existing resolution plus bounded request cues. Deliberately
 * conservative — numbers alone never trigger comparison mode, and quoting or
 * writing requests never do either. Disclosed as a heuristic, not universal
 * intent understanding.
 *
 * Two paths:
 * - An explicit compare/versus verb is itself a comparison request
 *   (current-only comparisons with an unknown baseline are valid and surface
 *   as unverified rows).
 * - Pricing-only cues require a resolved historical episode being audited or
 *   rechecked; plain "what does X cost?" is normal research.
 */

const EXPLICIT_COMPARE_CUE = /\b(compare|comparison|versus|vs\.?)\b/i;
const PRICING_CUE =
  /\b(pricing|price[sd]?|plans?|cost[sd]?|cheaper|expensive|discount|annual|monthly|per seat|per-seat|billing)\b/i;
const WRITING_INTENT =
  /\b(write|draft|compose|quote|imagine|story|joke|poem|sentence|paragraph|essay|email|letter)\b/i;

export function isComparisonIntent(message: string, resolution: ReferenceResolution): boolean {
  if (WRITING_INTENT.test(message)) return false;
  const withoutQuotes = message.replace(/"[^"]*"/g, ' ').replace(/'[^']*'/g, ' ');
  if (EXPLICIT_COMPARE_CUE.test(withoutQuotes)) return true;
  return PRICING_CUE.test(withoutQuotes) && resolution.requested && resolution.status === 'resolved';
}
