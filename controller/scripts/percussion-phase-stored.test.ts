// The stored percussion phase (music/percussion-phase-policy.ts, -measure.ts,
// the perc_* columns of library-db/structure.ts, `npm run perc-phase`):
//   - the robust rule over 16-beat folds: share and on-beat gates (16th hats
//     read a quarter beat early and are refused), the outlier drop, the spread;
//   - measured from audio: a grid whose period is a hair off, which smears the
//     live check's 64-beat fold under its share gate, still reads per window;
//   - the windows on the structure, the stored shape, invalidation on a grid
//     line or structure change, the migration by column name, the id move;
//   - the seam's choice: the live correction first, the stored values only
//     where it refused, the 5 ms floor, the 45 ms cap, windows not in use;
//   - the setting: default off, patch path, cold load, malformed is off.
// The queue side is percussion-phase-stored-drain.test.ts; the operator's 15
// judged seams are percussion-phase-stored-baseline.test.ts.
// Run: `npm test -- percussion-phase-stored`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';
import type { BeatOffset } from '../src/music/percussion-phase.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-perc-phase-stored-'));
process.env.STATE_DIR = stateDir;
const P = await import('../src/music/percussion-phase-policy.js');
const M = await import('../src/music/percussion-phase-measure.js');
const { beatOffset, PEAK_MIN_SHARE, PHASE_SR } = await import('../src/music/percussion-phase.js');
const settings = await import('../src/settings.js');
const store = await import('../src/settings/store.js');
const db = await import('../src/music/library-db.js');
const { ensureStructureTable } = await import('../src/music/library-db/structure.js');
await settings.load();
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

const fold = (ms: number, share = 0.4): BeatOffset => ({ offsetSec: ms / 1000, share, beats: 16 });
const near = (got: number, want: number, tol: number, what = '') => assert.ok(Math.abs(got - want) <= tol, `${what} ${got} vs ${want}`);

// ─── The robust rule ────────────────────────────────────────────────────────

test('robust: the median of the clear on-beat folds, outliers dropped', () => {
  const r = P.robustPhase([fold(-27.8), fold(-27.9), fold(-26.0), fold(-57, 0.5), null]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.offsetSec, -0.0278);
  assert.equal(r.kept, 3);
  assert.equal(r.subs, 5);
  near(r.spreadSec, 0.0019, 1e-9);
});

test('robust: a fold under the share floor or off the beat is not kept; 16th hats are refused', () => {
  // Three clear folds at the share floor and one just under it.
  const at = P.robustPhase([fold(-10, P.SUB_MIN_SHARE), fold(-11, 0.2), fold(-30, 0.19)]);
  assert.ok(at.ok && at.kept === 2 && at.offsetSec === -0.0105, JSON.stringify(at));
  // 16th-note hats a quarter beat early at 128 BPM (-117 ms) are no on-beat
  // point, however clear.
  const sixteenths = P.robustPhase([fold(-117.2, 0.9), fold(-117.0, 0.9), fold(-116.8, 0.9), fold(-117.1, 0.9)]);
  assert.deepEqual(sixteenths, { ok: false, why: 'no clear on-beat percussion', subs: 4 });
  // 60 ms is on the beat, 60.1 is not.
  assert.ok(P.robustPhase([fold(60), fold(59)]).ok);
  assert.equal(P.robustPhase([fold(60.1), fold(-60.1), fold(10)]).ok, false);
});

test('robust: two needed, no pair 10 ms apart, a spread over 8 ms', () => {
  assert.deepEqual(P.robustPhase([fold(-20)]), { ok: false, why: 'too few beats', subs: 1 });
  assert.deepEqual(P.robustPhase([fold(-20), null, fold(5, 0.1)]), { ok: false, why: 'no clear on-beat percussion', subs: 3 });
  // Median -5: -20 and +10 both drop, one value left.
  assert.equal(P.robustPhase([fold(-20), fold(-5), fold(10)]).ok, false);
  // All within 10 of the median but 9 ms apart.
  const wide = P.robustPhase([fold(-14), fold(-10), fold(-5)]);
  assert.deepEqual(wide, { ok: false, why: 'windows disagree', subs: 3 });
  const tight = P.robustPhase([fold(-14), fold(-10), fold(-6)]);
  assert.ok(tight.ok && tight.offsetSec === -0.01, JSON.stringify(tight));
});

