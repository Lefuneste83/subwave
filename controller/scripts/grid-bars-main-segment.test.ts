// Bars study P1: a grid's bar line trusted on its main segment instead of
// whole-track coverage (music/grid-policy.ts, the main-segment case), behind
// the operator switch `audio.barsOnMainSegment` (off by default). Pinned:
//   - off (absent, false, malformed) decides exactly as before the switch,
//     checked against a verbatim copy of the old decision over a fixture table;
//   - on, a refined, low-coverage grid gets its bars when every main-segment
//     figure passes, each threshold an inclusive edge (coverage 0.6, main
//     share 0.8, residual 8 ms, steady 0.9, 4 beats a bar; 2 is never
//     rescued), a missing figure is never rescued, and the downbeat gate still
//     applies; a coverage-held grid on another metrical level stays held;
//   - barsRevoked names exactly the rescued grids while the switch is off;
//   - the setting: default off, saved through POST /settings' patch path,
//     survives a cold load, a malformed stored value loads as off, and the
//     live switches follow it;
//   - in the library: with the switch on, `grid-apply` writes the grid's beats
//     and bars for a rescued track and the structure planner wants it; switched
//     off, `grid-apply` puts the head's beats and bars back (the tempo stays the
//     grid's), the facet settles as no-bars again, and a structure measured
//     meanwhile is not read by the phrase-ready ranking.
// Run: `npm test -- grid-bars-main-segment`.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-bars-main-'));
process.env.STATE_DIR = stateDir;
const P = await import('../src/music/grid-policy.js');
const O = await import('../src/music/grid-policy-options.js');
const settings = await import('../src/settings.js');
const store = await import('../src/settings/store.js');
const db = await import('../src/music/library-db.js');
const C = await import('../src/music/grid-apply-cli.js');
const { phraseReadyTiers, clearPhraseReadyCache } = await import('../src/music/phrase-ready.js');
await settings.load();
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

type Shape = NonNullable<Parameters<typeof P.gridDecision>[0]>;

// 124 BPM, 4/4, one segment over most of a 340 s track: steady ~0.995.
const SEG = { anchorMs: 480, periodUs: 483871, beats: 700, downbeatMs: 480 };
const SPAN_MS = ((SEG.beats - 1) * SEG.periodUs) / 1000;
const HEAD = 120; // x1.033: the grid refines the head's tempo
// The G1 shape the study rescues: coverage under 0.8, a clean main body.
const g1 = (over: Partial<Shape> = {}): Shape => ({
  status: 'ok', bpm: 124, beatsPerBar: 4, segments: [SEG], decodedMs: 340_000,
  coverage: 0.7, downbeatAgreement: 0.85, mainShare: 0.9, residualMs: 6, ...over,
});
const ON = { barsOnMainSegment: true };

// The decision before the switch existed, verbatim (develop, b509f21d2).
const r2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const f2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? 'n/a' : v.toFixed(2));
function todayDecision(g: Shape | null | undefined, headBpm?: number | null) {
  const G = P.GRID_WRITE_GATE;
  if (!g || g.status !== 'ok' || g.bpm == null || !g.segments.length) {
    return { bpm: false, bars: false, steadyShare: null, held: ['no measured grid'], refined: false };
  }
  const steady = P.steadyShare(g);
  const held: string[] = [];
  const covered = (g.coverage ?? 0) >= G.minCoverage;
  const ratio = P.headRatio(g.bpm, headBpm);
  const refines = ratio != null && Math.abs(ratio - 1) <= G.refineBand + 1e-9;
  if (!covered && !refines) {
    held.push(`coverage ${r2(g.coverage)}` + (ratio != null ? `, grid ${g.bpm} vs head ${headBpm} BPM (x${f2(ratio)})` : ''));
  }
  if ((steady ?? 0) < G.minSteadyShare) held.push(`steady tempo on ${r2(steady)} of the track`);
  if (g.bpm > G.maxBpm) held.push(`${g.bpm} BPM, above ${G.maxBpm}: possibly double time`);
  const bpm = held.length === 0;
  const phased = !!g.beatsPerBar && g.segments.some((s) => s.downbeatMs != null);
  const bars = bpm && covered && phased && ((g.downbeatAgreement ?? 0) >= G.minDownbeatAgreement || P.halfbarTrusted(g));
  if (bpm && !covered) {
    held.push(`bars: coverage ${r2(g.coverage)}`);
  } else if (bpm && !bars) {
    held.push(`bars: downbeat agreement ${r2(g.downbeatAgreement)}` +
      (g.downbeatHalfbar != null
        ? `, half-bar ${f2(g.downbeatHalfbar)}, ${g.downbeatPhase === 'drop' ? `drop ${g.downbeatDropDb} dB` : 'no clear drop'}`
        : ''));
  }
  return { bpm, bars, steadyShare: steady, held, refined: bpm && !covered };
}

