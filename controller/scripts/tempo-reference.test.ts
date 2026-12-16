// Another version of the same song as the tie-break between a grid and a head
// a factor of two apart (music/tempo-reference-policy.ts, gathered and stored
// by library-db/tempo-reference.ts, read by grid-policy.ts gridDecision).
//
// Pinned here:
//   - the song key: the lead artist, the title without bracketed suffixes or a
//     trailing version note;
//   - a reference is an applied grid that agrees with its own head;
//   - the rule only holds a grid back, only on a factor of two, only when the
//     head is nearer the reference, only on the measurement it was stored on;
//   - on the write: the live take of a ~95 BPM song keeps its head's 92.3
//     when the studio version sits at 105.28, and the reference is stored;
//     a version that sides with the grid changes nothing; grid-apply's
//     library index gives the same answer.
// Run: npm test -- tempo-reference

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-tempo-reference-'));
process.env.STATE_DIR = stateDir;
const db = await import('../src/music/library-db.js');
const P = await import('../src/music/tempo-reference-policy.js');
const { gridDecision } = await import('../src/music/grid-policy.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

test('the song key: lead artist, title without suffixes or a version note', () => {
  const studio = P.songKey('Neil Young', 'Get Back To The Country');
  assert.ok(studio);
  assert.equal(P.songKey('Neil Young & His Electric Band', 'Get Back To The Country'), studio);
  assert.equal(P.songKey('Neil Young', 'Get Back to the Country (Live)'), studio);
  assert.equal(P.songKey('Neil Young', 'Get Back To The Country - 2008 Live Version'), studio);
  assert.notEqual(P.songKey('Neil Young', 'Get Back'), studio);
  assert.notEqual(P.songKey('Crazy Horse', 'Get Back To The Country'), studio);
  // A dash that is part of the song's own name stays.
  assert.notEqual(P.songKey('A', 'Love - Hate'), P.songKey('A', 'Love'));
  assert.equal(P.songKey('', 'Song'), null);
  assert.equal(P.songKey('A', ''), null);
});

test('a reference is an applied grid on its own head\'s metrical level; several give their median', () => {
  assert.equal(P.referenceOf({ applied: 1, gridBpm: 105.28, headBpm: 107.7 }), 105.28);
  assert.equal(P.referenceOf({ applied: 1, gridBpm: 187.6, headBpm: 92.3 }), null, 'an octave off its own head vouches for nothing');
  assert.equal(P.referenceOf({ applied: 0, gridBpm: 105.28, headBpm: 107.7 }), null);
  assert.equal(P.referenceOf({ applied: 1, gridBpm: 105.28, headBpm: null }), null);
  assert.equal(P.referenceTempo([110, null, 100, 120]), 110);
  assert.equal(P.referenceTempo([100, 120]), 100);
  assert.equal(P.referenceTempo([]), null);
});

test('only a factor of two, only towards the head when the head is nearer', () => {
  assert.equal(P.referenceSidesWithHead(187.6, 92.3, 105.28), true);
  assert.equal(P.referenceSidesWithHead(143.65, 71.8, 147.34), false, 'the reference sides with the grid');
  assert.equal(P.referenceSidesWithHead(82.7, 161.5, 82.52), false);
  assert.equal(P.referenceSidesWithHead(126, 120, 60), false, 'not a factor of two apart');
  assert.equal(P.referenceSidesWithHead(187.6, 92.3, null), false);
  assert.equal(P.referenceSidesWithHead(79.99, 161.5, 125), false, 'a reference near neither reading says nothing');
  assert.equal(P.referenceSidesWithHead(70.5, 143.6, 141.14), false, 'never towards a doubled tempo');
  assert.equal(P.referenceSidesWithHead(184.96, 92.3, 92.46), true, 'halving one it is');
});

test('generic titles never key a song', () => {
  for (const t of ['Untitled', '[untitled]', '(untitled)', 'Track 03', 'Intro', '07']) assert.equal(P.songKey('Plaid', t), null, t);
  assert.ok(P.songKey('Plaid', 'Squance'));
});

const SEG = (bpm: number) => ({ anchorMs: 500, periodUs: Math.round(60_000_000 / bpm), beats: Math.round((225 * bpm) / 60), downbeatMs: 500 });
const GRID = (bpm: number) => ({
  status: 'ok' as const, bpm, segments: [SEG(bpm)], decodedMs: 230_000, coverage: 0.95,
  downbeatAgreement: 0.9, beatsPerBar: 4, measuredAt: 'm1',
});

test('the decision reads the reference only on the measurement it was stored on', () => {
  assert.equal(gridDecision(GRID(187.6), 92.3).bpm, true, 'no reference: the grid passes, as before');
  const held = gridDecision({ ...GRID(187.6), tempoRefBpm: 105.28, tempoRefAt: 'm1' }, 92.3);
  assert.equal(held.bpm, false);
  assert.equal(held.bars, false);
  assert.match(held.held.join('; '), /another version of the song at 105.28 BPM sides with the head's 92.3/);
  assert.equal(gridDecision({ ...GRID(187.6), tempoRefBpm: 105.28, tempoRefAt: 'm0' }, 92.3).bpm, true, 'a stale reference is ignored');
});

const answer = (bpm: number) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm, beatsPerBar: 4, segments: [SEG(bpm)],
  coverage: 0.95, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.9, decodedMs: 230_000,
}) as import('../src/music/library-db/grid.js').GridAnswer;