// ─── Measured from audio ────────────────────────────────────────────────────

// Treble percussion: a 6 ms noise burst with a 1 ms attack at each time.
function hats(times: number[], lengthSec: number, noise = 800): Int16Array {
  const pcm = new Float64Array(Math.round(lengthSec * PHASE_SR));
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31 - 0.5; };
  for (const at of times) {
    const i0 = Math.round(at * PHASE_SR);
    for (let i = 0; i < 0.006 * PHASE_SR; i++) {
      const t = i / PHASE_SR;
      if (i0 + i >= 0 && i0 + i < pcm.length) pcm[i0 + i] += 20000 * Math.min(1, t / 0.001) * Math.exp(-t / 0.002) * rnd();
    }
  }
  return Int16Array.from(pcm, (x) => Math.max(-32768, Math.min(32767, Math.round(x + noise * rnd()))));
}

test('measured: a grid a hair off the music smears the 64-beat fold, the 16-beat folds still read it', () => {
  // The music's beat every 0.5 s with its hats 30 ms early; the grid's period
  // 0.02 % long, so the grid walks 6 ms through 64 beats.
  const music = Array.from({ length: 70 }, (_, k) => 2 + k * 0.5);
  const pcm = hats(music.map((b) => b - 0.03), 40);
  const grid = Array.from({ length: 64 }, (_, k) => 2 + k * 0.5 * 1.0002);
  const whole = beatOffset(pcm, PHASE_SR, 0, grid)!;
  assert.ok(whole.share < PEAK_MIN_SHARE, `the live fold's share ${whole.share}`);
  const subs = M.slicedSubWindowOffsets(pcm, 0, grid);
  assert.equal(subs.length, 4);
  // Each slice folds exactly as the whole decode would.
  for (let q = 0; q < 4; q++) assert.deepEqual(subs[q], beatOffset(pcm, PHASE_SR, 0, grid.slice(q * 16, q * 16 + 16)));
  const r = P.robustPhase(subs);
  assert.ok(r.ok, JSON.stringify({ r, subs }));
  near(r.offsetSec * 1000, -30 - 3, 2.5, 'offset');
});

