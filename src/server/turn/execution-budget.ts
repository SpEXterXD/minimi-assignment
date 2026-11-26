import type { ProviderError } from '../../providers/types.ts';

/**
 * One shared turn-execution budget (Slice 6 Phase 1). A single boundary owns:
 *
 * - At most THREE model HTTP attempts per turn TOTAL — counting failed calls,
 *   repairs, retries and fallback across providers. There is no second
 *   three-attempt allowance for a backup provider.
 * - The one end-to-end deadline (default 60s), never reset on retry or
 *   provider switch. Conversational "today" is frozen at turn start and is
 *   unaffected by retry waits.
 * - At most ONE short transient retry for the WHOLE turn (Phase 2 policy).
 * - Conservative reservations: an attempt is counted when it REACHES a
 *   provider, even when it produces no text or is aborted. A config
 *   rejection or mandatory-input rejection never reaches a provider and is
 *   not counted.
 *
 * Recovery policy:
 * - NOT recoverable (no retry, no fallback): 'auth' (bad key), 'invalid-request'
 *   (disallowed model / schema or parameter incompatibility / local
 *   validation), 'allowance-exhausted' (explicit day/month evidence — never
 *   loop until reset), 'rate-limit-unknown' (an unknown 429 is not diagnosable;
 *   no reset time is invented — honest retryable-limitation failure),
 *   'protocol' (stream contract failure).
 * - Recoverable: 'rate-limit' (evidenced minute throttling), 'transient',
 *   'capacity' — at most ONE bounded, abortable wait for the whole turn.
 *   waitMs = min(usably-parsed wait hint ?? 1000, MAX_PROVIDER_RETRY_WAIT_MS).
 *   The wait is permitted only if it fits the remaining deadline AND the
 *   attempt budget can still complete useful work (a synthesis attempt must
 *   remain reachable after the retry).
 * - Fallback eligibility is decided by the runner (switch positions), never
 *   for auth/schema failures or ordinary wrong answers.
 */

export type AttemptPhase =
  | 'decision'
  | 'decision-repair'
  | 'query-repair'
  | 'verification-correction'
  | 'synthesis'
  | 'synthesis-repair'
  | 'fallback-planning'
  | 'fallback-synthesis';

export interface AttemptRecord {
  phase: AttemptPhase;
  provider: string;
  model: string;
  /** True when the request actually reached the provider (an HTTP attempt). */
  reachedProvider: boolean;
  /** Safe error category when the attempt failed. */
  errorCategory: string | null;
  /**
   * Current-source aliases EXACTLY supplied to this attempt (synthesis
   * dispatches only) — honest per-attempt inclusion/omission metadata
   * (Slice 6 review C). Absent for phases without an evidence manifest.
   */
  suppliedAliases?: string[];
  /** Displayed archive-capture references exactly supplied to this attempt. */
  suppliedCaptureRefs?: string[];
  /**
   * The declared character estimate for THIS dispatch (Slice 7 Phase 0): one
   * record per provider-reaching dispatch, including repeated context on
   * retry. Rejected candidate estimates are kept separate from dispatched
   * usage. Estimates are proxies, not billing measurements.
   */
  estimatedInputChars?: number;
}

export interface TurnBudgetDeps {
  /** Maximum provider-reaching model attempts for the WHOLE turn. */
  maxModelAttempts: number;
  /** Absolute deadline in the same clock domain as `nowMs`. */
  deadlineAtMs: number;
  /** Cap for a permitted transient-retry wait (MAX_PROVIDER_RETRY_WAIT_MS). */
  maxRetryWaitMs: number;
  /** Elapsed-time source (injected; suitable for deadline arithmetic). */
  nowMs: () => number;
  /** Abortable sleep (injected; tests never sleep for real quota windows). */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export type RecoveryDecision =
  | { kind: 'retry'; waitMs: number }
  | { kind: 'none'; reason: string };

const NON_RECOVERABLE_CATEGORIES: ReadonlySet<string> = new Set([
  'auth',
  'invalid-request',
  'allowance-exhausted',
  'rate-limit-unknown',
  'protocol',
]);

/** Bounded default wait when a recoverable error carries no usable hint. */
const DEFAULT_RETRY_WAIT_MS = 1000;

/**
 * Explicit application heuristic (Slice 6 review A): the minimum time the
 * remaining deadline must still cover AFTER a retry wait for one useful
 * completion attempt (synthesis + validation). This is a heuristic, NOT a
 * guarantee of model latency; a retry that leaves less than this is refused
 * as not-usefully-completable.
 */
const USEFUL_COMPLETION_HEADROOM_MS = 15000;

export class TurnExecutionBudget {
  private readonly deps: TurnBudgetDeps;
  private readonly records: AttemptRecord[] = [];
  private transientRetryUsed = false;

