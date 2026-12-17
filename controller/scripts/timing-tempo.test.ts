// Unknown tempo for on-air timing where nothing vouches for it (fork B41
// step 3): music/timing-tempo-policy.ts, read through
// library.timingTempoUnknownFor by queue.mixAnalysisFor and stem-blend, and
// mix.ts mixCompat's `tempoUnknown` (the key alone, never a clash).
//
// Pinned here:
//   - the rule: an unmeasurable grid, or a held one whose tempo, folded by
//     octaves, is neither the head's, 4:3 nor 3:2 of it; nothing else, and
//     nothing with the switch off;
//   - the switch: off, the stored tempo reaches timing as before;
//   - the queue: an untrusted track's analysis has no tempo and is marked
//     tempoUnknown; a trusted one is untouched;
//   - the fit: unknown judges the key alone; a track with no tempo at all
//     (not marked) still scores as before;
//   - the crossfade: an unknown tempo does not bar-snap.
// Run: npm test -- timing-tempo

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-timing-tempo-'));
process.env.STATE_DIR = stateDir;
const settings = await import('../src/settings.js');
await settings.load();
const db = await import('../src/music/library-db.js');
const library = await import('../src/music/library.js');
const P = await import('../src/music/timing-tempo-policy.js');
const mix = await import('../src/music/mix.js');
const { queue } = await import('../src/broadcast/queue.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });
await library.load();

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

const facts = (status: string | null, applied: number | null, gridBpm: number | null, storedBpm: number | null) =>
  ({ status, applied, gridBpm, storedBpm });

test('the rule', () => {
  assert.equal(P.timingTempoUnknown(facts('unmeasurable', 0, null, 120), true), true, 'no steady pulse');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 137, 112), true), true, 'unrelated (x1.22)');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 190, 112), true), true, 'unrelated (x1.70)');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 240, 120), true), false, 'an octave');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 60, 121), true), false, 'an octave down, inside the band');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 180, 120), true), false, '3:2: related (the tempo rule)');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 90, 120), true), false, '3:4: related');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 160, 120), true), false, '4:3');
  assert.equal(P.timingTempoUnknown(facts('ok', 0, 80, 120), true), false, '2:3');
  assert.equal(P.timingTempoUnknown(facts('ok', 1, 137, 137), true), false, 'applied whole');
  assert.equal(P.timingTempoUnknown(facts('ok', 2, 137, 137), true), false, 'tempo applied');
  assert.equal(P.timingTempoUnknown(facts('ok', -1, 137, 112), true), false, 'operator-reverted');
  assert.equal(P.timingTempoUnknown(facts(null, null, null, 112), true), false, 'no grid row yet');
  assert.equal(P.timingTempoUnknown(facts('failed', 0, null, 112), true), false, 'no verdict');
  assert.equal(P.timingTempoUnknown(facts('unmeasurable', 0, null, 120), false), false, 'switch off');
  assert.equal(P.foldRatio(0.3), 1.2);
  assert.equal(P.foldRatio(4.8), 1.2);
});

const SEG = (bpm: number, beats: number) => ({ anchorMs: 500, periodUs: Math.round(60_000_000 / bpm), beats, downbeatMs: 500 });
const WANDERING = (bpm: number) => [SEG(bpm, 200), SEG(bpm * 1.07, 120), SEG(bpm * 0.94, 120)];
function seed(id: string, headBpm: number, key = '8A') {
  db.upsertTrackMeta(id, { title: id, artist: `artist ${id}`, album: id, duration: 230 } as never);
  db.upsertTrackAnalysis(id, { bpm: headBpm, musicalKey: key, loudnessLufs: -9, source: 'full' } as never);
}
const held = (bpm: number) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm, beatsPerBar: 4, segments: WANDERING(bpm),
  coverage: 0.95, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.5, decodedMs: 230_000,
}) as import('../src/music/library-db/grid.js').GridAnswer;

