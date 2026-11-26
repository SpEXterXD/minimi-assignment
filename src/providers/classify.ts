import type { ProviderError, ProviderErrorCategory } from './types.ts';

export function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(value);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

/** Replace credential values in text before it is shown or stored. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= 8) result = result.replaceAll(secret, '[redacted]');
  }
  return result;
}

// Window-evidence patterns for quota errors (review finding 4). A generic
// RESOURCE_EXHAUSTED status does NOT identify daily/monthly exhaustion; only
// explicit day/month evidence may classify as exhausted allowance.
const MINUTE_WINDOW_HINT =
  /(requests?_per_minute|tokens?_per_minute|\brpm\b|\btpm\b|per[- _]?minute)/i;
const DAY_WINDOW_HINT = /(requests?_per_day|\brpd\b|daily|per[- _]?day)/i;
const MONTH_WINDOW_HINT = /(monthly|per[- _]?month)/i;
const EXHAUSTION_HINT = /(quota|exhaust|resource_exhausted|limit.*reached)/i;
const RETRY_HINT =
  /try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)/i;

type QuotaWindow = 'minute' | 'day' | 'month' | 'unknown';

function retryHintMs(bodyText: string): number | null {
  const match = RETRY_HINT.exec(bodyText);
  if (match === null) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = (match[2] ?? '').toLowerCase();
  if (unit.startsWith('ms') || unit.startsWith('milli')) return Math.round(value);
  if (unit.startsWith('m')) return Math.round(value * 60_000);
  return Math.round(value * 1000);
}

/**
 * Returns the evidenced quota window, 'unknown' when exhaustion evidence
 * exists without an identifiable window, and null when there is no quota
 * evidence at all.
 */
function quotaWindowOf(bodyText: string): QuotaWindow | null {
  if (DAY_WINDOW_HINT.test(bodyText)) return 'day';
  if (MONTH_WINDOW_HINT.test(bodyText)) return 'month';
  if (MINUTE_WINDOW_HINT.test(bodyText)) return 'minute';
  if (EXHAUSTION_HINT.test(bodyText)) return 'unknown';
  return null;
}

interface MinimalHeaders {
  get(name: string): string | null;
}

/**
 * Classify an HTTP failure from status, headers and body (brief §11).
 *
 * Quota rules (review finding 4):
 * - explicit day/month evidence → 'allowance-exhausted', even when a
 *   Retry-After header is present (a retry suggestion does not override
 *   explicit daily/monthly exhaustion evidence);
 * - minute/token-window evidence → 'rate-limit' (transient throttling); the
 *   retry hint may come from the message when no header exists;
 * - generic RESOURCE_EXHAUSTED without window evidence → 'rate-limit-unknown'
 *   ("missing Retry-After does not prove daily exhaustion" — and neither does
 *   a generic exhausted status).
 */
export function classifyHttpFailure(
  status: number,
  headers: MinimalHeaders,
  bodyText: string,
  secrets: readonly string[],
): ProviderError {
  const headerMs = parseRetryAfter(headers.get('retry-after'));
  const excerpt = redactSecrets(bodyText.slice(0, 300).replace(/\s+/g, ' ').trim(), secrets);
  const message = `HTTP ${status} from model provider${excerpt ? `: ${excerpt}` : ''}`;

  let category: ProviderErrorCategory;
  if (status === 401 || status === 403) {
    category = 'auth';
  } else if (status === 400 || status === 404 || status === 422) {
    category = 'invalid-request';
  } else if (status === 429) {
    const window = quotaWindowOf(bodyText);
    const retryAfterMs = headerMs ?? retryHintMs(bodyText);
    if (window === 'day' || window === 'month') {
      return { category: 'allowance-exhausted', message, status, retryAfterMs, quotaWindow: window };
    }
    if (window === 'minute') {
      return { category: 'rate-limit', message, status, retryAfterMs, quotaWindow: 'minute' };
    }
    if (headerMs !== null) {
      return { category: 'rate-limit', message, status, retryAfterMs, quotaWindow: 'unknown' };
    }
    return { category: 'rate-limit-unknown', message, status, retryAfterMs: null, quotaWindow: 'unknown' };
  } else if (status === 503 || status === 529) {
    category = 'capacity';
  } else if (status >= 500 || status === 408 || status === 425) {
    category = 'transient';
  } else {
    category = 'unknown';
  }
  return { category, message, status, retryAfterMs: headerMs };
}
