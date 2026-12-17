// Beat This's tempo alone for a held grid (music/beat-this-tempo-policy.ts,
// read by grid-policy.ts gridDecision, written by tracks.applyGridToTrack as
// `applied` = 2).
//
// Pinned here:
//   - the rule: within the refinement band of the head, or half of it; never
//     double, never over 200, never against another version that sides with
//     the head, never with the switch off, never when the grid passes whole;
//   - the band equals the gate's refinement band;
//   - the write: the tempo only (the head's beats and bars stay), the head's
//     tempo kept, Hot Mix gets no mix tempo from it;
//   - the switch off again: grid-apply writes the head's tempo back; a revert
//     does too, and marks the row reverted.
// Run: npm test -- beat-this-tempo

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-beat-this-tempo-'));
process.env.STATE_DIR = stateDir;
const db = await import('../src/music/library-db.js');
const P = await import('../src/music/beat-this-tempo-policy.js');
const { gridDecision, GRID_WRITE_GATE } = await import('../src/music/grid-policy.js');
const { setGridPolicyOptions } = await import('../src/music/grid-policy-options.js');
const { mixTempoOf } = await import('../src/music/hot-mix-policy.js');
const { runGridApply } = await import('../src/music/grid-apply-cli.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  setGridPolicyOptions(null);
  db.close();
  await removeTempDir(stateDir);
});

const base = { on: true, tempoPassed: false, overMax: false, heldByReference: false };

test('the rule: the head read finely or at double time, nothing else', () => {
  assert.equal(P.BEAT_THIS_TEMPO_BAND, GRID_WRITE_GATE.refineBand, 'the refinement band');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 121.4, headBpm: 123.0 }), true, 'the same tempo, finer');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 110, headBpm: 100 }), true, 'the band edge is in');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 92.4, headBpm: 184.6 }), true, 'librosa at double time');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 184.6, headBpm: 92.4 }), false, 'never double the head');
  // The operator's ear check (17 Dec): three-to-two and four-to-three, either way.
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 189.07, headBpm: 123.0 }), true, 'x1.5');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 99.99, headBpm: 143.6 }), true, 'x2/3');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 125.0, headBpm: 92.3 }), true, 'x4/3');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 89.95, headBpm: 123.0 }), true, 'x3/4');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 157.5, headBpm: 150 * 0.7 }), true, 'x1.5 at the band edge');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 121, headBpm: 100 }), false, 'x1.21: unrelated');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 170, headBpm: 100 }), false, 'x1.7: unrelated');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 300, headBpm: 100 }), false, 'x3: not a ratio of the rule');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 121, headBpm: 123, on: false }), false, 'switch off');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 121, headBpm: 123, tempoPassed: true }), false, 'the grid applies whole');
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 205, headBpm: 205, overMax: true }), false);
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 92, headBpm: 184, heldByReference: true }), false);
  assert.equal(P.beatThisTempoOnly({ ...base, gridBpm: 121, headBpm: null }), false);
});

// A grid whose tempo is steady on less than the gate's share: held.
const SEG = (bpm: number, beats: number) => ({ anchorMs: 500, periodUs: Math.round(60_000_000 / bpm), beats, downbeatMs: 500 });
const WANDERING = (bpm: number) => [SEG(bpm, 200), SEG(bpm * 1.07, 120), SEG(bpm * 0.94, 120)];
const GRID = (bpm: number) => ({
  status: 'ok' as const, bpm, segments: WANDERING(bpm), decodedMs: 230_000, coverage: 0.95,
  downbeatAgreement: 0.9, beatsPerBar: 4, measuredAt: 'm1',
});

