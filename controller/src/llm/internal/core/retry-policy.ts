// Same-leg retry decisions that depend on WHERE an attempt runs. Only an
// unpinned primary with a usable backup may give up on its own leg early, and
// the SDK's retries and withTransientRetry decide in the same per-attempt
// scope, so the two never disagree.
//
//   refusal       — a refused, unresolvable or connect-timed-out host: not
//                   coming back within a retry backoff, so the backup decides
//                   at once (pure.ts isConnectionRefused).
//   slow failure  — (fork) a request that took SLOW_FAILURE_MS or more to
//                   fail. A retry would re-pay that wait for an answer the leg
//                   has already refused once: a gateway 500 that took ~43 s per
//                   attempt cost a pick ~125 s over three SDK attempts before
//                   the backup answered in ~4 s. A fast blip keeps its retries.
//   first answer  — the agent strategy cuts an attempt whose leg has not
//                   answered once (strategy/agent.ts, FIRST_ANSWER_SHARE in
//                   failover-policy.ts); `firstAnswerWatch` hands it the leg's
//                   answer state only where the backup can take over.
//   timed out     — on a call that is sent to two legs (an unpinned primary
//                   with a usable backup, or the backup it failed over to), an
//                   attempt that timed out before its leg answered once is not
//                   sent again on that leg (`timedOutResendBarred`), so a call
//                   that times out sends at most twice: primary, then backup.
//                   A single-leg station, pinned calls and a backup that takes
//                   the call alone (the primary marked down or held) keep the
//                   agent's done-tool rescue of a hung native call.
//   caller's cap  — a caller's ceiling (djAgent `timeLeftMs`) caps a leg's
//                   budget only on such a two-leg call (`inFailoverPair`); a
//                   call no backup can take keeps its whole budget.
import { AsyncLocalStorage } from 'node:async_hooks';
import { isConnectionRefused, isFailoverError, unwrapSdkError } from './pure.js';

// Fork: one threshold for "too slow to repeat on this leg": the same 15 s that
// caps an honoured Retry-After (retry.ts MAX_RETRY_AFTER_MS). Past it a
// same-leg retry costs more than the blip it exists to smooth.
export const SLOW_FAILURE_MS = 15_000;

export interface AttemptScope {
  // An unpinned primary with a configured backup: a refused host skips its
  // same-leg retries so the backup decides at once.
  refusalSkipsRetries: () => boolean;
  // Whether this attempt's leg has returned any generation yet.
  answered: () => boolean;
  // Whether this attempt is one of a two-leg call: an unpinned primary whose
  // backup can take it (configured, not held), or the backup sent the call
  // after that primary failed in this same call.
  inFailoverPair: () => boolean;
}

const attemptScope = new AsyncLocalStorage<AttemptScope>();

// Enter a scope even when failover is disabled, so nested pinned/backup calls
// cannot inherit an enclosing primary's eligibility. Resolve the backup lazily.
export function withAttemptScope<T>(scope: Partial<AttemptScope> & Pick<AttemptScope, 'refusalSkipsRetries'>, fn: () => Promise<T>): Promise<T> {
  return attemptScope.run({
    refusalSkipsRetries: scope.refusalSkipsRetries,
    answered: scope.answered ?? (() => false),
    inFailoverPair: scope.inFailoverPair ?? scope.refusalSkipsRetries,
  }, fn);
}

export function shouldFailoverRefusal(err: Parameters<typeof isConnectionRefused>[0]): boolean {
  return isConnectionRefused(err) && attemptScope.getStore()?.refusalSkipsRetries() === true;
}

// Fork: how long each failed provider request took, keyed by the error the
// generation guard saw (generation.ts). A WeakMap rather than a field on the
// error: provider errors are shared SDK objects and the value is only ours.
const requestElapsed = new WeakMap<object, number>();

export function noteRequestElapsed(err: unknown, ms: number): void {
  if (err && typeof err === 'object' && Number.isFinite(ms)) requestElapsed.set(err, ms);
}

export function failedRequestMs(err: unknown): number | null {
  const inner: unknown = unwrapSdkError(err as Parameters<typeof unwrapSdkError>[0]);
  if (!inner || typeof inner !== 'object') return null;
  return requestElapsed.get(inner) ?? null;
}

// A failover-class failure that took SLOW_FAILURE_MS to arrive, in the scope a
// refusal skips its retries in (an unpinned primary with a usable backup).
export function shouldFailoverSlowFailure(err: Parameters<typeof isFailoverError>[0]): boolean {
  const ms = failedRequestMs(err);
  return ms != null && ms >= SLOW_FAILURE_MS && isFailoverError(err) && attemptScope.getStore()?.refusalSkipsRetries() === true;
}

// The leg's answer state, or null where an unanswered leg must keep its whole
// budget: pinned calls, the backup leg, a primary whose backup is missing or
// held (cutting it early would only fail the call sooner).
export function firstAnswerWatch(): (() => boolean) | null {
  const scope = attemptScope.getStore();
  return scope && scope.refusalSkipsRetries() && scope.inFailoverPair() ? scope.answered : null;
}

// Whether this attempt timed out without its leg answering once, on a
// two-leg call: then it ends here instead of being sent again.
export function timedOutResendBarred(): boolean {
  const scope = attemptScope.getStore();
  return !!scope && scope.inFailoverPair() && !scope.answered();
}

// Whether this attempt is one of a two-leg call (see AttemptScope), read by
// the agent strategy to decide whether a caller's cap applies to its budget.
export function attemptInFailoverPair(): boolean {
  return attemptScope.getStore()?.inFailoverPair() === true;
}