test('measured: 16th hats only (a quarter beat early at 128 BPM) are left unmeasured', () => {
  const p = 60 / 128;
  const grid = Array.from({ length: 64 }, (_, k) => 2 + k * p);
  const pcm = hats(grid.map((b) => b - p / 4), 40);
  const subs = M.slicedSubWindowOffsets(pcm, 0, grid);
  assert.ok(subs.every((o) => o && Math.abs(o.offsetSec + p / 4) < 0.002), JSON.stringify(subs));
  assert.deepEqual(P.robustPhase(subs), { ok: false, why: 'no clear on-beat percussion', subs: 4 });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

function wav(path: string, pcm: Int16Array, sr: number) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(b, 44);
  writeFileSync(path, b);
}

// A structure of `bars` 4-beat bars of `barSec` from `startSec`, full (hard
// kick) on bars first..last.
function bars(startSec: number, barSec: number, n: number, first: number, last: number) {
  const full = (i: number) => i + 1 >= first && i + 1 <= last;
  const arr = (on: number, off: number) => Array.from({ length: n }, (_, i) => (full(i) ? on : off));
  return {
    runs: [[Math.round(startSec * 1000), Math.round(barSec * 1e6), n]] as Array<[number, number, number]>,
    kick: arr(0, -20), kicks: arr(4, 0), bass: arr(0, -30), mid: arr(0, -20), high: arr(-6, -20), level: arr(0, -20), melody: arr(10, 10),
  };
}

test('measured from a file: one decode per end, head and tail apart', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  // 120 bars of 2 s from 1 s; first hard kick bar 21, last bar 100. Hats 12 ms
  // late up to bar 69, 25 ms early from bar 70 on.
  // The grid off the sample lattice (37 µs), as a real one is.
  const beats = Array.from({ length: 480 }, (_, k) => 1.000037 + k * 0.5);
  const pcm = hats(beats.map((b) => (b < 1 + 69 * 2 ? b + 0.012 : b - 0.025)), 245);
  const file = join(stateDir, 'hats.wav');
  wav(file, pcm, 44100 / 2);
  const st = bars(1, 2, 120, 21, 100);
  const { structurePoints } = await import('../src/music/structure-policy.js');
  const m = await M.measureStoredPhase({
    source: file, segments: [{ anchorMs: 1000.037, periodUs: 500_000, beats: 480, downbeatMs: 1000.037 }],
    points: structurePoints(st), runs: st.runs,
  });
  assert.equal(m.reason, 'ok');
  // Each end's decode folds exactly as the whole file's decode does.
  const { decodeHighBand } = await import('../src/music/percussion-phase.js');
  const whole = (await decodeHighBand(file, 0, 246, 60_000)).pcm!;
  const windows = P.phaseWindowsOf(structurePoints(st), st.runs);
  const beatsAll = P.gridBeats([{ anchorMs: 1000.037, periodUs: 500_000, beats: 480, downbeatMs: 1000.037 }]);
  for (const k of P.WINDOW_NAMES) {
    const wb = P.windowBeats(beatsAll, windows[k]!);
    assert.deepEqual(m.phase![k], P.storedWindowOf(windows[k]!, P.robustPhase(M.slicedSubWindowOffsets(whole, 0, wb))), k);
  }
  assert.deepEqual(Object.keys(m.phase!), ['v', 'entry', 'open', 'exit'], 'no end window measured');
  const want = { entry: [12, 9, 41, 4], open: [12, 1, 33, 4], exit: [-25, 169, 233, 8] } as const;
  for (const [k, [ms, from, to, subs]] of Object.entries(want)) {
    const w = m.phase![k as keyof typeof want]!;
    assert.ok('offsetMs' in w, `${k}: ${JSON.stringify(w)}`);
    near(w.offsetMs, ms, 1.5, k);
    assert.deepEqual([w.fromSec, w.toSec, w.subs], [from, to, subs], k);
  }
});

// ─── Windows, storage, invalidation ─────────────────────────────────────────

test('windows: 16 bars before the first hard kick, the first 16, 16 up to and after the last kick; never the last 16', async () => {
  const { structurePoints } = await import('../src/music/structure-policy.js');
  const st = bars(0.5, 2, 150, 65, 100);
  const w = P.phaseWindowsOf(structurePoints(st), st.runs);
  assert.deepEqual(w, {
    entry: { fromBar: 49, toBar: 64, fromSec: 96.5, toSec: 128.5 },
    open: { fromBar: 1, toBar: 16, fromSec: 0.5, toSec: 32.5 },
    exit: { fromBar: 85, toBar: 116, fromSec: 168.5, toSec: 232.5 },
  });
  // A kick on bar 3 has two bars before it; a last kick near the end is cut at the last bar.
  const short = bars(0.5, 2, 110, 3, 100);
  const s = P.phaseWindowsOf(structurePoints(short), short.runs);
  assert.deepEqual([s.entry!.fromBar, s.entry!.toBar, s.exit!.fromBar, s.exit!.toBar], [1, 2, 85, 110]);
  const fromOne = bars(0.5, 2, 110, 1, 100);
  assert.equal(P.phaseWindowsOf(structurePoints(fromOne), fromOne.runs).entry, null, 'no bar before a kick on bar 1');
  const tiny = bars(0.5, 2, 10, 1, 10);
  assert.equal(P.phaseWindowsOf(structurePoints(tiny), tiny.runs).open!.toBar, 10);
  assert.deepEqual(P.TAIL_WINDOWS, ['exit']);
});