  constructor(deps: TurnBudgetDeps) {
    this.deps = deps;
  }

  nowMs(): number {
    return this.deps.nowMs();
  }

  remainingMs(): number {
    return Math.max(0, this.deps.deadlineAtMs - this.deps.nowMs());
  }

  deadlineExceeded(): boolean {
    return this.deps.nowMs() >= this.deps.deadlineAtMs;
  }

  /** Provider-reaching attempts recorded so far. */
  attemptsUsed(): number {
    return this.records.filter((record) => record.reachedProvider).length;
  }

  attemptsRemaining(): number {
    return Math.max(0, this.deps.maxModelAttempts - this.attemptsUsed());
  }

  attempts(): readonly AttemptRecord[] {
    return this.records;
  }

  /**
   * Whether one more provider dispatch fits BOTH attempt budget and deadline.
   * A config/mandatory-input rejection is checked by the caller BEFORE this —
   * such rejections never count as attempts.
   */
  canDispatch(): boolean {
    return this.attemptsRemaining() > 0 && !this.deadlineExceeded();
  }

  recordAttempt(record: AttemptRecord): void {
    if (record.reachedProvider) {
      this.records.push(record);
      return;
    }
    // Non-provider rejections are recorded for telemetry but never counted.
    this.records.push({ ...record, reachedProvider: false });
  }

  /**
   * Phase 2 recovery decision for a failed provider attempt. Exactly ONE
   * transient retry is permitted for the whole turn, only for recoverable
   * categories, only when the bounded wait fits the remaining deadline and a
   * useful attempt remains after it (synthesis reachability is the caller's
   * minimum reservation — pass `minimumAttemptsToKeep`).
   */
  planRecovery(
    error: ProviderError,
    minimumAttemptsToKeep: number,
  ): RecoveryDecision {
    if (error.category === 'aborted') {
      return { kind: 'none', reason: 'cancelled-or-deadline' };
    }
    if (NON_RECOVERABLE_CATEGORIES.has(error.category)) {
      return {
        kind: 'none',
        reason:
          error.category === 'allowance-exhausted'
            ? 'explicit allowance exhaustion (documented day/month evidence) is never retried'
            : error.category === 'rate-limit-unknown'
              ? 'unknown throttle without window evidence: no reset time is invented; reported as a retryable limitation'
              : `non-recoverable category (${error.category}) is never retried`,
      };
    }
    if (this.transientRetryUsed) {
      return { kind: 'none', reason: 'the single permitted transient retry was already used' };
    }
    if (this.attemptsRemaining() - 1 < minimumAttemptsToKeep) {
      return {
        kind: 'none',
        reason: 'no useful work would remain after the retry (synthesis reservation)',
      };
    }
    // The Retry-After hint (when present) is a MINIMUM delay: a local cap is
    // a limit on how long the app is willing to wait — never permission to
    // retry before the provider's stated minimum. A hint exceeding the local
    // allowance therefore refuses the retry for this provider this turn
    // (an eligible independent fallback or an honest retry-later result
    // remains possible). A MISSING hint may use the one documented
    // conservative default; it is not evidence of a daily limit.
    const hintedWait =
      typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0
        ? error.retryAfterMs
        : null;
    const requiredWaitMs = hintedWait ?? DEFAULT_RETRY_WAIT_MS;
    if (hintedWait !== null && requiredWaitMs > this.deps.maxRetryWaitMs) {
      return {
        kind: 'none',
        reason: `the provider's retry hint (${requiredWaitMs}ms) exceeds the local wait allowance (${this.deps.maxRetryWaitMs}ms); retrying earlier is not permitted`,
      };
    }
    if (requiredWaitMs + USEFUL_COMPLETION_HEADROOM_MS > this.remainingMs()) {
      return {
        kind: 'none',
        reason: `the required wait plus the useful-completion headroom (${requiredWaitMs}ms + ${USEFUL_COMPLETION_HEADROOM_MS}ms) does not fit the remaining deadline`,
      };
    }
    this.transientRetryUsed = true;
    return { kind: 'retry', waitMs: requiredWaitMs };
  }

  /**
   * Abortable bounded wait for a permitted retry. Cancellation/deadline is
   * re-checked by the caller afterwards.
   */
  async waitForRetry(waitMs: number, signal: AbortSignal): Promise<void> {
    await this.deps.sleep(waitMs, signal);
  }
}
