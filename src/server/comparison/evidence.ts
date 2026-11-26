import type { EvidenceRef } from './schema.ts';
import { decimalEquals } from './calc.ts';

/**
 * Unified evidence boundary (Slice 5 corrective review, finding 1). Every
 * model-proposed evidence reference resolves to ONE server-owned record that
 * binds: the actual supporting passage, the observed value IN that passage,
 * per-item provenance (never a side-wide flag), source kind/IDs, the
 * owner/run relationship behind archived captures, and the authenticated
 * observation time. The model's `ref.value` is NEVER an alternative source of
 * truth — it only names what the passage must contain.
 *
 * Provenance is derived from WHAT WAS RESOLVED:
 * - 'current-evidence' — a current-turn registered source alias (S-ref) whose
 *   dispatched excerpt contains the passage.
 * - 'archived-evidence' — a captured source linked to the historical answer's
 *   OWN run (owner-checked through runs/searches), whose captured content
 *   contains the passage.
 * - 'stored-assertion' — the passage appears in the historical MESSAGE body:
 *   it authenticates what was said, not whether the price fact was true.
 *
 * Historical references can NEVER support the current side: today's
 * observation must come from today's search evidence.
 */

export type EvidenceProvenance = 'stored-assertion' | 'archived-evidence' | 'current-evidence';

/**
 * Baseline date support for an archived item (kept DISTINCT from captured
 * text and asserted dates):
 * - 'contemporaneous' — the capture was retrieved within 24h of the historical
 *   answer, so it plausibly reflects the price at answer time.
 * - 'dated-notice' — a later capture whose passage carries an explicit full
 *   calendar date on or before the answer date (an explicitly dated notice).
 * - 'unestablished' — a late retrieval without an explicit dated notice:
 *   retrieval alone cannot prove the price at the earlier date.
 */
export type BaselineDateSupport = 'contemporaneous' | 'dated-notice' | 'unestablished';

/**
 * One archived-capture manifest entry (Slice 6 Phase 0). The manifest is
 * built ONCE during assembly from run/owner-checked database captures and is
 * the SINGLE authority for archived evidence: it holds the public capture
 * reference the model was shown, its parent message, the actual source/run
 * association, the authenticated retrieval time and the EXACT excerpt that
 * was sent. Validation never re-reads the database, so omitted captures and
 * text beyond the excerpt boundary cannot become model-visible support.
 */
export interface ArchivedManifestEntry {
  /** Public reference exactly as displayed, e.g. "H2·A1". */
  captureRef: string;
  /** Parent original-message ref, e.g. "H2" (kept distinct from captureRef). */
  parentRef: string;
  /** Server-owned parent message id. */
  messageId: string;
  /** The archived source row behind this public ref. */
  sourceId: string;
  /** Authenticated capture retrieval time. */
  retrievedAtUtc: string | null;
  /** Parent message creation time (for baseline date support). */
  parentCreatedAtUtc: string;
  /** The EXACT excerpt text that was exposed to the model. */
  excerpt: string;
}

export interface EvidenceLookup {
  /** Current-turn registered source aliases (e.g. "S1") → sent excerpt. */
  currentAlias: (alias: string) => { content: string; url: string } | null;
  /** Historical records by server ref (e.g. "H2") → sent content + ids. */
  historicalRef: (ref: string) => { content: string; messageId: string; createdAtUtc: string } | null;
  /** Resolve a DISPLAYED capture reference ("H2·A1") to its manifest entry. */
  archivedCaptureRef: (captureRef: string) => ArchivedManifestEntry | null;
  /** Exposed capture entries of one parent message (legacy H-ref support). */
  exposedCapturesForParent: (messageId: string) => ArchivedManifestEntry[];
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

const NUMBER_TOKEN = /\d+(?:\.\d+)?/g;

/**
 * Does `value` appear in `passage` with numeric tokens matched at FULL token
 * strength (a review finding 1 requirement: a price must match the supported
 * numeric amount, not an arbitrary substring of another number)? "10" does
 * NOT match "100" or "110"; "10.0" matches "10.00"; non-numeric values fall
 * back to normalized substring matching.
 */
export function valueInPassage(value: string, passage: string): boolean {
  const normalizedValue = normalizeText(value);
  const normalizedPassage = normalizeText(passage);
  if (normalizedValue.length === 0 || normalizedPassage.length === 0) return false;
  const valueTokens = normalizedValue.match(NUMBER_TOKEN) ?? [];
  if (valueTokens.length === 0) {
    return normalizedPassage.includes(normalizedValue);
  }
  const passageTokens = normalizedPassage.match(NUMBER_TOKEN) ?? [];
  for (const token of valueTokens) {
    const matched = passageTokens.some((passageToken) => decimalEquals(token, passageToken));
    if (!matched) return false;
  }
  return true;
}

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const DAY_MONTH_YEAR = /(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/;
const MONTH_DAY_YEAR = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/;
const ISO_DATE = /(\d{4})-(\d{2})-(\d{2})/;

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1000 || year > 9999) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/**
 * The FIRST explicit full calendar date (day, month AND year) found in the
 * passage, as UTC milliseconds at that date's midnight — or null. Bounded and
 * deterministic; relative words are deliberately NOT resolved here.
 */
export function explicitNoticeDateUtcMs(passage: string): number | null {
  const text = passage.replace(/\s+/g, ' ');
  const iso = ISO_DATE.exec(text);
  if (iso !== null) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (validCalendarDate(year, month, day)) return Date.UTC(year, month - 1, day);
  }
  const dmy = DAY_MONTH_YEAR.exec(text);
  if (dmy !== null) {
    const month = MONTHS[dmy[2]!.toLowerCase()];
    const day = Number(dmy[1]);
    const year = Number(dmy[3]);
    if (month !== undefined && validCalendarDate(year, month, day)) return Date.UTC(year, month - 1, day);
  }
  const mdy = MONTH_DAY_YEAR.exec(text);
  if (mdy !== null) {
    const month = MONTHS[mdy[1]!.toLowerCase()];
    const day = Number(mdy[2]);
    const year = Number(mdy[3]);
    if (month !== undefined && validCalendarDate(year, month, day)) return Date.UTC(year, month - 1, day);
  }
  return null;
}

