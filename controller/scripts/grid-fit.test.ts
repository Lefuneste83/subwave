// The controller's grid fit (src/music/grid-fit.ts) gives the analyzer's own
// answer (analyze_worker.fit_grid + grid_answer, before the audio-only
// half-bar drop) for the same beat lists. Fork plan I45 step 1.
//
// Pinned here:
//   - a committed corpus the Python fit answered (scripts/grid_fit_corpus.py
//     --cases 45 --seed 1): breakdowns, tempo changes, a hair-off intro joined
//     to its body, offbeat and double-time detections, missed beats, drift,
//     3/4 and stray downbeat phases, on 50 fps frames. Same segments to the µs,
//     same beats per bar, the figures within their last digit;
//   - a real track's Beat This! beats (8Kays, Waves (John Digweed & Nick Muir
//     Remix)), the one the analyzer's old merge put at 124.83 BPM: 125.00 here;
//   - the upstream whole-track grid's shape (integer ms) goes in as it is;
//   - Python's rounding: half to even.
// A wider run: `python3 scripts/grid_fit_corpus.py --cases 5000 --seed 7 >
// /tmp/c.json && npx tsx scripts/grid-fit-parity.ts /tmp/c.json`.
// Run: npm test -- grid-fit

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fitWholeTrackGrid, roundHalfEven } from '../src/music/grid-fit.js';
import { compareCase, type ParityCase } from './grid-fit-parity.js';

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'grid-fit-parity.json'), 'utf8')) as { cases: ParityCase[] };

test('every corpus case gives the Python fit\'s answer', () => {
  assert.ok(fixture.cases.length >= 45, `${fixture.cases.length} cases`);
  const kinds = new Set(fixture.cases.map((c) => c.name.split('-k')[1]));
  assert.equal(kinds.size, 9, 'every scenario kind is in the corpus');
  const bad = fixture.cases.map((c) => [c.name, compareCase(c)] as const).filter(([, d]) => d.length);
  assert.deepEqual(bad, []);
});

// [frames between beats, how many times], from frame 9 (50 fps).
const WAVES_RLE = [[24, 31], [25, 1], [24, 37], [23, 1], [25, 1], [23, 1], [25, 1], [23, 1], [24, 5], [25, 1], [23, 1],
  [24, 5], [25, 1], [24, 1], [23, 1], [24, 3], [25, 1], [24, 8], [23, 1], [24, 1], [25, 1], [24, 1],
  [23, 1], [24, 1], [25, 1], [24, 1], [23, 1], [24, 1], [25, 1], [23, 1], [24, 2], [25, 1], [24, 1],
  [23, 1], [24, 5], [25, 1], [24, 79], [23, 1], [25, 1], [24, 1], [23, 1], [25, 1], [24, 659], [23, 1],
  [25, 1], [23, 1], [25, 1], [23, 1], [24, 2], [25, 1], [23, 1], [24, 2], [25, 1], [23, 1], [24, 4],
  [25, 1], [23, 1], [25, 1], [24, 8], [23, 1], [24, 3]];

test('a real track: one segment at 125.00 BPM, its beats a few ms off the line', () => {
  const frames = [9];
  for (const [step, count] of WAVES_RLE) for (let i = 0; i < count; i++) frames.push(frames[frames.length - 1] + step);
  const beatsMs = frames.map((f) => f * 20);
  const downbeatsMs = beatsMs.filter((_, i) => i % 4 === 0);
  const g = fitWholeTrackGrid({ beatsMs, downbeatsMs, durationMs: 441_420 });
  assert.ok(g);
  assert.equal(beatsMs.length, 900);
  assert.equal(g.segments.length, 1);
  assert.equal(g.bpm, 125);
  assert.ok(g.residualMs! < 5, `residual ${g.residualMs}`);
  assert.equal(g.beatsPerBar, 4);
  assert.equal(g.downbeatAgreement, 1);
  assert.equal(g.downbeatPhase, null, 'the drop-placed half-bar case is not decided here');
  assert.equal(g.decodedMs, 441_420);
  assert.ok(g.mainShare! > 0.97);
});

test('too few beats, or no pulse, is no grid', () => {
  assert.equal(fitWholeTrackGrid({ beatsMs: [0, 500, 1000], downbeatsMs: [0], durationMs: 2000 }), null);
  const scattered = Array.from({ length: 60 }, (_, i) => Math.round(1000 * Math.sqrt(i) * 7.3));
  assert.equal(fitWholeTrackGrid({ beatsMs: scattered, downbeatsMs: [], durationMs: 60_000 }), null);
});

test('rounding is Python\'s: half to even', () => {
  assert.deepEqual([0.5, 1.5, 2.5, -0.5, 2.4999, 2.5001].map(roundHalfEven), [0, 2, 2, 0, 2, 3]);
});