function seed(id: string, artist: string, title: string, headBpm: number) {
  db.upsertTrackMeta(id, { title, artist, album: id, duration: 230 } as never);
  db.upsertTrackAnalysis(id, { bpm: headBpm, musicalKey: '8A', loudnessLufs: -9, beats: [500, 1100], bars: [500], source: 'full' } as never);
}
const stored = (id: string) => db.requireDb().prepare(
  'SELECT t.bpm, g.applied, g.tempo_ref_bpm AS ref, g.tempo_ref_at AS at, g.measured_at AS measured FROM tracks t JOIN track_grid g ON g.track_id = t.id WHERE t.id = ?',
).get(id) as { bpm: number; applied: number; ref: number | null; at: string | null; measured: string };

test('the live take keeps its head when the studio version sides with it; the reference is stored', () => {
  seed('studio', 'Neil Young', 'Get Back To The Country', 107.7);
  db.writeGridResult('studio', { grid: answer(105.28) });
  assert.equal(stored('studio').applied, 1);
  assert.equal(stored('studio').ref, null, 'no other version yet');

  seed('cork', 'Neil Young & His Electric Band', 'Get Back To The Country', 92.3);
  db.writeGridResult('cork', { grid: answer(187.6) });
  const s = stored('cork');
  assert.equal(s.bpm, 92.3);
  assert.equal(s.applied, 0);
  assert.equal(s.ref, 105.28);
  assert.equal(s.at, s.measured);
  assert.equal(db.tempoReferenceFor(db.requireDb(), 'cork', db.tempoReferenceIndex(db.requireDb())), 105.28, 'the library index agrees');
});

test('a version that sides with the grid changes nothing', () => {
  seed('tame-a', 'Pixies', 'Tame', 147.3);
  db.writeGridResult('tame-a', { grid: answer(147.34) });
  seed('tame-b', 'Pixies', 'Tame (Live)', 71.8);
  db.writeGridResult('tame-b', { grid: answer(143.65) });
  const s = stored('tame-b');
  assert.equal(s.applied, 1);
  assert.equal(s.bpm, 143.65);
  assert.equal(s.ref, 147.34);
});

test('grid-apply decides with the same reference, and a revert stays held by it', async () => {
  const { runGridApply } = await import('../src/music/grid-apply-cli.js');
  db.revertGridOnTrack('cork');
  const dry = runGridApply({ revert: false, reembedMoved: false, dryRun: true });
  assert.ok((dry.counts['would hold'] ?? 0) >= 1, JSON.stringify(dry.counts));
  runGridApply({ revert: false, reembedMoved: false, dryRun: false });
  const s = stored('cork');
  assert.equal(s.bpm, 92.3, 'the forced apply still holds the grid back');
  assert.equal(s.applied, 0);
  assert.equal(stored('tame-b').applied, 1);
});
