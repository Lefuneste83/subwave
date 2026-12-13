// Fork plan I45 step 3: Hot Mix shadow mode (music/whole-grid-shadow.ts).
//
// Pinned here: a seam planned on whole-track grids whose beats are the stored
// grid's own gives the same plan; a fitted grid one beat late moves the entry
// by a beat and says so; a side with no whole-track grid is named and nothing
// compared; refusals on either side are reported, not compared; the kick
// shift the stored grid carries follows the fit only onto the line it was
// judged on; and the shadow never touches the input the queue airs.
// Run: npm test -- whole-grid-shadow

import assert from 'node:assert/strict';
import test from 'node:test';
import { planHotMixSeam, type SeamInput } from '../src/music/hot-mix-seam.js';
import type { TrackGrid } from '../src/music/library-db/grid.js';
import { compareSeams, sameBarLine, shadowSeam, shadowSide } from '../src/music/whole-grid-shadow.js';
import type { WholeTrackBeatGrid } from '../src/schemas/beat-grid.js';

const stored = (bpm: number, anchorMs: number, beats: number, over: Partial<TrackGrid> = {}): TrackGrid => ({
  status: 'ok', version: 1, reason: null, attempts: 1, engine: 'beat-this', model: 'final0', bpm, beatsPerBar: 4,
  segments: [{ anchorMs, periodUs: Math.round(60e6 / bpm), beats, downbeatMs: anchorMs }],
  coverage: 0.99, residualMs: 2, downbeatAgreement: 0.95, downbeatHalfbar: null, downbeatDropDb: null,
  downbeatPhase: null, mainShare: 1, decodedMs: Math.round(anchorMs + (beats * 60e3) / bpm) + 500,
  measuredAt: '2026-12-11T00:00:00Z', applied: 1, headBpm: bpm, headBeatsJson: null, headBarsJson: null,
  headOutroJson: null, gridOutroJson: null, kickShift: null, kickVerdict: null, kickAt: null, barShift: 0,
  ...over,
});

// The whole-track grid an analyzer would answer for a steady track.
const whole = (bpm: number, anchorMs: number, beats: number, downbeatOffset = 0): WholeTrackBeatGrid => {
  const beatsMs = Array.from({ length: beats }, (_, i) => Math.round(anchorMs + (i * 60e3) / bpm));
  return {
    status: 'ready', version: 1, backend: 'beat-this-onnx', model: 'final0',
    modelSha256: '32530cda7a47f42876ee0b4f6adf33ce813be7584536f87ca069a9dff95279ed', preprocessingVersion: 1,
    durationMs: beatsMs[beats - 1] + 500, beatsMs, downbeatsMs: beatsMs.filter((_, i) => i % 4 === downbeatOffset),
    source: { sha256: 'a'.repeat(64), bytes: 1, complete: true },
  } as WholeTrackBeatGrid;
};

const A = stored(124, 400, 480);
const B = stored(125, 250, 500);
const input = (a: TrackGrid, b: TrackGrid): SeamInput => ({
  stepPct: 6,
  a: { segments: a.segments, beatsPerBar: a.beatsPerBar, bpm: a.bpm, residualMs: a.residualMs, cueInSec: 0, endSec: 232, start: null },
  b: { segments: b.segments, beatsPerBar: b.beatsPerBar, bpm: b.bpm, residualMs: b.residualMs, cueInSec: 0, durationSec: 240 },
});

test('whole-track beats that are the stored grid give the same seam', () => {
  const seam = input(A, B);
  const live = planHotMixSeam(seam);
  assert.equal(live.ok, true);
  const rec = shadowSeam(seam, live, { stored: A, whole: whole(124, 400, 480) }, { stored: B, whole: whole(125, 250, 500) });
  assert.equal(rec.aSide, 'fit');
  assert.equal(rec.bSide, 'fit');
  assert.equal(rec.same, true, JSON.stringify(rec));
  assert.equal(rec.otherBeat, false);
});