test('in use: half the overlap beats inside a measured window of that end, the one holding most', () => {
  const w = (fromSec: number, toSec: number, offsetMs: number) => ({ fromSec, toSec, offsetMs, spreadMs: 2, kept: 4, subs: 4 });
  const beats = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k * 0.5);
  assert.equal(P.windowCover(w(100, 132, -20), beats(116, 32)), 1, 'the last 8 bars of the window');
  assert.equal(P.windowCover(w(100, 132, -20), beats(116, 64)), 33 / 64, 'half inside of 64 (a beat on the bar line counts)');
  assert.equal(P.windowCover(w(100, 132, -20), beats(124, 64)), 17 / 64, 'a quarter inside');
  assert.equal(P.windowCover(null, beats(116, 32)), 0);
  // A row measured while the end window existed: its end is never read.
  const phase = { v: 1, entry: w(100, 132, -20), open: w(0.5, 32.5, -8), exit: w(200, 264, 4), end: w(280, 312, -30) };
  assert.deepEqual(P.storedOffsetFor(phase, 'head', beats(116, 32)), { offsetSec: -0.02, window: 'entry' });
  assert.deepEqual(P.storedOffsetFor(phase, 'head', beats(2, 64)), { offsetSec: -0.008, window: 'open' });
  assert.equal(P.storedOffsetFor(phase, 'head', beats(60, 32)), null, 'between the two');
  assert.deepEqual(P.storedOffsetFor(phase, 'tail', beats(240, 32)), { offsetSec: 0.004, window: 'exit' });
  assert.equal(P.storedOffsetFor(phase, 'tail', beats(290, 32)), null, 'a measured end window is never read');
  assert.equal(P.storedOffsetFor(phase, 'tail', beats(116, 32)), null, 'a head window is never read for a tail');
  // Two measured windows both holding the beats: the one holding most.
  const both = { ...phase, open: w(90, 140, -9) };
  assert.deepEqual(P.storedOffsetFor(both, 'head', beats(112, 64)), { offsetSec: -0.009, window: 'open' });
});

test('stored: parsed strictly; read only on the structure and grid line it was measured on', () => {
  const phase = {
    v: 1, entry: { fromSec: 1, toSec: 33, offsetMs: -12.5, spreadMs: 1.2, kept: 4, subs: 4 }, open: null,
    exit: { fromSec: 200, toSec: 264, why: 'windows disagree', subs: 8 },
  };
  const json = JSON.stringify(phase);
  assert.deepEqual(P.parseStoredPhase(json), phase);
  assert.equal(P.parseStoredPhase(JSON.stringify({ ...phase, v: 2 })), null, 'another version');
  assert.equal(P.parseStoredPhase('{'), null);
  assert.deepEqual(P.parseStoredPhase(JSON.stringify({ v: 1, entry: { ...phase.entry, offsetMs: 75 } })),
    { v: 1, entry: null, open: null, exit: null }, 'off the beat');
  const old = { ...phase, end: { fromSec: 280, toSec: 312, offsetMs: -30, spreadMs: 1, kept: 4, subs: 4 } };
  assert.deepEqual(P.parseStoredPhase(JSON.stringify(old)), phase, 'a row stored with an end window parses, the end dropped');
  const row = { json, gridAt: 'G1#k2', structureAt: 'S1' };
  const now = { line: 'G1#k2', gridAt: 'G1#k2', measuredAt: 'S1' };
  assert.deepEqual(P.storedPhaseOf(row, now), phase);
  assert.equal(P.storedPhaseOf(row, { ...now, line: 'G2#k2', gridAt: 'G2#k2' }), null, 'a re-measured grid');
  assert.equal(P.storedPhaseOf(row, { ...now, line: 'G1' }), null, 'the kick line revoked');
  assert.equal(P.storedPhaseOf(row, { ...now, measuredAt: 'S2' }), null, 'a re-measured structure');
  assert.equal(P.storedPhaseOf(row, { ...now, gridAt: 'G1' }), null, 'a structure on another line than the planner reads');
  assert.equal(P.storedPhaseOf(row, { ...now, line: null }), null, 'bars not trusted');
  assert.equal(P.storedPhaseOf(null, now), null);
});

