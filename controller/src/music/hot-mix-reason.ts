// Why a DJ Hot Mix seam stopped short of the phrase mix, as one stored code
// (schemas/transitions.ts HOT_MIX_REASONS) for the History row. The planners
// (phrase-mix-policy.ts, bar-structure.ts, hot-mix-side.ts, hot-mix-seam.ts,
// queue.ts planHotMixSeam) explain themselves in a sentence for the booth log;
// this is the one place that sentence becomes a code, so the History and the
// booth log can never tell two stories. Pinned by
// scripts/hot-mix-reason.test.ts, which runs every sentence the planners write
// through it: a new sentence that lands on 'other' fails there.
//
// A side the sentence names first (`outgoing track: …`) with a held bar line
// is 'bars-unsure-*': re-running the analysis would not change it. One whose
// bars are trusted but not counted yet is 'no-structure-*'.

import type { HotMixReason } from '../schemas/transitions.js';

const RULES: Array<[RegExp, HotMixReason]> = [
  [/landing/i, 'landing-unknown'],
  [/past twice the|an octave from|past the mixer's range/, 'tempo-gap'],
  [/outside the library/, 'not-in-library'],
  [/no known length/, 'no-length'],
  [/too short for|no safe fallback fits/, 'too-short'],
  [/no beat grid (?:measured|fitted)|beat grid unreadable/, 'no-grid'],
  [/the mixer has/, 'mixer'],
  [/no downbeat near/, 'no-downbeat'],
  [/fewer than \d+ bars before/, 'short-intro'],
  [/would skip the incoming|into the incoming track \(over|first hard kick is outside/, 'intro-shape'],
  [/would skip the outgoing|unplayed \(over|ends before an/, 'outro-shape'],
  [/no full section/, 'no-full-section'],
  [/not on a trusted grid|grid changes inside the overlap|no trusted beat grid|fits loosely|tempo not trusted|no downbeat window/, 'grid-unsteady'],
];

export function hotMixReasonOf(why: string): HotMixReason {
  const bars = /^(incoming|outgoing) track: bar (line not trusted|structure)/.exec(why);
  if (bars) {
    const side = bars[1] === 'incoming' ? 'in' : 'out';
    return bars[2] === 'structure' ? `no-structure-${side}` : `bars-unsure-${side}`;
  }
  return RULES.find(([re]) => re.test(why))?.[1] ?? 'other';
}
