// Same-leg retry decisions that depend on WHERE an attempt runs. Only an
// unpinned primary with a usable backup may give up on its own leg early, and
// the SDK's retries and withTransientRetry decide in the same per-attempt
// scope, so the two never disagree.
//
//   refusal       — a refused, unresolvable or connect-timed-out host: not
//                   coming back within a retry backoff, so the backup decides
//                   at once (pure.ts isConnectionRefused).
//   slow failure  — a request that took SLOW_FAILURE_MS or more to fail. A
//                   retry would re-pay that wait for an answer the leg has
//                   already refused once: a gateway 500 that took ~43 s per
//                   attempt cost a pick ~125 s over three SDK attempts before
//                   the backup answered in ~4 s. A fast blip keeps its retries.
//   first answer  — the agent strategy cuts an attempt whose leg has not
//                   answered once (strategy/agent.ts, FIRST_ANSWER_SHARE in
//                   failover-policy.ts); `firstAnswerWatch` hands it the leg's
//                   answer state only where the backup can take over.
//   timed out     — on either leg of an unpinned call with a backup, an
//                   attempt that timed out before its leg answered once is not
//                   sent again on that leg (`timedOutResendBarred`), so a call
//                   that times out sends at most twice: primary, then backup.
//                   A single-leg station and pinned calls keep the agent's
//                   done-tool rescue of a hung native call.
import { AsyncLocalStorage } from 'node:async_hooks';
import { isConnectionRefused, isFailoverError, unwrapSdkError } from './pure.js';

// One threshold for "too slow to repeat on this leg": the same 15 s that caps
// an honoured Retry-After (retry.ts MAX_RETRY_AFTER_MS). Past it a same-leg
// retry costs more than the blip it exists to smooth.
export const SLOW_FAILURE_MS = 15_000;

interface AttemptScope {
  canFailover: () => boolean;
  answered: () => boolean;
  inFailoverPair: () => boolean;
}

const attemptScope = new AsyncLocalStorage<AttemptScope>();

// Enter a scope even when failover is disabled, so nested pinned/backup calls
// cannot inherit an enclosing primary's eligibility. Resolve the backup lazily.
// `answered` reports whether this attempt's leg has returned any generation;
// `inFailoverPair` whether the call is unpinned with a usable backup (either
// leg), defaulting to `canFailover` for a primary-only view.
export function withRefusalFailover<T>(
  canFailover: () => boolean,
  fn: () => Promise<T>,
  answered: () => boolean = () => false,
  inFailoverPair: () => boolean = canFailover,
): Promise<T> {
  return attemptScope.run({ canFailover, answered, inFailoverPair }, fn);
}

function mayFailover(): boolean {
  return attemptScope.getStore()?.canFailover() === true;
}

export function shouldFailoverRefusal(err: Parameters<typeof isConnectionRefused>[0]): boolean {
  return isConnectionRefused(err) && mayFailover();
}

// How long each failed provider request took, keyed by the error the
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

export function shouldFailoverSlowFailure(err: Parameters<typeof isFailoverError>[0]): boolean {
  const ms = failedRequestMs(err);
  return ms != null && ms >= SLOW_FAILURE_MS && isFailoverError(err) && mayFailover();
}

// The leg's answer state, or null where an unanswered leg must keep its whole
// budget: pinned calls, the backup leg, a primary with no usable backup.
export function firstAnswerWatch(): (() => boolean) | null {
  const scope = attemptScope.getStore();
  return scope && scope.canFailover() ? scope.answered : null;
}

// Whether this attempt timed out without its leg answering once, on a call
// that has a backup leg: then it ends here instead of being sent again.
export function timedOutResendBarred(): boolean {
  const scope = attemptScope.getStore();
  return !!scope && scope.inFailoverPair() && !scope.answered();
}