test('db: the columns are added by name to an existing table, rows kept', () => {
  const d = new Database(':memory:');
  d.exec(`CREATE TABLE track_structure (track_id TEXT PRIMARY KEY, status TEXT NOT NULL, version INTEGER NOT NULL, reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, measured_at TEXT NOT NULL, grid_at TEXT, bars_json TEXT) WITHOUT ROWID`);
  d.prepare(`INSERT INTO track_structure VALUES ('t', 'ok', 1, NULL, 0, 'S1', 'G1', '{}')`).run();
  ensureStructureTable(d);
  ensureStructureTable(d);
  const cols = (d.prepare('PRAGMA table_info(track_structure)').all() as Array<{ name: string }>).map((c) => c.name);
  for (const c of ['perc_json', 'perc_grid_at', 'perc_structure_at', 'perc_measured_at']) assert.ok(cols.includes(c), c);
  assert.deepEqual(d.prepare('SELECT measured_at, perc_json FROM track_structure').get(), { measured_at: 'S1', perc_json: null });
  d.close();
});

test('db: written only on the structure it was measured on, read back, moved with the id', () => {
  db.upsertTrackMeta('pp-a', { title: 'pp-a', artist: 'A', album: 'x', duration: 300 } as never);
  db.writeGrid('pp-a', {
    version: 1, engine: 'beat_this', model: 'final0', bpm: 120, beatsPerBar: 4,
    segments: [{ anchorMs: 500, periodUs: 500_000, beats: 580, downbeatMs: 500 }],
    coverage: 0.97, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.99, decodedMs: 300_000,
  } as never);
  const gridAt = db.getGrid('pp-a')!.measuredAt;
  db.writeStructure('pp-a', { version: 1, decodedMs: null, bars: bars(0.5, 2, 140, 21, 100) }, gridAt, 'S1');
  assert.equal(db.writeStoredPhase('pp-a', '{"v":1}', gridAt, 'S0'), false, 'another structure');
  assert.equal(db.writeStoredPhase('pp-a', '{"v":1}', 'other', 'S1'), false, 'another grid line');
  assert.equal(db.writeStoredPhase('pp-a', '{"v":1}', gridAt, 'S1', 'T1'), true);
  assert.deepEqual(db.getStoredPhaseRow('pp-a'), { json: '{"v":1}', gridAt, structureAt: 'S1', measuredAt: 'T1' });
  // A re-measured structure keeps the old columns, which no longer match it.
  db.writeStructure('pp-a', { version: 1, decodedMs: null, bars: bars(0.5, 2, 140, 21, 100) }, gridAt, 'S2');
  assert.equal(db.getStoredPhaseRow('pp-a')!.structureAt, 'S1');
  const d = db.requireDb();
  db.moveStructureRow(d, 'pp-a', 'pp-b');
  assert.deepEqual(db.getStoredPhaseRow('pp-b'), { json: '{"v":1}', gridAt, structureAt: 'S1', measuredAt: 'T1' });
  assert.equal(db.getStoredPhaseRow('pp-a'), null);
});

// ─── The CLI ────────────────────────────────────────────────────────────────

