/**
 * Decimal-safe fixed-cost arithmetic (Slice 5, Phase 4; corrected per the
 * Slice 5 review). Scaled-BigInt implementation: strict decimal-string
 * parsing, bounded magnitude, exact multiplication, documented rational
 * rounding (half-up at the final formatting step — no early truncation).
 * Zero baselines never produce percentages (null instead of infinity/NaN).
 * Numeric equality is normalized (10.0 == 10.00). No expression evaluation,
 * no FX conversion, no floating point.
 */

const MAX_TOTAL_DIGITS = 15;
const DECIMAL_PATTERN = /^\d+(\.\d{1,6})?$/;

export interface ParsedDecimal {
  /** Unscaled integer magnitude, sign applied. */
  scaled: bigint;
  /** Number of fractional digits. */
  scale: number;
}

/** Strict decimal-string parsing. Rejects signs, exponents, huge magnitudes. */
export function parseDecimalString(input: string): ParsedDecimal | null {
  const trimmed = input.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) return null;
  const digitsOnly = trimmed.replace('.', '');
  if (digitsOnly.replace(/^0+/, '').length > MAX_TOTAL_DIGITS) return null;
  const [intPart, fracPart = ''] = trimmed.split('.');
  const scale = fracPart.length;
  return { scaled: BigInt(digitsOnly === '' ? '0' : digitsOnly), scale };
}

function scaleTo(value: ParsedDecimal, scale: number): bigint {
  if (value.scale === scale) return value.scaled;
  if (value.scale < scale) return value.scaled * 10n ** BigInt(scale - value.scale);
  // Truncation only when the caller asked for a smaller scale; comparisons
  // should use alignScale instead.
  return value.scaled / 10n ** BigInt(value.scale - scale);
}

function alignScale(a: ParsedDecimal, b: ParsedDecimal): { a: bigint; b: bigint; scale: number } {
  const scale = Math.max(a.scale, b.scale);
  return { a: scaleTo(a, scale), b: scaleTo(b, scale), scale };
}

/** Normalize a decimal string for comparisons (10.0 == 10.00). */
export function normalizeDecimalString(input: string): ParsedDecimal | null {
  return parseDecimalString(input);
}

/** Align two parsed decimals to their maximum scale (exported alias). */
export function alignScaleOf(a: ParsedDecimal, b: ParsedDecimal): { a: bigint; b: bigint; scale: number } {
  return alignScale(a, b);
}

/** Numeric equality via normalized decimals: 10.0 == 10.00. */
export function decimalEquals(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  const na = normalizeDecimalString(a);
  const nb = normalizeDecimalString(b);
  if (na === null || nb === null) return false;
  const aligned = alignScale(na, nb);
  return aligned.a === aligned.b;
}

/** Exact decimal multiplication: scaled × scale(result) = sum of scales. */
export function multiplyDecimal(a: ParsedDecimal, b: ParsedDecimal): ParsedDecimal {
  const scaled = a.scaled * b.scaled;
  const scale = a.scale + b.scale;
  return { scaled, scale };
}

/** Half-up rounding to exactly `digits` fractional digits, rendered as a string. */
export function formatDecimal(value: ParsedDecimal, digits = 2): string {
  let { scaled, scale } = value;
  if (scale < digits) {
    scaled *= 10n ** BigInt(digits - scale);
    scale = digits;
  } else if (scale > digits) {
    const drop = BigInt(10 ** (scale - digits));
    const half = drop / 2n;
    const negative = scaled < 0n;
    const magnitude = negative ? -scaled : scaled;
    scaled = (negative ? -1n : 1n) * ((magnitude + half) / drop);
    scale = digits;
  }
  const negative = scaled < 0n;
  const magnitudeString = (negative ? -scaled : scaled).toString().padStart(scale + 1, '0');
  const intPart = magnitudeString.slice(0, magnitudeString.length - scale) || '0';
  const fracPart = scale > 0 ? `.${magnitudeString.slice(magnitudeString.length - scale)}` : '';
  return `${negative ? '-' : ''}${intPart}${fracPart}`;
}

export interface CostInput {
  /** Source-backed per-unit price as a decimal string (e.g. "19.99"). */
  unitPrice: string;
  seats: number;
  /** Months covered by the commitment (12 for annual prepaid). */
  months: number;
}

export type CostResult = { kind: 'ok'; amount: string } | { kind: 'error'; reason: string };

/**
 * Fixed-cost total: unit price × seats × months. Only this small scope is
 * implemented — no FX, usage billing, tiered pricing or taxes.
 */
export function computeTotal(input: CostInput): CostResult {
  const price = parseDecimalString(input.unitPrice);
  if (price === null) return { kind: 'error', reason: `unsupported unit price "${input.unitPrice}"` };
  if (!Number.isInteger(input.seats) || input.seats < 1 || input.seats > 100000) {
    return { kind: 'error', reason: 'seats outside the supported range' };
  }
  if (!Number.isInteger(input.months) || input.months < 1 || input.months > 36) {
    return { kind: 'error', reason: 'months outside the supported range' };
  }
  const seats = { scaled: BigInt(input.seats), scale: 0 };
  const months = { scaled: BigInt(input.months), scale: 0 };
  const total = multiplyDecimal(multiplyDecimal(price, seats), months);
  return { kind: 'ok', amount: formatDecimal(total, 2) };
}

/**
 * Percentage change between two supported comparable observations, computed
 * with rational precision and rounded half-up at the FINAL formatting step
 * (no early truncation: 1 → 1.23456 is 23.46%, not 23.45%). Zero baseline
 * yields null (never infinity/NaN); non-numeric inputs yield null.
 */
export function deltaPercent(baseline: string, current: string): string | null {
  const base = parseDecimalString(baseline);
  const currentParsed = parseDecimalString(current);
  if (base === null || currentParsed === null) return null;
  const aligned = alignScale(base, currentParsed);
  if (aligned.a === 0n) return null;
  const diff = aligned.b - aligned.a;
  if (diff === 0n) return '0.00';
  // percent = (diff/a) × 100. The aligned scales cancel in the ratio, so the
  // result is scaled by 10^4 for precision and rounded half-up at the final
  // formatting step (no early truncation).
  const scaled = (diff * 100n * 10000n) / aligned.a;
  return formatDecimal({ scaled, scale: 4 }, 2);
}