const CONTEMPORANEOUS_WINDOW_MS = 24 * 60 * 60 * 1000;

function baselineDateSupportFor(passage: string, messageCreatedAtUtc: string, captureRetrievedAtUtc: string | null): BaselineDateSupport {
  const messageMs = Date.parse(messageCreatedAtUtc);
  if (!Number.isFinite(messageMs)) return 'unestablished';
  const captureMs = captureRetrievedAtUtc !== null ? Date.parse(captureRetrievedAtUtc) : NaN;
  if (Number.isFinite(captureMs) && Math.abs(captureMs - messageMs) <= CONTEMPORANEOUS_WINDOW_MS) {
    return 'contemporaneous';
  }
  const noticeMs = explicitNoticeDateUtcMs(passage);
  if (noticeMs !== null && noticeMs <= messageMs + CONTEMPORANEOUS_WINDOW_MS) {
    return 'dated-notice';
  }
  return 'unestablished';
}

export interface ResolvedEvidenceItem {
  ref: EvidenceRef;
  valid: boolean;
  reason: string | null;
  /** Derived per-item from what actually resolved — never the model's enum. */
  provenance: EvidenceProvenance | null;
  /** The server-owned content the passage was authenticated against. */
  checkedContent: string | null;
  /** Set when provenance is 'archived-evidence'. */
  archivedSourceId: string | null;
  archivedRetrievedAtUtc: string | null;
  /** Set when provenance is 'archived-evidence' (baseline date support). */
  dateSupport: BaselineDateSupport | null;
  /** The historical message id the ref resolved through (historical refs). */
  messageId: string | null;
}

function unsupported(ref: EvidenceRef, reason: string): ResolvedEvidenceItem {
  return { ref, valid: false, reason, provenance: null, checkedContent: null, archivedSourceId: null, archivedRetrievedAtUtc: null, dateSupport: null, messageId: null };
}

/**
 * Resolve ONE proposed reference into a server-owned evidence record. `side`
 * is enforced: baseline evidence must reference history; current evidence
 * must reference a current-turn alias (wrong-side references are rejected).
 */
