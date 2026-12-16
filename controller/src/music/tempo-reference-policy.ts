// Another version of the same song as the tie-break between a beat grid's
// tempo and the head's when the two are a factor of two apart (fork, B42
// follow-up). Pure: the reference itself is gathered and stored by
// library-db/tempo-reference.ts, and grid-policy.ts gridDecision reads it.
//
// Why. A grid that covers enough of a track replaces the head's tempo (librosa
// over the first 40 s) even when the two disagree on the metrical level (x2,
// x0.5): the head is itself an octave off on about one track in nine, and the
// grid is usually right. Usually: a live instrumental of a ~95 BPM song came
// out at 187.6 from its grid against 92.3 from its head, and nothing in either
// figure says which is the song. Another version of the same song does: its
// studio take sat at 105.28. Measured on the station (16 Dec), 12 % of the
// octave cases have such a version, and there it sides with the grid 9 times
// in 10 (Pixies "Tame" 143.6 against a reference of 147, Bowie "Hang On To
// Yourself" 179.9 against 180.6), so the rule only ever holds the grid back
// towards the head, and only when the head is the slower reading (see
// referenceSidesWithHead): with no reference, or a reference that sides with
// the grid, the decision is the one before the rule.
//
// What a reference is. A track with the same song key (the lead artist's
// matching key, recency.artistRootKey, so "Neil Young & His Electric Band" is
// "neil young"; the title with its bracketed suffixes and a trailing version
// note dropped), whose own grid is written over its head and agrees with that
// head within the refinement band: two independent readings of that version
// on the same metrical level. Several references give their median.

import { artistRootKey, nameKey } from './recency.js';
import { stripTitleNoise } from './musicbrainz.js';

// A grid and a head this far apart, either way, are a factor of two apart.
export const OCTAVE_BAND = { lo: 1.85, hi: 2.15 } as const;
// A reference version's own grid and head agree within this (grid-policy.ts
// refineBand: the same metrical level).
export const REFERENCE_AGREEMENT = 0.1;
// The head must sit within this of the reference for it to side with the
// head: a live take runs faster or slower than the record (the case this rule
// was built for: 92.3 against a studio 105.28, 14 %), a remix at another tempo
// is no reference at all.
export const REFERENCE_NEAR = 0.2;

// A trailing " - Live", " - 2011 Remaster", " - Radio Edit": a version note,
// not the song. Only these words, so a title whose own name has a dash keeps it.
const VERSION_NOTE = /\s+[-–—]\s+[^-–—]*\b(live|remaster(ed)?|version|mix|edit|mono|stereo|demo|acoustic|single|take|session)\b[^-–—]*$/i;
// Titles many different pieces share ("Untitled", "Track 03", "Intro"): no
// song key, so an artist's untitled pieces never vouch for one another.
const GENERIC_TITLE = /^(untitled( \d+)?|track \d+|\d+|intro|outro|interlude|reprise|hidden track)$/;

// The song a track is a version of, or null when its artist or title is empty
// or the title is a generic one (a guess there could match a different song).
export function songKey(artist: string | null | undefined, title: string | null | undefined): string | null {
  const a = artistRootKey(artist ?? '');
  const t = nameKey(stripTitleNoise(title ?? '').replace(VERSION_NOTE, ''));
  const bare = t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return a && t && !GENERIC_TITLE.test(bare) ? `${a}\u0000${t}` : null;
}

const usable = (v: number | null | undefined): v is number => v != null && Number.isFinite(v) && v > 0;

// The tempo one other version vouches for: its grid written over its head and
// agreeing with that head on the metrical level. Null otherwise.
export function referenceOf(v: { applied: number | null | undefined; gridBpm: number | null | undefined; headBpm: number | null | undefined }): number | null {
  if (v.applied !== 1 || !usable(v.gridBpm) || !usable(v.headBpm)) return null;
  return Math.abs(v.gridBpm / v.headBpm - 1) <= REFERENCE_AGREEMENT + 1e-9 ? v.gridBpm : null;
}

// The median of the references (the lower middle of an even count), or null.
export function referenceTempo(refs: readonly (number | null)[]): number | null {
  const ok = refs.filter(usable).sort((a, b) => a - b);
  return ok.length ? ok[Math.floor((ok.length - 1) / 2)] : null;
}

export function octaveApart(gridBpm: number, headBpm: number): boolean {
  const q = gridBpm / headBpm;
  return (q >= OCTAVE_BAND.lo && q <= OCTAVE_BAND.hi) || (q >= 1 / OCTAVE_BAND.hi && q <= 1 / OCTAVE_BAND.lo);
}

// Whether the reference holds the grid's tempo back: the grid about twice the
// head (never half: a reference only ever slows a tempo down), the head the
// nearer of the two to the reference (on a log scale), and within
// REFERENCE_NEAR of it. A reference near neither reading is another tempo
// altogether (a remix, a version played at another speed) and says nothing
// about the octave. Why only down: on the station's dry run (16 Dec) every
// reference that would have doubled a tempo (Karmacoma 70.5 -> 143.6, Seekers
// Who Are Lovers 80 -> 161.5) was itself on the wrong octave, its grid and head
// agreeing on the double; the ones halving one (Close To Me 185 -> 92, Sing
// Your Life 177 -> 89) were right, as the operator checked by ear.
export function referenceSidesWithHead(gridBpm: number | null | undefined, headBpm: number | null | undefined, ref: number | null | undefined): boolean {
  if (!usable(gridBpm) || !usable(headBpm) || !usable(ref) || headBpm >= gridBpm || !octaveApart(gridBpm, headBpm)) return false;
  const head = Math.abs(Math.log(headBpm / ref));
  return head < Math.abs(Math.log(gridBpm / ref)) && head <= Math.log(1 + REFERENCE_NEAR);
}