test('cli: args; a listed id outside the set is reported; a dry run measures nothing; a run stores, then the track is current', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const cli = await import('../src/music/percussion-phase-cli.js');
  assert.deepEqual(cli.parsePercPhaseArgs(['--dry-run', '--ids', 'f', '--jobs', '3']), { dryRun: true, force: false, jobs: 3, limit: null, idsFile: 'f' });
  assert.throws(() => cli.parsePercPhaseArgs(['--jobs', '0']), /positive whole number/);
  db.upsertTrackMeta('pp-cli', { title: 'pp-cli', artist: 'A', album: 'x', duration: 245 } as never);
  db.writeGrid('pp-cli', {
    version: 1, engine: 'beat_this', model: 'final0', bpm: 120, beatsPerBar: 4,
    segments: [{ anchorMs: 1000, periodUs: 500_000, beats: 480, downbeatMs: 1000 }],
    coverage: 0.97, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.99, decodedMs: 245_000,
  } as never);
  db.writeStructure('pp-cli', { version: 1, decodedMs: null, bars: bars(1, 2, 120, 21, 100) }, db.getGrid('pp-cli')!.measuredAt, 'SC1');
  const file = join(stateDir, 'cli.wav');
  wav(file, hats(Array.from({ length: 480 }, (_, k) => 1 + k * 0.5 - 0.02), 245), 22050);
  const ids = join(stateDir, 'ids.txt');
  writeFileSync(ids, 'pp-cli\n# a comment\nnot-a-track\n');
  const report = join(stateDir, 'r.csv');
  const quiet = () => {};
  const dry = await cli.runPercPhase({ ...cli.parsePercPhaseArgs(['--dry-run', '--ids', ids, '--report', report]), sourceOf: () => file }, quiet);
  assert.deepEqual(dry.counts, { 'out: no grid': 1, 'would measure': 1 });
  assert.equal(db.getStoredPhaseRow('pp-cli')!.json, null, 'a dry run writes nothing');
  const run = await cli.runPercPhase({ ...cli.parsePercPhaseArgs(['--ids', ids, '--report', report]), sourceOf: () => file }, quiet);
  assert.deepEqual(run.counts, { 'out: no grid': 1, 'measured head and tail': 1 });
  const csv = readFileSync(report, 'utf8').trim().split('\n');
  assert.equal(csv[0], cli.REPORT_COLUMNS.join(','));
  assert.match(csv.find((l) => l.startsWith('pp-cli'))!, /^pp-cli,A,pp-cli,measured head and tail,-(19|20)(\.\d)?,/);
  const again = await cli.runPercPhase({ ...cli.parsePercPhaseArgs(['--ids', ids]), sourceOf: () => file }, quiet);
  assert.deepEqual(again.counts, { 'out: no grid': 1, current: 1 });
  const forced = await cli.runPercPhase({ ...cli.parsePercPhaseArgs(['--ids', ids, '--force']), sourceOf: () => file }, quiet);
  assert.equal(forced.counts['measured head and tail'], 1);
  // A re-measured structure makes it due again.
  db.writeStructure('pp-cli', { version: 1, decodedMs: null, bars: bars(1, 2, 120, 21, 100) }, db.getGrid('pp-cli')!.measuredAt, 'SC2');
  const due = await cli.runPercPhase({ ...cli.parsePercPhaseArgs(['--dry-run', '--ids', ids]), sourceOf: () => file }, quiet);
  assert.equal(due.counts['would measure'], 1);
});

// ─── The seam's choice ──────────────────────────────────────────────────────

const beats = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k * 0.5);
const stored = (entry: number | null, exit: number | null) => ({
  v: 1, open: null,
  entry: entry == null ? null : { fromSec: 10, toSec: 42, offsetMs: entry, spreadMs: 1, kept: 4, subs: 4 },
  exit: exit == null ? null : { fromSec: 200, toSec: 264, offsetMs: exit, spreadMs: 1, kept: 8, subs: 8 },
});
const seam = (over: Partial<Parameters<typeof P.seamPhaseOf>[0]> = {}) => P.seamPhaseOf({
  live: { ok: false, reason: 'no clear on-beat percussion in the outgoing track' },
  a: stored(null, -28), b: stored(3, null), aBeats: beats(230, 33), bBeats: beats(26, 33), r: 1.00005, ...over,
});

test('seam: a live correction that passed its gate is kept as it is', () => {
  assert.deepEqual(seam({ live: { ok: true, lateSec: -0.0017, cueShiftSec: -0.0017 } }), { source: 'live', lateSec: -0.0017, cueShiftSec: -0.0017 });
});

test('seam: where the live check refused or never ran, the stored tail and head decide', () => {
  const v = seam();
  assert.equal(v.source, 'stored');
  if (v.source !== 'stored') return;
  assert.deepEqual(v.windows, ['exit', 'entry']);
  near(v.lateSec, 0.003 / 1.00005 + 0.028, 1e-6);
  near(v.cueShiftSec, v.lateSec * 1.00005, 1e-6);
  assert.equal(seam({ live: null }).source, 'stored', 'no time to measure');
  // A ramping outgoing reads its offset at its closing tempo.
  const split = seam({ r: 0.98, q: 1.02 });
  assert.ok(split.source === 'stored');
  near((split as { lateSec: number }).lateSec, 0.003 / 0.98 + 0.028 / 1.02, 1e-6);
});