export function resolveEvidenceItem(
  ref: EvidenceRef,
  side: 'baseline' | 'current',
  lookup: EvidenceLookup,
): ResolvedEvidenceItem {
  if (side === 'current' && ref.kind !== 'current-alias') {
    return unsupported(ref, 'current evidence must reference a current-turn source alias (S-ref); historical references cannot be relabeled as today\'s search evidence');
  }
  if (side === 'baseline' && ref.kind !== 'historical-ref' && ref.kind !== 'archived-capture') {
    return unsupported(ref, 'baseline evidence must reference a historical record (H-ref) or a displayed archived capture');
  }
  if (ref.kind === 'archived-capture') {
    // The public capture reference must be one the model was actually shown
    // (the manifest); fabricated labels and omitted captures do not resolve.
    const entry = lookup.archivedCaptureRef(ref.ref);
    if (entry === null) {
      return unsupported(ref, 'unknown or unexposed archived-capture reference (cite the capture references displayed with the history)');
    }
    if (!normalizeText(entry.excerpt).includes(normalizeText(ref.passage))) {
      return { ref, valid: false, reason: 'supporting passage not found within the displayed capture excerpt', provenance: 'archived-evidence', checkedContent: entry.excerpt, archivedSourceId: entry.sourceId, archivedRetrievedAtUtc: entry.retrievedAtUtc, dateSupport: null, messageId: entry.messageId };
    }
    if (ref.value !== undefined && !valueInPassage(ref.value, ref.passage)) {
      return { ref, valid: false, reason: 'observed value does not appear in the supporting capture passage', provenance: 'archived-evidence', checkedContent: entry.excerpt, archivedSourceId: entry.sourceId, archivedRetrievedAtUtc: entry.retrievedAtUtc, dateSupport: null, messageId: entry.messageId };
    }
    return {
      ref,
      valid: true,
      reason: null,
      provenance: 'archived-evidence',
      checkedContent: entry.excerpt,
      archivedSourceId: entry.sourceId,
      archivedRetrievedAtUtc: entry.retrievedAtUtc,
      dateSupport: baselineDateSupportFor(ref.passage, entry.parentCreatedAtUtc, entry.retrievedAtUtc),
      messageId: entry.messageId,
    };
  }
  if (ref.kind === 'current-alias') {
    const source = lookup.currentAlias(ref.ref);
    if (source === null) return unsupported(ref, 'unknown or unresolvable current alias');
    if (!normalizeText(source.content).includes(normalizeText(ref.passage))) {
      return unsupported(ref, 'supporting passage not found in the linked current source');
    }
    if (ref.value !== undefined && !valueInPassage(ref.value, ref.passage)) {
      return { ref, valid: false, reason: 'observed value does not appear in the supporting passage', provenance: 'current-evidence', checkedContent: source.content, archivedSourceId: null, archivedRetrievedAtUtc: null, dateSupport: null, messageId: null };
    }
    return { ref, valid: true, reason: null, provenance: 'current-evidence', checkedContent: source.content, archivedSourceId: null, archivedRetrievedAtUtc: null, dateSupport: null, messageId: null };
  }
  // Historical reference: resolve to the message first.
  const record = lookup.historicalRef(ref.ref);
  if (record === null) return unsupported(ref, 'unknown or unresolvable historical reference');
  // Legacy parent-ref support (explicit semantics): an H-ref may carry
  // archived evidence ONLY when its passage lies inside a capture excerpt
  // that was actually EXPOSED in this synthesis context (the manifest).
  // Hidden captures are unreachable — no second database read exists here.
  for (const entry of lookup.exposedCapturesForParent(record.messageId)) {
    if (normalizeText(entry.excerpt).includes(normalizeText(ref.passage))) {
      if (ref.value !== undefined && !valueInPassage(ref.value, ref.passage)) {
        return { ref, valid: false, reason: 'observed value does not appear in the supporting archived passage', provenance: 'archived-evidence', checkedContent: entry.excerpt, archivedSourceId: entry.sourceId, archivedRetrievedAtUtc: entry.retrievedAtUtc, dateSupport: null, messageId: record.messageId };
      }
      return {
        ref,
        valid: true,
        reason: null,
        provenance: 'archived-evidence',
        checkedContent: entry.excerpt,
        archivedSourceId: entry.sourceId,
        archivedRetrievedAtUtc: entry.retrievedAtUtc,
        dateSupport: baselineDateSupportFor(ref.passage, entry.parentCreatedAtUtc, entry.retrievedAtUtc),
        messageId: record.messageId,
      };
    }
  }
  // Message body: authenticates what was said — still an assertion.
  if (normalizeText(record.content).includes(normalizeText(ref.passage))) {
    if (ref.value !== undefined && !valueInPassage(ref.value, ref.passage)) {
      return { ref, valid: false, reason: 'observed value does not appear in the supporting passage', provenance: 'stored-assertion', checkedContent: record.content, archivedSourceId: null, archivedRetrievedAtUtc: null, dateSupport: null, messageId: record.messageId };
    }
    return { ref, valid: true, reason: null, provenance: 'stored-assertion', checkedContent: record.content, archivedSourceId: null, archivedRetrievedAtUtc: null, dateSupport: null, messageId: record.messageId };
  }
  return unsupported(ref, 'supporting passage not found in the linked history or archived capture');
}

/** Legacy single-ref validation, expressed through the unified boundary. */
export interface EvidenceValidation {
  ref: EvidenceRef;
  valid: boolean;
  reason: string | null;
}

export function validateEvidenceRef(
  ref: EvidenceRef,
  lookup: EvidenceLookup,
): EvidenceValidation {
  // Legacy callers did not distinguish sides; historical refs on either side
  // were accepted. Resolution without a side uses baseline semantics for
  // historical refs and current semantics for aliases (unchanged acceptance).
  const side = ref.kind === 'current-alias' ? 'current' : 'baseline';
  const resolved = resolveEvidenceItem(ref, side, lookup);
  return { ref, valid: resolved.valid, reason: resolved.reason };
}

export function validateEvidenceSet(
  refs: readonly EvidenceRef[],
  lookup: EvidenceLookup,
): { valid: EvidenceValidation[]; hasValid: boolean } {
  const validations = refs.map((ref) => validateEvidenceRef(ref, lookup));
  return { valid: validations, hasValid: validations.some((validation) => validation.valid) };
}
