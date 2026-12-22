// DJ Hot Mix: whether a seam may be beat-mixed on each side's bar line. The
// one place the seam planner (queue.planHotMixSeam, phrase mix and beat mix
// alike) and the Library → Transitions count (transition-readiness-policy.ts)
// ask it. Two switches, each its own rule:
//   `audio.hotMixTrustedBarsOnly` (on by default on this fork): a side whose
//     bars the grid policy does not trust is refused;
//   `audio.hotMixFourBeatBarsOnly` (off by default): a side whose grid reads
//     other than four beats a bar is refused.
//
// Why the held bar line. The planner reads the stored grid (library-db/grid.ts
// getGrid) and plans on its segments and their downbeats. writeGrid stores the
// segments of a grid whose bar line the grid policy HOLDS too (grid-policy.ts
// gridDecision `bars` false: downbeat agreement under the gate, a half-bar
// line no clear drop placed, kicks that say the bars run two beats off), and
// the planner used to beat-mix on those downbeats anyway, using the decision
// only for the History label. A held line is wrong often enough (beat 1
// against beat 3) that the beat mix lands the incoming phrase half a bar off,
// which is worse to the ear than the safe transition (safe-out-policy.ts),
// which needs no bar match. An offline replay of a week of Hot Mix seams found
// 12 pairs with a held side, 11 of them beat-mixed.
//
// Why four beats a bar, separately. The planner counts the overlap in bars of
// four (phrase bars x 4), and on these tracks a 2-beat bar is the
// beat-1/beat-3 ambiguity itself (half-bar share 0.86-1.00): the downbeat it
// would start the incoming phrase on is beat 3 as often as beat 1. It refuses
// more seams than the held rule (25 of the same week's pairs against 12), so
// it waits behind its own switch until the held-bars rule has been heard.
//
// Both off, nothing is asked: every seam plans on the stored segments as
// before. Each side is judged on its own; the outgoing side is named first.

import { gridDecision, type GridPolicyOptions, type GridShape } from './grid-policy.js';

export interface BarsRules {
  /** `audio.hotMixTrustedBarsOnly`: refuse a side whose bars gridDecision holds. */
  trustedBarsOnly: boolean;
  /** `audio.hotMixFourBeatBarsOnly`: refuse a side read as other than 4 beats a bar. */
  fourBeatBarsOnly: boolean;
}

export const NO_BARS_RULES: BarsRules = Object.freeze({ trustedBarsOnly: false, fourBeatBarsOnly: false });

// The station's two switches, from `settings.audio`: only a true turns a rule
// on here (load() has already resolved an absent one to its default).
export function barsRulesOf(audio: { hotMixTrustedBarsOnly?: unknown; hotMixFourBeatBarsOnly?: unknown } | null | undefined): BarsRules {
  return {
    trustedBarsOnly: audio?.hotMixTrustedBarsOnly === true,
    fourBeatBarsOnly: audio?.hotMixFourBeatBarsOnly === true,
  };
}

export type SideBars =
  | { trusted: true }
  | { trusted: false; kind: 'held' | 'not-four'; detail: string };

// One side's bar line for a Hot Mix seam under the station's rules: the grid
// policy's own `bars` decision (trusted-bars rule), then four beats a bar
// (four-beat rule). A rule that is off is not asked.
export function sideBarsOf(
  g: GridShape | null | undefined, headBpm: number | null | undefined, rules: BarsRules, opts: GridPolicyOptions = {},
): SideBars {
  if (rules.trustedBarsOnly) {
    const d = gridDecision(g, headBpm, opts);
    if (!d.bars) {
      const bars = d.held.filter((h) => h.startsWith('bars: ')).map((h) => h.slice('bars: '.length));
      const detail = (bars.length ? bars : d.held).join('; ') || 'bars held';
      return { trusted: false, kind: 'held', detail };
    }
  }
  if (rules.fourBeatBarsOnly && g?.beatsPerBar !== 4) {
    return { trusted: false, kind: 'not-four', detail: `the grid reads ${g?.beatsPerBar ?? 'n/a'} beats a bar` };
  }
  return { trusted: true };
}

// The booth sentence for a side the seam cannot beat-mix on, or null when both
// sides pass their rules. hot-mix-reason.ts turns it into `bars-unsure-out` /
// `bars-unsure-in`.
export function seamBarsRefusal(out: SideBars, inc: SideBars): string | null {
  for (const [side, s] of [['outgoing', out], ['incoming', inc]] as const) {
    if (!s.trusted) return `the ${side} track's bar line is not trusted (${s.detail})`;
  }
  return null;
}
