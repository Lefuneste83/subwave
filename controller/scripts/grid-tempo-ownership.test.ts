// Who owns a track's tempo once the whole-track grid is written over it
// (library-db/grid-tempo.ts). Pinned:
//   - an applied grid outranks upstream's Librosa Track reading (track_bpm) in
//     playback, both edges, a pick and the Mixes pool, and leaves it stored;
//   - a held or reverted grid leaves upstream's reading in force;
//   - the operator's review outranks the grid, a reviewed edge included;
//   - no automatic measurement, Scan & Upgrade or undo writes over an applied
//     grid, and an ordinary analysis pass cannot leave its tempo behind;
//   - --rescan keeps the tempo under the grid, not the grid's;
//   - an id adoption never leaves a grid marked applied over another tempo;
//   - a library without the grid table still answers.
// Run: `npm test -- grid-tempo-ownership`.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-grid-tempo-'));
process.env.STATE_DIR = stateDir;
const db = await import('../src/music/library-db.js');
const library = await import('../src/music/library.js');
const review = await import('../src/music/bpm-review.js');
await library.load();
const sql = db.requireDb();

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

const answer = (over: Record<string, unknown> = {}) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm: 124, beatsPerBar: 4,
  segments: [{ anchorMs: 480, periodUs: 483871, beats: 700, downbeatMs: 480 }],
  coverage: 0.97, residualMs: 5, downbeatAgreement: 0.84, mainShare: 0.99, decodedMs: 340_000, ...over,
}) as import('../src/music/library-db/grid.js').GridAnswer;

const HEAD = { musicalKey: '8A', loudnessLufs: -9, beats: [500, 1468, 2436, 3404, 4372], bars: [500, 4372], source: 'full' };
function seed(id: string, trackBpm: number | null = 90) {
  db.upsertTrackMeta(id, { title: id, artist: `artist ${id}`, album: 'B', duration: 340, fileSize: 1000 } as never);
  db.upsertTrackAnalysis(id, { bpm: 62, trackBpm, ...HEAD } as never);
}
const tempos = (id: string) => sql.prepare('SELECT bpm, track_bpm FROM tracks WHERE id = ?').get(id) as { bpm: number; track_bpm: number | null };
const sides = (id: string) => (['track', 'head', 'tail'] as const).map(s => library.pickAnalysisFor({ id }, false, s).bpm);
const inPool = (id: string, bpm: number) => db.mixPool([{ min: bpm - 0.5, max: bpm + 0.5 }]).filter(r => r[0] === id).length;
const STAMP = 'json_array(t.rowid, t.file_size, t.file_path, t.duration_sec)';
function decide(id: string, bpm: number) {
  sql.prepare(`INSERT INTO bpm_review (track_id, stamp, original_bpm, proposed_bpm, origin, decision, chosen_bpm, preview_json)
    SELECT t.id, ${STAMP}, t.bpm, ?, 'librosa', 'accept', ?, ? FROM tracks t WHERE t.id = ?`)
    .run(bpm, bpm, JSON.stringify({ token: 'tok', individual: true, state: JSON.stringify([bpm, null, 77, null, null, null]) }), id);
  sql.prepare('UPDATE tracks SET bpm = ?, track_bpm = ?, tail_bpm = 77 WHERE id = ?').run(bpm, bpm, id);
  sql.prepare(`INSERT INTO bpm_listening_evidence (track_id, stamp, token, reading, category, incorrect, choice)
    SELECT t.id, ${STAMP}, 'tok', 'tail', 'test', 0, 'stored' FROM tracks t WHERE t.id = ?`).run(id);
}

test('an applied grid outranks a different Track reading, which stays stored', () => {
  seed('applied');
  assert.deepEqual(sides('applied'), [90, 90, 90]);
  db.writeGridResult('applied', { grid: answer() });
  assert.deepEqual(tempos('applied'), { bpm: 124, track_bpm: 90 });
  assert.equal(db.getQueueTempos('applied')?.bpm, 124);
  assert.deepEqual(sides('applied'), [124, 124, 124]);
  assert.deepEqual([inPool('applied', 124), inPool('applied', 90)], [1, 0]);
});

test('a tempo-only grid (applied 2) outranks it too', () => {
  seed('tempo-only');
  db.writeGridResult('tempo-only', { grid: answer() });
  sql.prepare("UPDATE track_grid SET applied = 2 WHERE track_id = 'tempo-only'").run();
  assert.equal(db.getQueueTempos('tempo-only')?.bpm, 124);
});

test('a held grid and a reverted one leave the Track reading in force', () => {
  seed('held');
  db.writeGridResult('held', { grid: answer({ coverage: 0.2, mainShare: 0.2 }) });
  assert.equal(db.getGrid('held')?.applied, 0);
  assert.deepEqual(sides('held'), [90, 90, 90]);

  seed('reverted');
  db.writeGridResult('reverted', { grid: answer() });
  assert.equal(db.getQueueTempos('reverted')?.bpm, 124);
  assert.equal(db.revertGridOnTrack('reverted'), true);
  assert.deepEqual(tempos('reverted'), { bpm: 90, track_bpm: 90 });
  assert.deepEqual(sides('reverted'), [90, 90, 90]);
  assert.deepEqual([inPool('reverted', 90), inPool('reverted', 124)], [1, 0]);
});

