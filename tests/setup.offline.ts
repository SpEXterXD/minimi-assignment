import { afterEach, beforeAll } from 'vitest';

/**
 * Fail-closed offline test boundary (review finding 5).
 *
 * The default global fetch is replaced with a throwing recorder BEFORE any
 * test runs, and an afterEach hook fails the current test if any network call
 * was ATTEMPTED — even if application code caught the thrown error and turned
 * it into an error event. Provider tests must inject their own mock
 * `fetchImpl`; live probing stays a separate opt-in command (`npm run probe`).
 *
 * Do not depend on missing keys or sandbox networking to keep tests offline.
 */
const attemptedCalls: Array<{ input: unknown; init: RequestInit | undefined }> = [];

beforeAll(() => {
  const offlineFetch = ((input: unknown, init?: RequestInit) => {
    attemptedCalls.push({ input, init });
    throw new Error(
      'offline-tests: a network fetch was attempted. Inject a mock fetchImpl instead of using the global fetch.',
    );
  }) as typeof fetch;
  globalThis.fetch = offlineFetch;
});

afterEach(() => {
  if (attemptedCalls.length > 0) {
    const count = attemptedCalls.length;
    const first = attemptedCalls[0];
    attemptedCalls.length = 0;
    throw new Error(
      `offline-tests: ${count} network call(s) were attempted during this test ` +
        `(first input: ${String(first?.input).slice(0, 120)}). Tests must stay fully offline.`,
    );
  }
});