// A fixture table across every input the decision reads, the rescued shape
// and its near misses included.
const FIXTURES: Array<[Shape | null, number | null | undefined]> = [];
for (const coverage of [null, 0.4, 0.59, 0.6, 0.7, 0.79, 0.8, 0.97]) {
  for (const head of [undefined, null, HEAD, 62, 124]) {
    for (const over of [
      {}, { downbeatAgreement: 0.74 }, { downbeatAgreement: 0.75 }, { mainShare: 0.79 }, { mainShare: null },
      { residualMs: 8.01 }, { residualMs: null }, { beatsPerBar: 2 }, { beatsPerBar: 3 }, { decodedMs: 500_000 },
      { downbeatAgreement: 0.5, downbeatHalfbar: 0.95, downbeatPhase: 'drop' as const, downbeatDropDb: 18 },
      { downbeatAgreement: 0.5, downbeatHalfbar: 0.95, downbeatPhase: 'majority' as const, downbeatDropDb: 4 },
      { segments: [{ ...SEG, downbeatMs: null }] }, { bpm: 230 },
    ]) FIXTURES.push([g1({ coverage, ...over }), head]);
  }
}
FIXTURES.push([null, HEAD], [g1({ status: 'unmeasurable' as Shape['status'] }), HEAD], [g1({ segments: [] }), HEAD]);

test('off decides exactly as before the switch, on a fixture table', () => {
  let rescuedOn = 0;
  for (const [g, head] of FIXTURES) {
    const today = todayDecision(g, head);
    for (const opts of [undefined, {}, { barsOnMainSegment: false }, { barsOnMainSegment: 'true' as unknown as boolean }]) {
      // The Beat This tempo case has its own switch, off here.
      const { mainSegment, kick: _kick, tempoOnly, ...rest } = P.gridDecision(g, head, opts);
      assert.equal(tempoOnly, false);
      assert.deepEqual(rest, today, `off: ${JSON.stringify([g?.coverage, head, opts])}`);
      assert.equal(mainSegment, false);
    }
    // On changes nothing but the rescued rows, and only their bars and message.
    const { kick: _onKick, tempoOnly: _onTempo, ...on } = P.gridDecision(g, head, ON);
    if (on.mainSegment) {
      rescuedOn += 1;
      assert.deepEqual({ ...on, bars: false, held: today.held, mainSegment: false }, { ...today, mainSegment: false });
      assert.equal(today.bars, false);
      assert.equal(on.bars, true);
    } else {
      const { mainSegment: _m, held, ...rest } = on;
      const { held: todayHeld, ...todayRest } = today;
      assert.deepEqual(rest, todayRest, `on, not rescued: ${JSON.stringify([g?.coverage, head])}`);
      // The held message only gains the main segment's misses, or, when the
      // main segment passed, names the downbeats that held the bars instead.
      assert.equal(held.length, todayHeld.length);
      held.forEach((h, i) => assert.ok(
        h.startsWith(todayHeld[i]) || (todayHeld[i].startsWith('bars: coverage') && h.startsWith('bars: downbeat agreement')),
        `${h} vs ${todayHeld[i]}`,
      ));
    }
  }
  assert.ok(rescuedOn > 10, `some fixtures are rescued (${rescuedOn})`);
});

