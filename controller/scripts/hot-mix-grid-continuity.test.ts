// The phrase mix's main grid line through a short edge segment
// (music/grid-continuity-policy.ts, behind `audio.phraseMainLine`, off by
// default). Pinned:
//   - the policy on hand-made grids: the outgoing reach (one bar past the main
//     segment's last beat with nothing after it; through ONE short last
//     segment whatever its phase; never through a long one, two of them, a
//     real tempo change, a wide gap, or from a short main segment), and the
//     incoming main line lent back over a short first segment (on the main
//     line's downbeat within the window's match, its punch where the overlap
//     ends; never half a beat off, past a beatless gap, or without a punch);
//   - the 18 phrase windows refused 'grid-unsteady' on air 7-9 Dec, replayed
//     from the planner's real inputs (fixtures/hot-mix-grid-unsteady.json,
//     titles only): without the switch each is refused with the sentence it
//     aired with; with it, 14 plan where the replay said and 4 stay refused
//     with the same sentence;
//   - the controls, phrase windows the planner placed that week (every one
//     with a split grid on either side and a tenth of the rest): the same plan
//     to the last digit with the switch on as off, so no seam planned before
//     moves;
//   - the searched beat mix (no window) never reads the switch;
//   - the setting: default off, saved through POST /settings' patch path, kept
//     by a cold load, a malformed stored value loads as off.
// Run: `npm test -- hot-mix-grid-continuity`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';
import type { SeamInput } from '../src/music/hot-mix-seam.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-grid-continuity-'));
process.env.STATE_DIR = stateDir;
const C = await import('../src/music/grid-continuity-policy.js');
const H = await import('../src/music/hot-mix-seam.js');
const settings = await import('../src/settings.js');
const store = await import('../src/settings/store.js');
await settings.load();

after(async () => {
  await removeTempDir(stateDir);
});

type Seg = { anchorMs: number; periodUs: number; beats: number; downbeatMs: number | null };
const seg = (startSec: number, bpm: number, beats: number, downbeatSec: number | null = startSec): Seg =>
  ({ anchorMs: startSec * 1000, periodUs: Math.round(60e6 / bpm), beats, downbeatMs: downbeatSec == null ? null : downbeatSec * 1000 });
const endOf = (s: Seg) => s.anchorMs / 1000 + ((s.beats - 1) * s.periodUs) / 1e6;
const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

// ─── The policy ─────────────────────────────────────────────────────────────

test('outgoing: one bar past the main segment\'s last beat when nothing follows it', () => {
  const main = seg(0.5, 120, 600);
  const reach = C.outgoingMainLineEndSec([main], main, 4);
  assert.ok(reach != null && close(reach, endOf(main) + 2), `${reach}`);
});

test('outgoing: through one short last segment, whatever its phase', () => {
  const main = seg(0.5, 120, 600);
  for (const off of [0, 0.03, 0.25, 0.75]) {
    const edge = seg(endOf(main) + off + 0.5, 120, 60);
    const reach = C.outgoingMainLineEndSec([main, edge], main, 4);
    assert.ok(reach != null && close(reach, endOf(edge) + 2), `offset ${off}: ${reach}`);
  }
});

test('outgoing: never through a long segment, two of them, a tempo change, a wide gap, or from a short main one', () => {
  const main = seg(0.5, 120, 600);
  const after = endOf(main) + 0.5;
  assert.equal(C.outgoingMainLineEndSec([main, seg(after, 120, 151)], main, 4), null, 'over a quarter of the main one');
  assert.equal(C.outgoingMainLineEndSec([main, seg(after, 120, 20), seg(after + 12, 120, 20)], main, 4), null, 'two later segments');
  // +0.5 % over ~32 s drifts ~160 ms: a real tempo change, not a re-lock.
  assert.equal(C.outgoingMainLineEndSec([main, seg(after, 120.6, 60)], main, 4), null, 'tempo drift');
  assert.ok(C.outgoingMainLineEndSec([main, seg(after, 120.02, 60)], main, 4) != null, 'a drift within 20 ms passes');
  assert.equal(C.outgoingMainLineEndSec([main, seg(endOf(main) + 4.5, 120, 60)], main, 4), null, 'a gap over two bars');
  const short = seg(0.5, 120, 100);
  assert.equal(C.outgoingMainLineEndSec([short], short, 4), null, 'a main segment under 128 beats');
});

test('incoming: the main line lent back over a short first segment, its punch on the overlap\'s end', () => {
  // Siren's shape: 31 beats at 125.13, then the main segment at 125.
  const edge = seg(1.0, 125.13, 31);
  const main = seg(15.9, 125, 739, 16.38);
  const p = 0.48;
  const entry = 16.38 - 32 * p; // 8 bars before the main segment's first downbeat
  const lent = C.incomingMainLineSegment([edge, main], 4, { bEntrySec: entry + 0.02, bPunchSec: entry + 64 * p }, 64, H.WINDOW_MATCH_SEC);
  assert.ok(lent, 'lent');
  assert.ok(close(lent!.anchorMs / 1000, entry, 1e-6) && lent!.downbeatMs === lent!.anchorMs);
  assert.equal(lent!.periodUs, main.periodUs);
  assert.ok(close(endOf(lent!), endOf(main), 1e-3), 'the lent segment ends where the main one does');
});