test('the decision: held grids only, and only with the switch', () => {
  const held = gridDecision(GRID(121.4), 123.0);
  assert.equal(held.bpm, false, 'held for its steady share');
  assert.match(held.held.join('; '), /steady tempo/);
  assert.equal(held.tempoOnly, false, 'switch off');
  const on = gridDecision(GRID(121.4), 123.0, { beatThisTempo: true });
  assert.equal(on.bpm, false);
  assert.equal(on.bars, false, 'bars stay held');
  assert.equal(on.tempoOnly, true);
  assert.equal(gridDecision(GRID(184.6), 92.4, { beatThisTempo: true }).tempoOnly, false, 'never double');
  const ref = gridDecision({ ...GRID(184.6), tempoRefBpm: 95, tempoRefAt: 'm1' }, 92.4, { beatThisTempo: true });
  assert.equal(ref.tempoOnly, false);
});

const answer = (bpm: number) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm, beatsPerBar: 4, segments: WANDERING(bpm),
  coverage: 0.95, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.5, decodedMs: 230_000,
}) as import('../src/music/library-db/grid.js').GridAnswer;

const HEAD_BEATS = [500, 988, 1476];
const HEAD_BARS = [500];
function seed(id: string, headBpm: number) {
  db.upsertTrackMeta(id, { title: id, artist: `artist ${id}`, album: id, duration: 230 } as never);
  db.upsertTrackAnalysis(id, { bpm: headBpm, musicalKey: '8A', loudnessLufs: -9, beats: HEAD_BEATS, bars: HEAD_BARS, source: 'full' } as never);
}
const row = (id: string) => db.requireDb().prepare(
  'SELECT t.bpm, t.beats_json AS beats, t.bars_json AS bars, g.applied, g.head_bpm AS head FROM tracks t JOIN track_grid g ON g.track_id = t.id WHERE t.id = ?',
).get(id) as { bpm: number; beats: string; bars: string; applied: number; head: number | null };

test('the write: the tempo alone, the head kept, no Hot Mix tempo', () => {
  setGridPolicyOptions({ beatThisTempo: true });
  seed('fine', 123.0);
  db.writeGridResult('fine', { grid: answer(121.4) });
  seed('double', 184.6);
  db.writeGridResult('double', { grid: answer(92.4) });
  seed('up', 92.4);
  db.writeGridResult('up', { grid: answer(184.6) });

  const f = row('fine');
  assert.equal(f.bpm, 121.4);
  assert.equal(f.applied, 2);
  assert.equal(f.head, 123.0, 'the head tempo kept');
  assert.deepEqual(JSON.parse(f.beats), HEAD_BEATS, 'the head beats stay');
  assert.deepEqual(JSON.parse(f.bars), HEAD_BARS, 'the head bars stay');
  assert.equal(mixTempoOf({ bpm: f.bpm, grid: { status: 'ok', applied: 2 } }), null, 'no mix tempo');

  assert.equal(row('double').bpm, 92.4);
  assert.equal(row('double').applied, 2);
  const u = row('up');
  assert.equal(u.bpm, 92.4, 'a doubling stays held');
  assert.equal(u.applied, 0);
});

test('switched off, grid-apply writes the head tempo back; a revert does too', () => {
  setGridPolicyOptions({ beatThisTempo: true });
  const dry = runGridApply({ revert: false, reembedMoved: false, dryRun: true });
  assert.equal(dry.counts['would apply tempo only'], 2, JSON.stringify(dry.counts));

  setGridPolicyOptions(null);
  runGridApply({ revert: false, reembedMoved: false, dryRun: false });
  const f = row('fine');
  assert.equal(f.bpm, 123.0, 'the head tempo back');
  assert.equal(f.applied, 0);
  assert.equal(f.head, null);

  setGridPolicyOptions({ beatThisTempo: true });
  runGridApply({ revert: false, reembedMoved: false, dryRun: false });
  assert.equal(row('fine').applied, 2, 'on again: written again');
  runGridApply({ revert: true, reembedMoved: false, dryRun: false });
  const r = row('fine');
  assert.equal(r.bpm, 123.0, 'the revert restores the head tempo');
  assert.equal(r.applied, -1);
});