test('seam: under 5 ms stays grid on grid, past 45 ms is refused, the 30 ms live cap is not the stored one', () => {
  assert.deepEqual(seam({ a: stored(null, -10), b: stored(-14.9, null), r: 1 }), { source: 'stored', lateSec: -0.0049, cueShiftSec: 0, windows: ['exit', 'entry'] });
  const at5 = seam({ a: stored(null, -10), b: stored(-15, null), r: 1 });
  assert.ok(at5.source === 'stored' && at5.cueShiftSec === -0.005, JSON.stringify(at5));
  const c34 = seam({ a: stored(null, -45), b: stored(-11, null), r: 1 });
  assert.ok(c34.source === 'stored' && c34.cueShiftSec === 0.034, JSON.stringify(c34));
  assert.deepEqual(seam({ a: stored(null, -40), b: stored(5.1, null), r: 1 }),
    { source: 'none', reason: '45 ms apart on the stored phases, past the 45 ms cap' });
});

test('seam: nothing stored, one side unmeasured, or a window the seam does not play through keeps the live outcome', () => {
  assert.deepEqual(seam({ a: null }), { source: 'none', reason: null });
  assert.deepEqual(seam({ b: stored(null, 3) }), { source: 'none', reason: null }, 'B has a tail, no head');
  const unmeasured = { v: 1, entry: { fromSec: 10, toSec: 42, why: 'windows disagree', subs: 4 }, open: null, exit: null };
  assert.deepEqual(seam({ b: unmeasured }), { source: 'none', reason: null });
  assert.deepEqual(seam({ bBeats: beats(60, 33) }), { source: 'none', reason: null }, 'B enters past its head window');
  assert.deepEqual(seam({ aBeats: beats(280, 33) }), { source: 'none', reason: null }, 'A leaves past its tail window');
});

test('seam: an outgoing side leaving through its last bars (the dropped end window) falls back as an unmeasured one', () => {
  // A's old row: its exit window ends at 264 s, its end window (measured, 8 ms
  // from the exit) holds the overlap at 290 s.
  const endRow = (row: ReturnType<typeof stored>) => JSON.stringify({ ...row, end: { fromSec: 280, toSec: 312, offsetMs: -20, spreadMs: 1, kept: 4, subs: 4 } });
  const a = P.storedPhaseOf({ json: endRow(stored(null, -28)), gridAt: 'G', structureAt: 'S' }, { line: 'G', gridAt: 'G', measuredAt: 'S' });
  assert.ok(a && !('end' in a));
  const refused = { ok: false as const, reason: 'no clear on-beat percussion in the outgoing track' };
  assert.deepEqual(seam({ a, aBeats: beats(290, 33), live: refused }), { source: 'none', reason: null }, 'live refused: grid on grid, as aired');
  assert.deepEqual(seam({ a, aBeats: beats(290, 33), live: null }), { source: 'none', reason: null }, 'live never ran: grid on grid');
  assert.deepEqual(seam({ a, aBeats: beats(290, 33), live: { ok: true, lateSec: 0.011, cueShiftSec: 0.011 } }),
    { source: 'live', lateSec: 0.011, cueShiftSec: 0.011 }, 'the live correction still applies');
  // The same row, leaving through its exit window: read as before.
  assert.equal(seam({ a }).source, 'stored');
});

// ─── The setting ────────────────────────────────────────────────────────────

test('the setting: default off, saved by the patch path, kept by a cold load, malformed and absent are off', async () => {
  assert.equal(settings.get().audio.percussionPhaseStored, false);
  await settings.update({ audio: { percussionPhaseStored: true } });
  assert.equal(settings.get().audio.percussionPhaseStored, true);
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.percussionPhaseStored, true, 'a cold load keeps it');
  const file = join(stateDir, 'settings.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.audio.percussionPhaseStored = 'yes';
  writeFileSync(file, JSON.stringify(saved));
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.percussionPhaseStored, false, 'a malformed value loads as off');
  delete saved.audio.percussionPhaseStored;
  writeFileSync(file, JSON.stringify(saved));
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.percussionPhaseStored, false, 'absent loads as off');
  await settings.update({ audio: { percussionPhaseStored: 0 } });
  assert.equal(settings.get().audio.percussionPhaseStored, false, 'the patch path reads a falsy value as off');
});