seed('unrelated', 112);
db.writeGridResult('unrelated', { grid: held(137) });
seed('nobeat', 120);
db.writeGridResult('nobeat', { version: 1, unmeasurable: 'no-beat' } as never);
seed('octave', 120);
db.writeGridResult('octave', { grid: held(240.5) });
await library.load();

const on = (v: boolean) => settings.update({ audio: { unknownTempoTiming: v } } as never);

test('the facts and the switch reach timing through the library', async () => {
  assert.equal(db.timingTempoFacts('unrelated')?.status, 'ok');
  await on(false);
  assert.equal(library.timingTempoUnknownFor({ id: 'unrelated' }), false, 'off');
  await on(true);
  assert.equal(library.timingTempoUnknownFor({ id: 'unrelated' }), true);
  assert.equal(db.timingTempoFacts('nobeat')?.status, 'unmeasurable');
  assert.equal(library.timingTempoUnknownFor({ id: 'nobeat' }), true);
  assert.equal(library.timingTempoUnknownFor({ id: 'octave' }), false);
  assert.equal(library.timingTempoUnknownFor({ title: 'no id' }), false);
});

test('the queue: no tempo for an untrusted track, untouched otherwise', async () => {
  await on(true);
  const u = queue.mixAnalysisFor({ id: 'unrelated', title: 'u', artist: 'a', bpm: 112, musicalKey: '8A' } as never);
  assert.equal(u.bpm, null);
  assert.equal(u.tempoUnknown, true);
  assert.equal(u.key, '8A', 'the key stays');
  const o = queue.mixAnalysisFor({ id: 'octave', title: 'o', artist: 'a' } as never);
  assert.equal(o.bpm, 120);
  assert.equal(o.tempoUnknown, undefined);
  await on(false);
  const off = queue.mixAnalysisFor({ id: 'unrelated', title: 'u', artist: 'a', bpm: 112, musicalKey: '8A' } as never);
  assert.equal(off.bpm, 112, 'off: the stored tempo');
  assert.equal(off.tempoUnknown, undefined);
});

test('the fit: unknown judges the key alone; no tempo unmarked scores as before', () => {
  const a = { bpm: 120, key: '8A' };
  const unknown = { bpm: null, key: '8A', tempoUnknown: true as const };
  const none = { bpm: null, key: '8A' };
  assert.equal(mix.mixCompat(a, unknown), mix.keyCompat('8A', '8A'));
  assert.equal(mix.mixCompat(unknown, a), mix.keyCompat('8A', '8A'));
  assert.equal(mix.mixCompat(a, none), mix.weighCompat(0, mix.keyCompat('8A', '8A')), 'unchanged');
});

test('the crossfade: an unknown tempo never bar-snaps', () => {
  const next = { bpm: 120, key: '8A' };
  const known = mix.crossSecondsFor({ bpm: 97, key: '8A' }, next);
  const unknown = mix.crossSecondsFor({ bpm: null, key: '8A', tempoUnknown: true }, next);
  assert.ok(known != null && unknown != null);
  const bar = 240 / 97;
  // Rounded to a tenth on the way out.
  const off = (s: number) => Math.abs(s - Math.round(s / bar) * bar);
  assert.ok(off(known!) <= 0.05, `snapped: ${known}`);
  assert.ok(off(unknown!) > 0.05, `not snapped: ${unknown}`);
});

// controller/CLAUDE.md: load() composes each section by hand, so a field it
// drops validates and saves, then vanishes on the next cold load. Both B41
// switches survive one.
test('both B41 switches survive a cold load', async () => {
  const { setCache } = await import('../src/settings/store.js');
  await settings.update({ audio: { unknownTempoTiming: true, beatThisTempo: true } } as never);
  setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.unknownTempoTiming, true);
  assert.equal(settings.get().audio.beatThisTempo, true);
  await settings.update({ audio: { unknownTempoTiming: false, beatThisTempo: false } } as never);
  setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.unknownTempoTiming, false);
  assert.equal(settings.get().audio.beatThisTempo, false);
});