test('on: the G1 shape is rescued, its decision says so; off it is held as today', () => {
  const off = P.gridDecision(g1(), HEAD);
  assert.deepEqual([off.bpm, off.bars, off.refined, off.mainSegment], [true, false, true, false]);
  assert.deepEqual(off.held, ['bars: coverage 0.7']);
  const on = P.gridDecision(g1(), HEAD, ON);
  assert.deepEqual([on.bpm, on.bars, on.refined, on.mainSegment], [true, true, true, true]);
  assert.deepEqual(on.held, []);
  // A covered grid is the coverage rule's, switch or not.
  const covered = P.gridDecision(g1({ coverage: 0.9 }), HEAD, ON);
  assert.deepEqual([covered.bars, covered.mainSegment, covered.refined], [true, false, false]);
});

test('each threshold is an inclusive edge', () => {
  const bars = (over: Partial<Shape>) => P.gridDecision(g1(over), HEAD, ON).bars;
  // coverage 0.6
  assert.equal(bars({ coverage: 0.6 }), true);
  assert.equal(bars({ coverage: 0.599 }), false);
  // main share 0.8
  assert.equal(bars({ mainShare: 0.8 }), true);
  assert.equal(bars({ mainShare: 0.799 }), false);
  // residual 8 ms
  assert.equal(bars({ residualMs: 8 }), true);
  assert.equal(bars({ residualMs: 8.001 }), false);
  // steady 0.9 (the main tempo's share of the decoded file)
  const atSteady = (share: number) => Math.floor(SPAN_MS / share);
  assert.ok(P.steadyShare(g1({ decodedMs: atSteady(0.9) }))! >= 0.9);
  assert.equal(bars({ decodedMs: atSteady(0.9) }), true);
  assert.ok(P.steadyShare(g1({ decodedMs: Math.ceil(SPAN_MS / 0.899) }))! < 0.9);
  assert.equal(bars({ decodedMs: Math.ceil(SPAN_MS / 0.899) }), false);
  // 4 beats a bar; 2 (the open 1-vs-3 question) and 3 are never rescued
  assert.equal(bars({ beatsPerBar: 4 }), true);
  assert.equal(bars({ beatsPerBar: 2 }), false);
  assert.equal(bars({ beatsPerBar: 3 }), false);
  // A figure the worker did not report is never rescued.
  assert.equal(bars({ mainShare: null }), false);
  assert.equal(bars({ residualMs: null }), false);
  assert.match(P.gridDecision(g1({ mainShare: 0.5, residualMs: 9 }), HEAD, ON).held.join(';'),
    /bars: coverage 0\.7 \(main segment: main segment on 0\.5, residual 9 ms\)/);
});

test('the downbeat gate still applies on the main segment', () => {
  const d = (over: Partial<Shape>) => P.gridDecision(g1(over), HEAD, ON);
  assert.equal(d({ downbeatAgreement: 0.75 }).bars, true);
  const low = d({ downbeatAgreement: 0.74 });
  assert.equal(low.bars, false);
  assert.equal(low.mainSegment, false);
  assert.deepEqual(low.held, ['bars: downbeat agreement 0.74']);
  // No settled phase: no bars.
  assert.equal(d({ segments: [{ ...SEG, downbeatMs: null }] }).bars, false);
  // The half-bar case placed by a clear drop passes; a majority one does not.
  assert.equal(d({ downbeatAgreement: 0.5, downbeatHalfbar: 0.95, downbeatPhase: 'drop', downbeatDropDb: 18 }).bars, true);
  assert.equal(d({ downbeatAgreement: 0.5, downbeatHalfbar: 0.95, downbeatPhase: 'majority', downbeatDropDb: 4 }).bars, false);
});

test('only a tempo the refinement passed is rescued', () => {
  // No head: the coverage rule alone holds the tempo, so no bars either.
  assert.equal(P.gridDecision(g1(), null, ON).bpm, false);
  assert.equal(P.gridDecision(g1(), null, ON).bars, false);
  // Another metrical level (62 vs 124): held.
  assert.equal(P.gridDecision(g1(), 62, ON).bars, false);
  assert.equal(P.gridDecision(g1(), 124, ON).bars, true);
});

