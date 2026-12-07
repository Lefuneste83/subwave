// Every sentence the Hot Mix planners write lands on a reason code, never
// 'other' (music/hot-mix-reason.ts). The sentences are the planners' own
// (phrase-mix-policy.ts, hot-mix-seam.ts, safe-out-policy.ts, queue.ts
// planHotMixSeam), as the booth log shows them, numbers filled in. A planner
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
  ['the mixer has no bass move: rebuild the broadcast image', 'mixer'],
  ['the mixer has not built the tempo stretch: restart the mixer', 'mixer'],
  ['a track outside the library', 'not-in-library'],
  ['no beat grid measured', 'no-grid'],
  ['the outgoing track has no known length', 'no-length'],
];

test('every planner sentence has its code', () => {
  for (const [why, code] of CASES) assert.equal(hotMixReasonOf(why), code, why);
  for (const [, code] of CASES) assert.ok((HOT_MIX_REASONS as readonly string[]).includes(code), code);
});

test('a missing structure says whether the bars were trusted, per side', () => {
  const trusted = () => true;
  const unsure = () => false;
  assert.equal(hotMixReasonOf('no structure measured on the incoming track', trusted), 'no-structure-in');
  assert.equal(hotMixReasonOf('no structure measured on the outgoing track', unsure), 'bars-unsure-out');
  assert.equal(hotMixReasonOf("the incoming track's structure was measured on an older beat grid", unsure), 'bars-unsure-in');
  // Only the side the sentence names is asked.
  const asked: string[] = [];
  hotMixReasonOf('no structure measured on the outgoing track', (side) => { asked.push(side); return true; });
  assert.deepEqual(asked, ['out']);
});

test('a sentence no rule knows is "other", never a wrong code', () => {
  assert.equal(hotMixReasonOf('something new the planner says'), 'other');
});