test('incoming: never half a beat off, past a beatless gap, without a punch, or with the punch elsewhere', () => {
  const edge = seg(3.0, 123, 25);
  const main = seg(16.6, 123, 432);
  const p = 60 / 123;
  const db = 16.6 - 8 * p;
  const ok = { bEntrySec: db, bPunchSec: db + 64 * p };
  assert.ok(C.incomingMainLineSegment([edge, main], 4, ok, 64, H.WINDOW_MATCH_SEC), 'the shape itself is accepted');
  assert.equal(C.incomingMainLineSegment([edge, main], 4, { ...ok, bEntrySec: db - p / 2 }, 64, H.WINDOW_MATCH_SEC), null, 'half a beat off');
  assert.equal(C.incomingMainLineSegment([edge, main], 4, { bEntrySec: db }, 64, H.WINDOW_MATCH_SEC), null, 'no punch');
  assert.equal(C.incomingMainLineSegment([edge, main], 4, { ...ok, bPunchSec: ok.bPunchSec + 2 }, 64, H.WINDOW_MATCH_SEC), null, 'punch elsewhere');
  const far = seg(40, 123, 432);
  const fdb = 40 - 40 * p;
  assert.equal(C.incomingMainLineSegment([seg(3.0, 123, 25), far], 4, { bEntrySec: fdb, bPunchSec: fdb + 64 * p }, 64, H.WINDOW_MATCH_SEC), null, 'a gap over two bars');
});

// ─── The aired cases and the controls ───────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(readFileSync(join(here, 'fixtures', 'hot-mix-grid-unsteady.json'), 'utf8'));
type Fx = {
  pair: string; stepPct: number; bars: number; window: { aStartSec: number; bEntrySec: number; bPunchSec: number };
  a: SeamInput['a']; b: SeamInput['b']; oldReason?: string; mainLine?: { reason?: string; outCueSec?: number; inCueSec?: number; leadSec?: number };
  plan?: { outCueSec: number; inCueSec: number; leadSec: number };
};
const inputOf = (x: Fx, mainLine?: boolean) => ({
  stepPct: x.stepPct, overlapBeats: x.bars * 4, window: x.window, a: x.a, b: x.b, ...(mainLine === undefined ? {} : { mainLine }),
});

test('the 18 grid-unsteady phrase windows of 7-9 Dec: refused as aired without the switch, 14 placed with it', () => {
  assert.equal(FIX.cases.length, 18);
  let placed = 0;
  for (const x of FIX.cases as Fx[]) {
    const before = H.planHotMixSeam(inputOf(x));
    assert.deepEqual(before, { ok: false, reason: x.oldReason }, x.pair);
    assert.deepEqual(H.planHotMixSeam(inputOf(x, false)), before, `${x.pair}: switched off is absent`);
    const v = H.planHotMixSeam(inputOf(x, true));
    if (x.mainLine!.reason) {
      assert.deepEqual(v, { ok: false, reason: x.mainLine!.reason }, `${x.pair} stays refused, same sentence`);
      continue;
    }
    placed++;
    assert.ok(v.ok, `${x.pair}: ${!v.ok && v.reason}`);
    if (!v.ok) continue;
    assert.ok(close(v.plan.outCueSec, x.mainLine!.outCueSec!, 1e-3), `${x.pair} cut ${v.plan.outCueSec}`);
    assert.ok(close(v.plan.inCueSec, x.mainLine!.inCueSec!, 1e-3), `${x.pair} cue-in ${v.plan.inCueSec}`);
    assert.ok(close(v.plan.leadSec, x.mainLine!.leadSec!, 1e-3), `${x.pair} lead ${v.plan.leadSec}`);
    // Still the window's own downbeats, and the kick where A is cut.
    assert.ok(Math.abs(v.plan.inCueSec - x.window.bEntrySec) <= H.WINDOW_MATCH_SEC + 1e-6, `${x.pair} entry`);
    assert.equal(v.plan.bPunchSec, v.plan.leadSec);
  }
  assert.equal(placed, 14);
});

test('the controls: every phrase window placed without the switch is placed the same with it', () => {
  assert.ok(FIX.controls.length >= 80);
  for (const x of FIX.controls as Fx[]) {
    const off = H.planHotMixSeam(inputOf(x));
    assert.ok(off.ok, x.pair);
    if (!off.ok) continue;
    assert.ok(close(off.plan.outCueSec, x.plan!.outCueSec, 1e-3) && close(off.plan.inCueSec, x.plan!.inCueSec, 1e-3), `${x.pair}: the fixture is the planner's`);
    assert.deepEqual(H.planHotMixSeam(inputOf(x, true)), off, x.pair);
  }
});

test('the searched beat mix never reads the switch', () => {
  for (const x of [...FIX.cases, ...FIX.controls] as Fx[]) {
    const plain = { stepPct: x.stepPct, overlapBeats: x.bars * 4, a: x.a, b: x.b };
    assert.deepEqual(H.planHotMixSeam({ ...plain, mainLine: true }), H.planHotMixSeam(plain), x.pair);
  }
});

// ─── The setting ────────────────────────────────────────────────────────────

test('the setting: default off, saved by the patch path, kept by a cold load, malformed is off', async () => {
  assert.equal(settings.get().audio.phraseMainLine, false);
  await settings.update({ audio: { phraseMainLine: true } });
  assert.equal(settings.get().audio.phraseMainLine, true);
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.phraseMainLine, true, 'a cold load keeps it');
  const file = join(stateDir, 'settings.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.audio.phraseMainLine = 'yes';
  writeFileSync(file, JSON.stringify(stored));
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.phraseMainLine, false, 'a malformed value loads as off');
  delete stored.audio.phraseMainLine;
  writeFileSync(file, JSON.stringify(stored));
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.phraseMainLine, false, 'absent loads as off');
});