test('barsRevoked: the rescued grids, only while the switch is off', () => {
  assert.equal(P.barsRevoked(g1(), HEAD, {}), true);
  assert.equal(P.barsRevoked(g1(), HEAD, ON), false);
  assert.equal(P.barsRevoked(g1({ coverage: 0.9 }), HEAD, {}), false, 'covered: today\'s bars');
  assert.equal(P.barsRevoked(g1({ mainShare: 0.5 }), HEAD, {}), false, 'never rescued');
  assert.equal(P.barsRevoked(g1(), 62, {}), false);
  assert.equal(P.barsRevoked(null, HEAD, {}), false);
});

test('the switch: only a stored true is on', () => {
  for (const v of [undefined, null, false, 'true', 1, {}]) {
    assert.equal(P.gridPolicyOptionsOf({ audio: { barsOnMainSegment: v } }).barsOnMainSegment, false, String(v));
  }
  assert.equal(P.gridPolicyOptionsOf(null).barsOnMainSegment, false);
  assert.equal(P.gridPolicyOptionsOf({}).barsOnMainSegment, false);
  assert.equal(P.gridPolicyOptionsOf({ audio: { barsOnMainSegment: true } }).barsOnMainSegment, true);
});

test('the setting: default off, saved by the patch path, kept by a cold load, malformed is off', async () => {
  assert.equal(settings.get().audio.barsOnMainSegment, false);
  assert.equal(O.gridPolicyOptions().barsOnMainSegment, false);
  await settings.update({ audio: { barsOnMainSegment: true } });
  assert.equal(O.gridPolicyOptions().barsOnMainSegment, true, 'the live switch follows the save');
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.barsOnMainSegment, true, 'a cold load keeps it');
  assert.equal(O.gridPolicyOptions().barsOnMainSegment, true);
  // A hand-edited malformed value loads as off.
  const file = join(stateDir, 'settings.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.audio.barsOnMainSegment = 'yes';
  writeFileSync(file, JSON.stringify(stored));
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.barsOnMainSegment, false);
  assert.equal(O.gridPolicyOptions().barsOnMainSegment, false);
  assert.equal(O.gridPolicyKey(), 'bars-coverage');
});

// ── In the library ──────────────────────────────────────────────────────────

const HEAD_BEATS = Array.from({ length: 40 }, (_, i) => Math.round(500 + i * 500)).filter((b) => b <= 38_000);
const HEAD_BARS = HEAD_BEATS.filter((_, i) => i % 4 === 1);
const gridAnswer = (over: Record<string, unknown> = {}) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm: 124, beatsPerBar: 4, segments: [SEG],
  coverage: 0.7, residualMs: 6, downbeatAgreement: 0.85, mainShare: 0.9, downbeatHalfbar: null,
  downbeatDropDb: null, downbeatPhase: null, decodedMs: 340_000, ...over,
}) as import('../src/music/library-db/grid.js').GridAnswer;
function seed(id: string, over: Record<string, unknown> = {}) {
  db.upsertTrackMeta(id, { title: id, artist: 'A', album: 'B', duration: 340 } as never);
  db.upsertTrackAnalysis(id, { bpm: HEAD, musicalKey: '8A', loudnessLufs: -9, beats: HEAD_BEATS, bars: HEAD_BARS, source: 'full' } as never);
  db.writeGridResult(id, { grid: gridAnswer(over) });
}
const cols = (id: string) => db.requireDb().prepare('SELECT bpm, beats_json, bars_json FROM tracks WHERE id = ?').get(id) as
  { bpm: number; beats_json: string; bars_json: string };
const facet = (id: string) => db.requireDb()
  .prepare(`SELECT status, reason FROM track_facet_status WHERE track_id = ? AND facet = 'structure'`).get(id) as
  { status: string; reason: string | null } | undefined;
const N = 20;
const STRUCTURE = {
  version: 1, decodedMs: 340_000,
  bars: {
    runs: [[480, 1_935_484, N]] as Array<[number, number, number]>,
    kick: [...Array(4).fill(-10), ...Array(N - 4).fill(0)], kicks: Array(N).fill(4),
    bass: [...Array(4).fill(-20), ...Array(N - 4).fill(-2)], mid: [...Array(4).fill(-8), ...Array(N - 4).fill(-1)],
    high: Array(N).fill(-3), level: Array(N).fill(-1), melody: Array(N).fill(6.5),
  },
};
const idsFile = join(stateDir, 'p1-ids.txt');
writeFileSync(idsFile, '# P1 sample\nrescue\n');
const apply = () => C.runGridApply({ revert: false, reembedMoved: false, dryRun: false, idsFile });
const tierOf = (id: string) => { clearPhraseReadyCache(); return phraseReadyTiers([{ id, duration: 340 }], 8).get(id); };

