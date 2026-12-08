// A DJ Hot Mix show's phrase-ready preference (show.hotMix.preferPhraseReady):
// which candidates a phrase mix (music/phrase-mix-policy.ts) can place, and the
// order that puts them first. Pure; music/phrase-ready.ts reads the facts.
//
// Why. A phrase seam needs a measured structure on BOTH tracks and an intro
// that holds a phrase before its first hard kick, and the picks were blind to
// both: on production (1-7 Dec) 490 of 832 Hot Mix seams fell back to a plain
// beat mix, 286 because one side had no usable structure and 95 + 58 + 10 on
// the incoming intro alone (too short, skipping its full bars, too deep). One
// unmeasured track costs the seam into it and the seam out of it.
//
// The tiers, judged on the incoming side of the planner's own checks:
//   0  phrase-ready: a structure measured on the track's current beat grid
//      (phraseStructureOf, what queue.phraseWindowOf accepts), and an intro the
//      planner would enter on at the show's phraseBars after the silence trim
//      (incomingEntry, the planner's own function, so the two can never
//      disagree; it may shorten the overlap a phrase at a time, as on air);
//   1  a usable structure whose intro the planner would refuse;
//   2  no usable structure: none measured, measured on an older grid, or no
//      beat grid at all.
// The outgoing side is the predecessor's and is not the pick's to choose.
//
// A PREFERENCE, never a filter: every candidate stays, the order within a
// tier is the order it came in (the tempo window's, nearest the target first,
// or the soft re-rank's), and the answer is always a fresh array. Only a show
// with Hot Mix, its phrase mix and this switch on asks it; every other show's
// candidates, order and prompt bytes are what they were.

import { incomingEntry, phraseStructureOf, type StoredStructure } from './phrase-mix-policy.js';
import { repairHotMix } from '../schemas/show.js';

export type PhraseReadyTier = 0 | 1 | 2;

export const PHRASE_READY_TIER_LABELS: Record<PhraseReadyTier, string> = {
  0: 'phrase-ready',
  1: 'structure, intro does not fit',
  2: 'no usable structure',
};

type HotMixShow = { hotMix?: unknown } | null | undefined;

// The show's phraseBars when the preference is on (Hot Mix, its phrase mix and
// the switch, through the load path's own repair), else null.
export function phraseReadyBarsOf(show: HotMixShow): number | null {
  const hm = repairHotMix(show?.hotMix);
  return hm.enabled && hm.phraseMix && hm.preferPhraseReady === true ? hm.phraseBars : null;
}

// What one candidate's tier is judged on.
export interface PhraseReadyFacts {
  gridStatus: string | null;      // track_grid.status
  gridMeasuredAt: string | null;  // track_grid.measured_at: the grid the seam plans on
  structure: StoredStructure | null;
  cueInSec: number;               // the silence trim's cue-in, 0 without one
}

export function phraseReadyVerdict(f: PhraseReadyFacts, bars: number): { tier: PhraseReadyTier; why: string } {
  // The queue plans no beat mix, and so no phrase, without an 'ok' grid.
  if (f.gridStatus !== 'ok' || !f.gridMeasuredAt) return { tier: 2, why: 'no beat grid' };
  const s = phraseStructureOf(f.structure, f.gridMeasuredAt);
  if (!s.ok) return { tier: 2, why: s.why };
  const entry = incomingEntry(s.points, s.runs, bars, f.cueInSec);
  return entry.ok ? { tier: 0, why: 'intro fits' } : { tier: 1, why: entry.reason };
}

// Tier 0 first, then 1, then 2, each in the order it came. Never drops a
// candidate; always a fresh array.
export function preferPhraseReady<T>(items: readonly T[], tierOf: (t: T) => PhraseReadyTier): T[] {
  const tiers: [T[], T[], T[]] = [[], [], []];
  for (const t of items) {
    const tier = tierOf(t);
    tiers[tier === 0 || tier === 1 ? tier : 2].push(t);
  }
  return [...tiers[0], ...tiers[1], ...tiers[2]];
}

// The candidate flag the model reads: present only on tier 0.
export const PHRASE_READY_FLAG = 'phrase_ready';

// The one clause of pick guidance: a tie-breaker after flow.
export const PHRASE_READY_CLAUSE =
  '\n\nDJ Hot Mix: a candidate with "phrase_ready" lets the station phrase-mix into it; after flow, prefer it as a tie-breaker.';

export function phraseReadyClause(show: HotMixShow): string {
  return phraseReadyBarsOf(show) == null ? '' : PHRASE_READY_CLAUSE;
}