test('the operator review outranks the grid, a reviewed ending included', () => {
  seed('reviewed', null);
  decide('reviewed', 70);
  db.writeGridResult('reviewed', { grid: answer() });
  assert.equal(tempos('reviewed').bpm, 124, 'the grid is applied');
  assert.deepEqual(sides('reviewed'), [70, 70, 77]);
  assert.deepEqual([inPool('reviewed', 70), inPool('reviewed', 124)], [1, 0]);
  // A fresh analysis keeps the review under the grid.
  db.upsertTrackAnalysis('reviewed', { bpm: 62, ...HEAD } as never);
  assert.deepEqual(sides('reviewed'), [70, 70, 77]);
});

test('nothing automatic measures or undoes a track the grid owns', async () => {
  seed('owned', null);
  sql.prepare("INSERT INTO bpm_scan (id, summary) VALUES ('batch', '{}')").run();
  sql.prepare(`INSERT INTO bpm_upgrade (track_id, stamp, version, batch, outcome, revision, state, bpm, prior, token)
    SELECT t.id, ${STAMP}, 6, 'batch', 'current', NULL, json_array(t.track_bpm, t.head_bpm, t.tail_bpm, NULL, t.edge_tail_ms, t.decoded_duration_ms),
      124, '{"bpm":50,"track":50,"head":null,"tail":null}', NULL FROM tracks t WHERE t.id = 'owned'`).run();
  db.writeGridResult('owned', { grid: answer() });
  assert.equal(review.undoBpmScan('batch'), 0);
  assert.equal(tempos('owned').bpm, 124, 'an undo leaves the grid tempo');

  // The pass every ordinary analysis runs through (analyze.ts writeWithTempo):
  // no measurement is asked, and the head write's own outcome stands.
  await review.libraryBpmPass()('owned', () => db.upsertTrackAnalysis('owned', { bpm: 63, ...HEAD } as never));
  assert.equal(tempos('owned').bpm, 124);
  assert.equal(db.getGrid('owned')?.headBpm, 63);
  // This head write lets go of the grid: its tempo must not stay behind.
  await review.libraryBpmPass()('owned', () => {
    db.upsertTrackAnalysis('owned', { bpm: 64, ...HEAD } as never);
    db.writeGridResult('owned', { unmeasurable: 'gone', version: 1 });
  });
  assert.equal(tempos('owned').bpm, 64);
});

test('a grid that lands inside an analysis pass keeps its tempo', async () => {
  // The analyzer is not reachable here, so the pass falls back to the plain write.
  seed('lands', null);
  await review.libraryBpmPass()('lands', () => {
    db.upsertTrackAnalysis('lands', { bpm: 63, ...HEAD } as never);
    db.writeGridResult('lands', { grid: answer() });
  });
  assert.equal(db.getGrid('lands')?.applied, 1);
  assert.equal(tempos('lands').bpm, 124);
});

test('an id adoption applies the surviving grid to the tempo it carries', () => {
  // The new id was analysed on its own; the old one brings the grid.
  seed('old-id', null);
  db.writeGridResult('old-id', { grid: answer() });
  seed('new-id', null);
  sql.prepare("UPDATE tracks SET bpm = 61 WHERE id = 'new-id'").run();
  sql.prepare("UPDATE tracks SET title = 'same', artist = 'same', album = 'same' WHERE id IN ('old-id', 'new-id')").run();
  const live = (sql.prepare("SELECT id FROM tracks WHERE id != 'old-id'").all() as Array<{ id: string }>).map(r => r.id);
  assert.equal(db.adoptRotatedIds(new Set(live), { matchByMetadata: true }).adopted, 1);
  assert.equal(db.getGrid('new-id')?.applied, 1);
  assert.equal(db.getGrid('new-id')?.headBpm, 61);
  assert.equal(tempos('new-id').bpm, 124);
});

test('--rescan keeps the tempo under the grid', () => {
  seed('rescan', null);
  db.writeGridResult('rescan', { grid: answer() });
  db.clearAnalysis({ preserveBpm: true });
  assert.equal(db.getGrid('rescan')?.applied, 0);
  assert.equal(tempos('rescan').bpm, 62);
});

test('without the grid table the Track reading still answers', () => {
  seed('no-table');
  sql.exec('ALTER TABLE track_grid RENAME TO track_grid_away');
  try {
    assert.equal(db.mixPool([{ min: 89, max: 91 }]).some(r => r[0] === 'no-table'), true);
    assert.equal(review.listBpmReviews(0, 5).rows.length, 0);
  } finally {
    sql.exec('ALTER TABLE track_grid_away RENAME TO track_grid');
  }
});
