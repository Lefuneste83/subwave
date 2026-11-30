// Failover timing policy: how long a primary marked down stays down, and how
// long an agent attempt waits for a primary's first answer before the backup
// takes the call. The mechanics live in failover.ts and strategy/agent.ts;
// the numbers and the reasoning behind them live here, once.

export type StickyKind = 'unreachable' | 'exhausted' | 'hung';

// The shortest window per class. An unreachable host has a probe to clear its
// window early, so it can hold the long one. An exhausted (5xx) or hung
// verdict has only the expiry, and both are common on a self-hosted primary
// that will serve again within a minute or two: a llama.cpp server answering
// 503 "Loading model" while it starts, or a cold model running into a timeout.
export const STICKY_WINDOW_MS: Record<StickyKind, number> = {
  unreachable: 5 * 60_000,
  exhausted: 90_000,
  hung: 90_000,
};

// The window also scales with what detecting the failure cost this call. The
// short windows assume re-detection is cheap because "the server answers at
// once"; a gateway whose 500 took ~43 s, or a primary that never answered
// within the agent's first-answer budget, makes every call after expiry re-pay
// that wait. Picks come every 5–7 min, so a 90 s window protected none of them
// (seen live: each pick spent ~125 s on a dead gateway first). Holding the
// window for DETECTION_FACTOR times the detection cost keeps re-detection to
// at most a tenth of the time, and the cap bounds how long a recovered primary
// can sit idle behind a backup that is serving.
export const STICKY_DETECTION_FACTOR = 10;
export const STICKY_MAX_WINDOW_MS = 10 * 60_000;

export function stickyWindowFor(kind: StickyKind, detectionMs: number): number {
  const base = STICKY_WINDOW_MS[kind];
  const scaled = Number.isFinite(detectionMs) && detectionMs > 0 ? detectionMs * STICKY_DETECTION_FACTOR : 0;
  return Math.min(Math.max(STICKY_MAX_WINDOW_MS, base), Math.max(base, scaled));
}

// Share of the agent budget (settings.llm.agentTimeoutMs) a primary gets to
// return its FIRST generation when a backup is waiting. A primary that has
// said nothing by then is hung or dead (seen live: agent runs sat out the full
// 45 s on a dead primary and never reached the backup), and the backup then
// still gets a fresh full budget: worst case 0.5 + 1 = 1.5 budgets (67.5 s at
// the 45 s default), inside the 75 s between the deadline pick
// (DRAIN_DEADLINE_SEC, 120 s before the track ends) and the hard drain
// (HARD_DEADLINE_SEC, 45 s). Equal to the native leg's share
// (strategy/agent.ts NATIVE_DEADLINE_SHARE), so a hung native call is cut once.
// A primary that answered keeps its whole budget; if it still runs out, the
// call goes to the backup with a fresh budget too (2 budgets, 90 s), which can
// cost the deadline pick its pair seam but still lands before the track ends.
export const FIRST_ANSWER_SHARE = 0.5;
