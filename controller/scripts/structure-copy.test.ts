// The older per-bar structures carried over to Hot Mix's table
// (music/structure-copy.ts): only on the same bar line, with the phase measured
// on those bars, never over a measured row, and undone by its own mark.
// Run: npm test -- structure-copy
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';
import { encodeWholeBeatGrid } from '../src/music/beat-grid-codec.js';
import { beatThisModelSha256 } from '../src/schemas/beat-grid.js';

const state = createTempDir(join(tmpdir(), 'subwave-structure-copy-'));
process.env.STATE_DIR = state;
process.env.LIQUIDSOAP_HOST = '127.0.0.1';
process.env.LIQUIDSOAP_PORT = '1';

const db = await import('../src/music/library-db.js');
const settings = await import('../src/settings.js');
const { hotMixHeadFor, hotMixStructureFor } = await import('../src/music/hot-mix-grid.js');
const { copyStructures, lineRuns, sameBars, undoCopies } = await import('../src/music/structure-copy.js');
await settings.load();
await settings.update({ audio: { wholeTrackBeatGrids: true } } as never);
await db.open({ embeddingDim: 8 });
test.after(async () => { db.close(); await removeTempDir(state); });

// 120 BPM, downbeats on every fourth beat from the second.
const beatsMs = Array.from({ length: 256 }, (_, i) => i * 500);
const downbeatsMs = Array.from({ length: 64 }, (_, j) => (j * 4 + 1) * 500);
const { blob, encoding } = encodeWholeBeatGrid({
  status: 'ready', version: 1, backend: 'beat-this-onnx', model: 'small0', modelSha256: beatThisModelSha256.small0[0],
  preprocessingVersion: 1, durationMs: 128_000, beatsMs, downbeatsMs, source: { sha256: 'a'.repeat(64), bytes: 123, complete: true },
} as never);
const level = (v: number, n = 63) => Array(n).fill(v) as number[];
const old = (startMs = 500, n = 63) => ({
  runs: [[startMs, 2_000_000, n]], kick: level(-0.5, n), kicks: level(4, n), bass: level(-3, n), mid: level(-2, n),
  high: level(-1, n), level: level(0, n), melody: level(12.5, n),
});
const phase = JSON.stringify({ v: 1, entry: null, open: { fromSec: 0.5, toSec: 32.5, offsetMs: 12, spreadMs: 1, kept: 4, subs: 4 }, exit: null });
function seed(id: string, bars: object, { grid = true, percOn = 'A' } = {}) {
  db.upsertTrackMeta(id, { title: id, artist: 'Fixture', duration: 128, fileSize: 123 });
  const d = db.requireDb();
  if (grid) d.prepare(`INSERT INTO whole_track_beat_grids (track_id, revision, grid_json, grid_blob, encoding_version, status, source_bytes, model, model_sha256, measured_at)
    VALUES (?, ?, '{}', ?, ?, 'ready', 123, 'small0', ?, 'now')`).run(id, `rev-${id}`, blob, encoding, beatThisModelSha256.small0[0]);
  d.prepare(`INSERT INTO track_structure (track_id, status, version, attempts, measured_at, grid_at, bars_json, perc_json, perc_structure_at)
    VALUES (?, 'ok', 1, 0, 'A', 'G', ?, ?, ?)`).run(id, JSON.stringify(bars), phase, percOn);
}
const read = (id: string) => hotMixStructureFor(id, hotMixHeadFor(id, 120)).structure;

test('the bars counted on a line: whole ones only, the main tempo only, overlaps once', () => {
  const seg = { anchorMs: 0, periodUs: 500_000, beats: 256, downbeatMs: 500 };
  assert.deepEqual(lineRuns([seg], 128_000), [[500, 2_000_000, 63]]);
  assert.deepEqual(lineRuns([{ ...seg, beats: 128 }, { ...seg, anchorMs: 64_010, downbeatMs: 64_510, beats: 127 }], 128_000),
    [[500, 2_000_000, 32], [64_510, 2_000_000, 31]]);
  // A double-time stretch has the most beats and not the most time.
  assert.deepEqual(lineRuns([{ ...seg, beats: 60 }, { anchorMs: 30_000, periodUs: 250_000, beats: 80, downbeatMs: 30_000 }], 128_000),
    [[500, 2_000_000, 15]]);
  assert.deepEqual(lineRuns([{ ...seg, downbeatMs: null }], 128_000), []);
});

test('the same bars: a millisecond of rounding, and the last bar', () => {
  assert.equal(sameBars([[500, 2_000_000, 63]], [[501, 2_000_001, 62]]), true);
  assert.equal(sameBars([[500, 2_000_000, 63]], [[502, 2_000_000, 63]]), false);
  assert.equal(sameBars([[500, 2_000_000, 63]], [[500, 2_000_004, 63]]), false);
  assert.equal(sameBars([[500, 2_000_000, 63]], [[500, 2_000_000, 61]]), false);
  assert.equal(sameBars([[500, 2_000_000, 30], [70_000, 2_000_000, 9]], [[500, 2_000_000, 29], [70_000, 2_000_000, 9]]), false);
  assert.equal(sameBars([], []), false);
});

test('copied only on the same bar line, read by Hot Mix, and undone', async () => {
  seed('same', old());
  seed('with-kicks', { ...old(), beatKicks: level(15) });
  seed('stale-phase', old(), { percOn: 'B' });
  seed('two-beats-off', old(1500, 62));
  seed('no-grid', old(), { grid: false });
  seed('broken', { ...old(), bass: [1] });

  const dry = await copyStructures({ dryRun: true });
  assert.equal(dry.copied, 3);
  assert.equal(read('same').ok, false, 'a dry run writes nothing');
  assert.equal((await copyStructures({ ids: ['same'] })).copied, 1);
  assert.equal(read('with-kicks').ok, false, 'only the ids asked for');

  const r = await copyStructures();
  assert.deepEqual([r.looked, r.copied, r.phases], [6, 2, 1]);
  assert.deepEqual(r.left, {
    'already measured': 1, 'measured on another bar line': 1, 'no whole-track grid of this recording': 1, 'old structure unreadable': 1,
  });
  const same = read('same');
  assert.ok(same.ok);
  assert.deepEqual([same.bars.kick, same.bars.runs, same.bars.beatKicks], [old().kick, old().runs, undefined]);
  assert.deepEqual(same.phase?.open, JSON.parse(phase).open);
  const kicks = read('with-kicks');
  assert.deepEqual(kicks.ok && kicks.bars.beatKicks, level(15));
  const stale = read('stale-phase');
  assert.equal(stale.ok && stale.phase, null, 'a phase of other bars is measured again');
  assert.equal(read('two-beats-off').ok, false);

  // A row the analyzer measured is neither overwritten nor undone.
  db.requireDb().prepare("UPDATE track_bar_structures SET reason = NULL WHERE track_id = 'with-kicks'").run();
  assert.equal(undoCopies(true), 2);
  assert.equal(undoCopies(), 2);
  assert.deepEqual([read('same').ok, read('with-kicks').ok], [false, true]);
  assert.equal(db.requireDb().prepare('SELECT count(*) FROM track_structure').pluck().get(), 6, 'the old rows stay');
});
