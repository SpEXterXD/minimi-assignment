/**
 * Bounded heuristic for explicit current-verification requests (review
 * finding 4). This is a POLICY input for the direct-answer path only — it is
 * NOT a complete intent classifier and no model call is spent on it. It
 * deliberately stays conservative:
 * - writing/creative intents are excluded outright (no needless searches for
 *   "write a sentence containing 'today'");
 * - recency/change markers are matched OUTSIDE quotation marks, so quoted
 *   words like 'today' or 'changed' never trigger on their own;
 * - a check/research intent must co-occur with a recency/change marker.
 */
const RECENCY_MARKER =
  /\b(current|currently|latest|newest|today|now|right now|updated?|changed?|changed? since|new)\b/i;
const CHECK_INTENT =
  /\b(check|verify|confirm|look ?up|find out|has\b|have\b|did\b|is there|what'?s\b|what is\b|price|pricing|cost|version|release)\b/i;
const WRITING_INTENT =
  /\b(write|draft|compose|quote|imagine|story|joke|poem|sentence|paragraph|essay|email|letter)\b/i;

function stripQuotedSegments(message: string): string {
  return message
    .replace(/"[^"]*"/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/‘[^’]*’/g, ' ');
}

export function looksLikeCurrentVerificationRequest(message: string): boolean {
  if (WRITING_INTENT.test(message)) return false;
  const withoutQuotes = stripQuotedSegments(message);
  return RECENCY_MARKER.test(withoutQuotes) && CHECK_INTENT.test(withoutQuotes);
}

/**
 * Audit-style follow-up over RESOLVED history ("Is your answer still correct
 * today?", "Has any pricing changed since then?"). Quoting or recalling an
 * earlier question alone is NOT an audit — this matches only follow-ups that
 * ask whether a previous answer still holds. Heuristic, bounded, disclosed.
 */
const AUDIT_FOLLOWUP = /\b(is\s+(your|the)\s+answer\s+still|still\s+(correct|valid|accurate|true|work)|has\b[^.?]*\bchanged|changed?\s+since|since\s+then|pricing\s+changed)\b/i;

export function isAuditFollowUp(message: string): boolean {
  const withoutQuotes = stripQuotedSegments(message);
  return AUDIT_FOLLOWUP.test(withoutQuotes);
}