test('grid-apply and the structure planner take a rescued track only while the switch is on', async () => {
  await settings.update({ audio: { barsOnMainSegment: false } });
  seed('rescue');
  seed('never', { mainShare: 0.5 });
  // Off: the tempo is the grid's (the refinement), beats and bars the head's.
  assert.equal(cols('rescue').bpm, 124);
  assert.deepEqual(JSON.parse(cols('rescue').bars_json), HEAD_BARS);
  assert.deepEqual(facet('rescue'), { status: 'unmeasurable', reason: 'no-bars' });
  assert.ok(!db.facetNeedsIds('structure').includes('rescue'));
  assert.equal(db.structureGridOf(db.getGrid('rescue'), db.gridHeadTempo('rescue')), null);
  assert.equal(apply().counts['applied bpm'], 1, 'off: grid-apply holds the bars as today');
  assert.deepEqual(JSON.parse(cols('rescue').bars_json), HEAD_BARS);

  // On: grid-apply writes the grid's beats and bars, the planner wants it.
  await settings.update({ audio: { barsOnMainSegment: true } });
  const dry = C.runGridApply({ revert: false, reembedMoved: false, dryRun: true, idsFile, reportPath: join(stateDir, 'p1.csv') });
  assert.equal(dry.counts['would apply bpm + bars'], 1);
  assert.match(readFileSync(join(stateDir, 'p1.csv'), 'utf8'), /,main-segment,/);
  const res = apply();
  assert.equal(res.counts['applied bpm + bars'], 1);
  assert.match(res.summary, /bars on the main segment 1/);
  const bars = JSON.parse(cols('rescue').bars_json) as number[];
  assert.equal(bars[0], 480);
  assert.ok(Math.abs(bars[1] - bars[0] - 4 * SEG.periodUs / 1000) < 1);
  assert.equal(cols('rescue').bpm, 124);
  assert.equal(facet('rescue'), undefined, 'no longer no-bars');
  assert.ok(db.facetNeedsIds('structure').includes('rescue'), 'the structure planner wants it');
  assert.ok(db.structureGridOf(db.getGrid('rescue'), db.gridHeadTempo('rescue')));
  assert.ok(!db.facetNeedsIds('structure').includes('never'), 'a grid the rule does not rescue stays out');
  // A structure measured on it is read.
  db.writeStructure('rescue', STRUCTURE, db.getGrid('rescue')!.measuredAt);
  db.syncTrackFacets('rescue');
  assert.equal(facet('rescue')?.status, 'ok');
  assert.equal(db.barsRevokedFor(['rescue']).size, 0);
  assert.notEqual(tierOf('rescue'), 2, 'phrase-ready reads the structure');

  // Off again (the rollback): readers refuse at once, grid-apply undoes the write.
  await settings.update({ audio: { barsOnMainSegment: false } });
  assert.deepEqual([...db.barsRevokedFor(['rescue', 'never'])], ['rescue']);
  assert.equal(tierOf('rescue'), 2, 'the structure measured meanwhile is not read');
  const back = apply();
  assert.equal(back.counts['applied bpm'], 1);
  assert.doesNotMatch(back.summary, /main segment/);
  assert.equal(cols('rescue').bpm, 124, 'the tempo stays the grid\'s');
  assert.deepEqual(JSON.parse(cols('rescue').beats_json), HEAD_BEATS);
  assert.deepEqual(JSON.parse(cols('rescue').bars_json), HEAD_BARS);
  assert.deepEqual(facet('rescue'), { status: 'unmeasurable', reason: 'no-bars' });
  assert.ok(!db.facetNeedsIds('structure').includes('rescue'));
  // The stored structure is kept, unread: switched on again it reads at once.
  assert.equal(db.getStructure('rescue')?.status, 'ok');
  await settings.update({ audio: { barsOnMainSegment: true } });
  assert.notEqual(tierOf('rescue'), 2);
  await settings.update({ audio: { barsOnMainSegment: false } });
});
