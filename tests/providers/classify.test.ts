import { describe, expect, it } from 'vitest';
import { classifyHttpFailure } from '../../src/providers/classify.ts';

function headers(record: Record<string, string> = {}): { get(name: string): string | null } {
  return { get: (name: string) => record[name] ?? null };
}

const MINUTE_BODY =
  '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded: requests_per_minute; try again in 2 seconds"}}';
const DAILY_BODY =
  '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for requests_per_day; daily limit reached"}}';
const MONTHLY_BODY =
  '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Monthly quota exceeded"}}';
const GENERIC_EXHAUSTED_BODY =
  '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}';
const TOKEN_WINDOW_BODY =
  '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Per-minute tokens_per_minute quota exceeded"}}';

describe('quota classification with scope evidence (review finding 4)', () => {
  it('treats minute-window quota evidence as transient throttling, not exhausted allowance (review reproduction)', () => {
    const error = classifyHttpFailure(429, headers(), MINUTE_BODY, []);
    expect(error.category).toBe('rate-limit');
    expect(error.quotaWindow).toBe('minute');
    expect(error.retryAfterMs).toBe(2000);
  });

  it('parses the retry hint from the message when no Retry-After header exists', () => {
    const error = classifyHttpFailure(429, headers(), TOKEN_WINDOW_BODY, []);
    expect(error.category).toBe('rate-limit');
    expect(error.quotaWindow).toBe('minute');
    expect(error.retryAfterMs).toBeNull();
  });

  it('keeps generic RESOURCE_EXHAUSTED without window evidence unknown', () => {
    const error = classifyHttpFailure(429, headers(), GENERIC_EXHAUSTED_BODY, []);
    expect(error.category).toBe('rate-limit-unknown');
    expect(error.quotaWindow).toBe('unknown');
    expect(error.retryAfterMs).toBeNull();
  });

  it('classifies explicit daily exhaustion as allowance-exhausted even when Retry-After is present', () => {
    const error = classifyHttpFailure(429, headers({ 'retry-after': '60' }), DAILY_BODY, []);
    expect(error.category).toBe('allowance-exhausted');
    expect(error.quotaWindow).toBe('day');
    expect(error.retryAfterMs).toBe(60000);
  });

  it('classifies explicit monthly exhaustion as allowance-exhausted without a header', () => {
    const error = classifyHttpFailure(429, headers(), MONTHLY_BODY, []);
    expect(error.category).toBe('allowance-exhausted');
    expect(error.quotaWindow).toBe('month');
    expect(error.retryAfterMs).toBeNull();
  });

  it('uses the Retry-After header when no window evidence exists and keeps the window unknown', () => {
    const error = classifyHttpFailure(429, headers({ 'retry-after': '3' }), '{}', []);
    expect(error.category).toBe('rate-limit');
    expect(error.quotaWindow).toBe('unknown');
    expect(error.retryAfterMs).toBe(3000);
  });

  it('a 429 with no evidence at all stays rate-limit-unknown', () => {
    const error = classifyHttpFailure(429, headers(), '{"error":{"message":"slow down"}}', []);
    expect(error.category).toBe('rate-limit-unknown');
    expect(error.quotaWindow).toBe('unknown');
    expect(error.retryAfterMs).toBeNull();
  });

  it('non-429 classifications are unchanged and carry no quota window', () => {
    const auth = classifyHttpFailure(401, headers(), '{"error":{"message":"bad key"}}', []);
    expect(auth.category).toBe('auth');
    expect(auth.quotaWindow).toBeUndefined();
    const capacity = classifyHttpFailure(503, headers(), '{}', []);
    expect(capacity.category).toBe('capacity');
  });
});
