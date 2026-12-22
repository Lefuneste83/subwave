// Why a DJ Hot Mix seam stopped short of the phrase mix, as one stored code
// (schemas/transitions.ts HOT_MIX_REASONS) for the History row. The planners
// (phrase-mix-policy.ts, hot-mix-seam.ts, safe-out-policy.ts, queue.ts
// planHotMixSeam) explain themselves in a sentence for the booth log; this is
// the one place that sentence becomes a code, so the History and the booth log
// can never tell two stories. Pinned by scripts/hot-mix-reason.test.ts, which
// runs every sentence the planners write through it: a new sentence that lands
// on 'other' fails there.
//
// A missing structure is told apart by the side's grid: when its bar line is
// not trusted (grid-policy.ts gridDecision bars), structure is never measured
// there, and re-running the analysis would not change it: 'bars-unsure-*'.
// Otherwise the structure is simply not measured yet: 'no-structure-*'.

import type { HotMixReason } from '../schemas/transitions.js';

const RULES: Array<[RegExp, HotMixReason]> = [
  [/landing/i, 'landing-unknown'],
  [/past twice the|an octave from|past the mixer's range/, 'tempo-gap'],
  [/outside the library/, 'not-in-library'],
  [/no known length/, 'no-length'],
  [/too short for/, 'too-short'],
  [/no beat grid measured/, 'no-grid'],
  [/no bass move|tempo stretch|the mixer has/, 'mixer'],
  [/no downbeat near/, 'no-downbeat'],
  [/fewer than \d+ bars before/, 'short-intro'],
  [/would skip the incoming|into the incoming track \(over|first hard kick is outside/, 'intro-shape'],
  [/would skip the outgoing|unplayed \(over|ends before an/, 'outro-shape'],
  [/no full section/, 'no-full-section'],
  [/not on a trusted grid|grid changes inside the overlap|no trusted beat grid/, 'grid-unsteady'],
];

// `barsTrusted(side)`: whether that side's grid has trusted bars, asked only
// for a missing structure.
export function hotMixReasonOf(why: string, barsTrusted: (side: 'in' | 'out') => boolean = () => true): HotMixReason {
  const structure = /(?:no structure measured on|structure was measured on an older beat grid).*?\b(incoming|outgoing)\b|the (incoming|outgoing) track's structure was measured on an older/.exec(why);
  if (structure) {
    const side = (structure[1] ?? structure[2]) === 'incoming' ? 'in' : 'out';
    return barsTrusted(side) ? `no-structure-${side}` : `bars-unsure-${side}`;
  }
  // The seam refused a side's bar line outright (hot-mix-bars-policy.ts).
  const unsure = /^the (incoming|outgoing) track's bar line is not trusted/.exec(why);
  if (unsure) return unsure[1] === 'incoming' ? 'bars-unsure-in' : 'bars-unsure-out';
  return RULES.find(([re]) => re.test(why))?.[1] ?? 'other';
}
