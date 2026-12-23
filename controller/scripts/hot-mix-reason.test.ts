// Every sentence the Hot Mix planners write lands on a reason code, never
// 'other' (music/hot-mix-reason.ts). The sentences are the planners' own
// (phrase-mix-policy.ts, bar-structure.ts, hot-mix-side.ts, hot-mix-seam.ts,
// queue.ts planHotMixSeam), as the booth log shows them, numbers filled in. A planner
// that gains a sentence adds it here and to the rules.
//
// Run: `npm test -- hot-mix-reason`.
import assert from 'node:assert/strict';
import test from 'node:test';

import { hotMixReasonOf } from '../src/music/hot-mix-reason.js';
import { HOT_MIX_REASONS } from '../src/schemas/transitions.js';

const CASES: Array<[string, string]> = [
  ['no full section on the incoming track', 'no-full-section'],
  ['no full section on the outgoing track', 'no-full-section'],
  ["the incoming track's first hard kick is outside its bars", 'intro-shape'],
  ['the incoming track has fewer than 8 bars before its first hard kick', 'short-intro'],
  ["the incoming track's silence trim leaves fewer than 8 bars before its first hard kick", 'short-intro'],
  ["the entry at bar 41 would skip the incoming track's full bars from bar 33", 'intro-shape'],
  ['the entry at bar 73 is 140s into the incoming track (over 56 bars)', 'intro-shape'],
  ["the exit cut at bar 120 would skip the outgoing track's full bars to bar 128", 'outro-shape'],
  ['the exit cut at bar 49 leaves 204s of the outgoing track unplayed (over 56 bars)', 'outro-shape'],
  ['the outgoing track ends before an 8-bar transition fits', 'outro-shape'],
  ['no trusted beat grid on the outgoing track', 'grid-unsteady'],
  ['no trusted beat grid on the incoming track', 'grid-unsteady'],
  ["no trusted beat grid before the outgoing track's end", 'grid-unsteady'],
  ["the phrase window's outgoing downbeat is not on a trusted grid, or its overlap does not fit there", 'grid-unsteady'],
  ["the phrase window's incoming downbeat is not on a trusted grid", 'grid-unsteady'],
  ["the incoming track's grid changes inside the overlap", 'grid-unsteady'],
  ['tempo gap 6.4 % is past twice the 3 % sync limit', 'tempo-gap'],
  ['tempo gap -7.1 % is past twice the 3 % sync limit', 'tempo-gap'],
  ["the phrase window's incoming tempo is an octave from the outgoing one: its bars are not the outgoing one's", 'tempo-gap'],
  ["stretch past the mixer's range", 'tempo-gap'],
  ['the incoming track is too short for the mix', 'too-short'],
  ["no downbeat near the incoming track's start", 'no-downbeat'],
  ['the mixer has not built the bass pots', 'mixer'],
  ['the mixer has not built the tempo stretch: it builds them at its next restart while a show has Hot Mix on', 'mixer'],
  ['outgoing track: a track outside the library', 'not-in-library'],
  ['incoming track: no beat grid measured', 'no-grid'],
  ['incoming track: no beat grid measured (whole-track beat grids are off)', 'no-grid'],
  ['outgoing track: no beat grid fitted (no-steady-grid)', 'no-grid'],
  ['outgoing track: beat grid unreadable (closed)', 'no-grid'],
  ['incoming track: beat grid tempo not trusted (coverage 0.55)', 'grid-unsteady'],
  ["the outgoing track's beat grid fits loosely (beats 14 ms off it)", 'grid-unsteady'],
  ["no downbeat window for the overlap in the outgoing track's grid", 'grid-unsteady'],
  ['no safe fallback fits before the planned cut', 'too-short'],
  ['the outgoing track has no known length', 'no-length'],
  ['outgoing track: bar line not trusted (bars: downbeat agreement 0.55)', 'bars-unsure-out'],
  ['incoming track: bar line not trusted', 'bars-unsure-in'],
  ['incoming track: bar structure not measured', 'no-structure-in'],
  ['outgoing track: bar structure measured on another bar line', 'no-structure-out'],
  ['outgoing track: bar structure failed (decode)', 'no-structure-out'],
];

test('every planner sentence has its code', () => {
  for (const [why, code] of CASES) assert.equal(hotMixReasonOf(why), code, why);
  for (const [, code] of CASES) assert.ok((HOT_MIX_REASONS as readonly string[]).includes(code), code);
});

test('a sentence no rule knows is "other", never a wrong code', () => {
  assert.equal(hotMixReasonOf('something new the planner says'), 'other');
});
