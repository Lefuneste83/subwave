// The queue side of the stored percussion phase (audio.percussionPhaseStored):
// queue.planHotMixSeam reads each side's stored phase only on the structure
// the phrase mix reads, moves B's cue-in by it only where the live check
// refused or never ran (here: no time to measure), and names the source in
// the seam's booth line. Off, the seam is byte-identical with or without
// stored rows. percussion-phase-stored.test.ts drives the policy.
// Run: `npm test -- percussion-phase-stored`.
import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-perc-phase-stored-drain-'));
process.env.STATE_DIR = stateDir;

const settings = await import('../src/settings.js');
const db = await import('../src/music/library-db.js');
const { queue } = await import('../src/broadcast/queue.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

function track(id: string, bpm: number, anchorMs: number) {
  db.upsertTrackMeta(id, { title: id, artist: 'A', album: id, duration: 300 } as never);
  db.writeGrid(id, {
    version: 1, engine: 'beat_this', model: 'final0', bpm, beatsPerBar: 4,
    segments: [{ anchorMs, periodUs: Math.round(60e6 / bpm), beats: 600, downbeatMs: anchorMs }],
    coverage: 0.97, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.99, decodedMs: 300_000,
  } as never);
  return { id, title: id, artist: 'A', album: id, duration: 300 };
}
const A = track('pp-out-120', 120, 500);
const B = track('pp-in-123', 123, 200);

// `bars` four-beat bars of `barUs` from `startMs`, full on bars first..last.
function structure(id: string, startMs: number, barUs: number, bars: number, first: number, last: number, at: string) {
  const full = (i: number) => i + 1 >= first && i + 1 <= last;
  const arr = (on: number, off: number) => Array.from({ length: bars }, (_, i) => (full(i) ? on : off));
  db.writeStructure(id, {
    version: 1, decodedMs: null,
    bars: { runs: [[startMs, barUs, bars]], kick: arr(0, -20), kicks: arr(4, 0), bass: arr(0, -30), mid: arr(0, -20), high: arr(-6, -20), level: arr(0, -20), melody: arr(10, 10) },
  }, db.getGrid(id)!.measuredAt, at);
}
const B_BAR_US = 4 * Math.round(60e6 / 123);
// A: last hard kick bar 100 (its tail window bars 85-116, 168.5-232.5 s); B:
// first hard kick bar 65 (its head window bars 49-64).
structure(A.id, 500, 2_000_000, 150, 20, 100, 'SA1');
structure(B.id, 200, B_BAR_US, 150, 65, 140, 'SB1');

// `end` writes a row as stored before that window was dropped: A's tail
// measured only there, over the same seconds as its exit.
function storePhase(id: string, which: 'entry' | 'exit' | 'end', offsetMs: number) {
  const st = db.getStructure(id)!;
  const w = which === 'entry'
    ? { fromSec: (200 + 48 * B_BAR_US / 1000) / 1000, toSec: (200 + 64 * B_BAR_US / 1000) / 1000 }
    : { fromSec: 168.5, toSec: 232.5 };
  const phase = { v: 1, entry: null, open: null, exit: null, [which]: { ...w, offsetMs, spreadMs: 1, kept: 4, subs: 4 } };
  assert.ok(db.writeStoredPhase(id, JSON.stringify(phase), st.gridAt!, st.measuredAt));
}

async function onAir(stored: boolean | undefined) {
  await settings.load();
  const personaId = settings.get().personas[0].id;
  const week: Record<number, (string | null)[]> = {};
  for (let d = 0; d < 7; d++) week[d] = Array(24).fill('mix');
  await settings.update({
    shows: [{ id: 'mix', name: 'Late Mix', topic: 'techno', personaId, hotMix: { enabled: true, phraseMix: true } }],
    schedule: week,
    ...(stored === undefined ? {} : { audio: { percussionPhaseStored: stored } }),
  });
}

type Item = Parameters<typeof queue.planHotMixSeam>[0];
async function seam() {
  const item = { track: { ...A } } as never as Item;
  const successor = { track: { ...B } } as never as Item;
  queue.current = null;
  queue.upcoming = [item, successor];
  queue.djLog.length = 0;
  await queue.planHotMixSeam(item, successor, { trim: { cueInSec: null, cueOutSec: null }, endSecs: [300], boundaryCueSec: null });
  const line = queue.djLog.map((l) => l.message).find((m) => m.startsWith('Hot Mix seam')) ?? '';
  // The pair id is random per plan.
  const strip = (o: unknown) => JSON.parse(JSON.stringify(o, (k, v) => (k === 'id' ? undefined : v)));
  return { mixOut: strip(item.mixOut), mixIn: strip(successor.mixIn), crossSec: item.track.crossSec, line };
}

beforeEach(() => {
  queue._hotMixStretchBuilt = async () => true;
  queue._hotMixBassBuilt = async () => true;
  queue._hotMixSafeBuilt = async () => false;
  queue._hotMixPotsBuilt = async () => true;
  // No time to measure: the live check never runs (beat phase unchecked).
  queue.remainingUntilItemNeeded = () => 0;
});

let before: Awaited<ReturnType<typeof seam>>;

test('off (absent): the seam as before, stored rows or not', async () => {
  await onAir(undefined);
  before = await seam();
  assert.ok(before.mixIn, before.line);
  assert.match(before.line, /beat phase unchecked: grid on grid; phrase mix: out after bar 100 \(last hard kick\) \+8 bars, in at bar 57/);
  storePhase(A.id, 'exit', -28);
  storePhase(B.id, 'entry', 3);
  assert.deepEqual(await seam(), before, 'stored rows change nothing while the switch is absent');
  await onAir(false);
  assert.deepEqual(await seam(), before, 'nor with it off');
});

test('on: B\'s cue-in moves by the stored phases, the punch with it, and the line says so', async () => {
  await onAir(true);
  const on = await seam();
  const r = before.mixIn.tempo;
  const late = 0.003 / r + 0.028;
  assert.ok(Math.abs(on.mixIn.inCueSec - (before.mixIn.inCueSec + late * r)) < 1.5e-4, `${on.mixIn.inCueSec} vs ${before.mixIn.inCueSec}`);
  assert.ok(Math.abs(on.mixIn.punchSec - (before.mixIn.punchSec - late)) < 1.5e-4, `${on.mixIn.punchSec}`);
  assert.deepEqual(on.mixOut, before.mixOut, 'the outgoing side never moves');
  assert.equal(on.mixIn.tempo, before.mixIn.tempo);
  assert.match(on.line, /percussion \+31 ms apart on the stored phases \(exit → entry\), cue-in moved; phase source stored; phrase mix:/);
  assert.equal(on.line.replace(/cue-in [\d.]+s; percussion [^;]*; phase source stored/, '').length,
    before.line.replace(/cue-in [\d.]+s; beat phase unchecked: grid on grid/, '').length, 'nothing else in the line moves');
});

test('on: under 5 ms stays grid on grid, past 45 ms is refused, both named', async () => {
  await onAir(true);
  storePhase(A.id, 'exit', 1);
  const small = await seam();
  assert.equal(small.mixIn.inCueSec, before.mixIn.inCueSec);
  assert.match(small.line, /percussion \+2 ms apart on the stored phases \(exit → entry\), under 5 ms: grid on grid; phase source stored/);
  storePhase(A.id, 'exit', -50);
  const far = await seam();
  assert.deepEqual(far.mixIn, before.mixIn);
  assert.match(far.line, /beat phase unchecked: grid on grid; stored phase refused \(53 ms apart on the stored phases, past the 45 ms cap\); phase source none/);
  storePhase(A.id, 'exit', -28);
});

test('on: an old row whose only measured tail window is `end` leaves the seam as aired', async () => {
  await onAir(true);
  storePhase(A.id, 'end', -28);
  const old = await seam();
  assert.deepEqual(old.mixIn, before.mixIn);
  assert.deepEqual(old.mixOut, before.mixOut);
  assert.equal(old.line, before.line.replace('grid on grid;', 'grid on grid; phase source none;'));
  storePhase(A.id, 'exit', -28);
});

test('on: a structure measured again since leaves the stored phase unread', async () => {
  await onAir(true);
  structure(B.id, 200, B_BAR_US, 150, 65, 140, 'SB2');
  const after2 = await seam();
  assert.deepEqual(after2.mixIn, before.mixIn);
  assert.equal(after2.line, before.line.replace('grid on grid;', 'grid on grid; phase source none;'));
});