test('a fitted bar line a beat later moves the entry and is flagged', () => {
  const seam = input(A, B);
  const live = planHotMixSeam(seam);
  const rec = shadowSeam(seam, live, { stored: A, whole: whole(124, 400, 480) }, { stored: B, whole: whole(125, 250, 500, 1) });
  assert.equal(rec.same, false);
  assert.equal(rec.live, 'ok');
  assert.equal(rec.shadow, 'ok');
  assert.ok(Math.abs(rec.inCueDeltaMs!) >= 400, `moved ${rec.inCueDeltaMs} ms`);
  assert.equal(rec.otherBeat, true);
});

test('a side with no whole-track grid is named, and nothing compared', () => {
  const seam = input(A, B);
  const rec = shadowSeam(seam, planHotMixSeam(seam), { stored: A, whole: null }, { stored: B, whole: whole(125, 250, 500) });
  assert.equal(rec.aSide, 'no whole-track grid');
  assert.equal(rec.bSide, 'fit');
  assert.equal(rec.same, undefined);
  assert.equal(rec.inCueDeltaMs, undefined);
});

test('a whole-track grid the fit refuses says why: too few beats, or no steady tempo', () => {
  const few = { ...whole(124, 400, 480), beatsMs: [400, 884, 1368], downbeatsMs: [400] } as WholeTrackBeatGrid;
  assert.deepEqual(shadowSide(A, few), { ok: false, why: 'too few beats in the whole-track grid' });
  // Plenty of beats, 400 to 550 ms apart in irregular steps that share no
  // common beat: no constant tempo holds half of them.
  const beatsMs: number[] = [];
  for (let i = 0, t = 0; i < 300; i++) beatsMs.push((t += 400 + ((i * 37) % 11) * 15));
  const loose = { ...whole(124, 400, 480), beatsMs, downbeatsMs: [], durationMs: beatsMs[299] + 500 } as WholeTrackBeatGrid;
  assert.deepEqual(shadowSide(A, loose), { ok: false, why: 'no steady tempo in the whole-track grid' });
});

test('refusals are reported, never compared', () => {
  const ok = planHotMixSeam(input(A, B));
  const no = { ok: false as const, reason: 'tempo gap too wide' };
  assert.deepEqual(compareSeams(no, no), { live: 'refused', shadow: 'refused', liveReason: no.reason, shadowReason: no.reason, same: true });
  const r = compareSeams(ok, no);
  assert.equal(r.live, 'ok');
  assert.equal(r.shadow, 'refused');
  assert.equal(r.same, false);
  assert.equal(r.inCueDeltaMs, undefined);
});

test('the kick shift follows the fit only onto the line it was judged on', () => {
  const shifted = stored(125, 250, 500, { kickShift: 2, kickVerdict: 'moved', barShift: 2 });
  shifted.segments = shifted.segments.map((s) => ({ ...s, downbeatMs: s.downbeatMs! + 2 * (s.periodUs / 1000) }));
  // Same unshifted line: kept only when the policy's kick case still moves it
  // on the fit (it may not: the verdict is the stored grid's); never "applied"
  // on another line.
  const same = shadowSide(shifted, whole(125, 250, 500));
  assert.equal(same.ok, true);
  const other = shadowSide(shifted, whole(125, 250, 500, 1));
  assert.equal(other.ok && other.kickShift, 'dropped');
  const plain = shadowSide(stored(125, 250, 500), whole(125, 250, 500));
  assert.equal(plain.ok && plain.kickShift, 'none');
});

test('sameBarLine reads beat 1 modulo a bar, and unknown is not the same', () => {
  assert.equal(sameBarLine(B, stored(125, 250 + 4 * 480, 400)), true, 'a bar later is the same line');
  assert.equal(sameBarLine(B, stored(125, 250 + 480, 400)), false, 'a beat later is not');
  assert.equal(sameBarLine(B, stored(125, 250, 400, { beatsPerBar: null })), false);
});

test('the shadow leaves the input the queue airs untouched', () => {
  const seam = input(A, B);
  const before = JSON.stringify(seam);
  shadowSeam(seam, planHotMixSeam(seam), { stored: A, whole: whole(124, 400, 480, 2) }, { stored: B, whole: whole(125, 250, 500, 1) });
  assert.equal(JSON.stringify(seam), before);
  assert.equal(A.segments[0].downbeatMs, 400);
});
