// A loosely fitted beat grid times no Hot Mix seam (operator, 11 Dec: Howl Of
// Triumph → Waves drifted ~40 ms across the blend on a 125.00 BPM track whose
// grid said 124.83, its beats a median 115 ms off the fitted line).
//
// Pinned here: a grid whose median beat residual is past MAX_RESIDUAL_MS, on
// either side, refuses the seam with its own reason; the safe transition reads
// no bar line off it (the tempo tag stands in) and the readiness count puts the
// track with the safe transitions; a grid at the limit, or one measured before
// the residual was reported (null), decides exactly as before.
// Run: npm test -- hot-mix-loose-grid

import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_RESIDUAL_MS, looseFit, planHotMixSeam, trustedSegments, type SeamInput } from '../src/music/hot-mix-seam.js';
import { planSafeOut } from '../src/music/safe-out-policy.js';

const grid = (bpm: number, anchor = 0.5, beats = 600) => ({
  bpm,
  beatsPerBar: 4,
  segments: [{ anchorMs: anchor * 1000, periodUs: 60e6 / bpm, beats, downbeatMs: anchor * 1000 }],
});

const pair = (aResidual: number | null | undefined, bResidual: number | null | undefined): SeamInput => ({
  stepPct: 3,
  a: { ...grid(123), residualMs: aResidual, cueInSec: 0, endSec: 240, start: null },
  b: { ...grid(124.83, 0.2), residualMs: bResidual, cueInSec: 0, durationSec: 300 },
});

test('the limit sits at the fit tolerance, and only a reported residual past it is loose', () => {
  assert.equal(MAX_RESIDUAL_MS, 25);
  assert.equal(looseFit({ residualMs: 115.5 }), true);
  assert.equal(looseFit({ residualMs: 25 }), false, 'at the limit: trusted');
  assert.equal(looseFit({ residualMs: 6.6 }), false);
  assert.equal(looseFit({ residualMs: null }), false, 'not reported: as before');
  assert.equal(looseFit({}), false);
  assert.equal(looseFit({ residualMs: Number.NaN }), false);
});

test('a loose incoming grid refuses the seam, with its own reason', () => {
  const v = planHotMixSeam(pair(4, 115.5));
  assert.equal(v.ok, false);
  assert.match(!v.ok ? v.reason : '', /incoming track's beat grid fits loosely \(beats 115\.5 ms off it\)/);
});

test('a loose outgoing grid refuses the seam too', () => {
  const v = planHotMixSeam(pair(40, 4));
  assert.equal(v.ok, false);
  assert.match(!v.ok ? v.reason : '', /outgoing track's beat grid fits loosely/);
});

test('sound grids, and grids measured before the residual, plan as before', () => {
  for (const [a, b] of [[4, 6], [25, 25], [null, null], [undefined, undefined]] as const) {
    const v = planHotMixSeam(pair(a, b));
    assert.ok(v.ok, `${a}/${b}: ${JSON.stringify(v)}`);
  }
});

test('the safe transition reads no bar line off a loose grid: the tempo tag stands in', () => {
  const g = grid(124.83, 0.038);
  assert.equal(trustedSegments({ ...g, residualMs: 115.5 }).length, 0);
  assert.equal(trustedSegments({ ...g, residualMs: 4 }).length, 1);
  const sound = planSafeOut({ a: { ...g, residualMs: 4, endSec: 240 } });
  const loose = planSafeOut({ a: { ...g, residualMs: 115.5, endSec: 240 } });
  assert.equal(sound?.source, 'grid');
  assert.equal(loose?.source, 'tempo tag');
});
