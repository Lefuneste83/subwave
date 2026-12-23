// Settings → Beat grids → Hot Mix transitions (music/transition-readiness-policy.ts
// and music/transition-readiness.ts): which Hot Mix transition each track can
// take at best, counted with the rules of the planner on air.
//
// Pinned here:
//   - each tier boundary: no Hot Mix tempo (no grid, no steady beat, held) is
//     `out`; a tempo whose bars are held, or with no segment the planner
//     trusts, is `safe` (the planner refuses every seam with it); trusted bars
//     without a usable structure are `beat`, with why; a structure on the very
//     line the side stands on, with a full section, is `phrase`;
//   - the count agrees with the planner itself: two tracks counted `phrase`
//     get a phrase seam from planPhraseSeam, `beat` one a beat-matched seam
//     only, `safe` none;
//   - canEnterOnPhrase and canExitOnPhrase say what planPhraseWindow says;
//   - a show's reach is the show editor's, octave-safe;
//   - the pass lands its counts in the snapshot; the read never counts; a
//     recount runs only when an input moved, and refits only what changed.
// Run: npm test -- transition-readiness

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { removeTempDir } from './test-utils/temp-dir.js';
import { listen } from './test-utils/http.js';
import { barsOf, storeBarsOf, storeSteadyTrack } from './test-utils/hot-mix-track.js';

const dir = mkdtempSync(join(tmpdir(), 'subwave-transition-readiness-'));
process.env.STATE_DIR = dir;
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASS = 'pw';

const express = (await import('express')).default;
const db = await import('../src/music/library-db.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });
const settings = await import('../src/settings.js');
await settings.load();
const policy = await import('../src/music/transition-readiness-policy.js');
const pass = await import('../src/music/transition-readiness.js');
const { planPhraseSeam, planPhraseWindow, canEnterOnPhrase, canExitOnPhrase } = await import('../src/music/phrase-mix-policy.js');
const { planHotMixSeam } = await import('../src/music/hot-mix-seam.js');
const { hotMixStructureFor } = await import('../src/music/hot-mix-grid.js');
const { rawFullBars, structurePoints } = await import('../src/music/structure-policy.js');
const { hotMixOf } = await import('../src/music/hot-mix-policy.js');
const { transitionReadinessResponseSchema } = await import('../src/schemas/transition-readiness.js');
const maintenance = (await import('../src/routes/library/maintenance.js')).router;

after(async () => { db.close(); await removeTempDir(dir); });

type Facts = Parameters<typeof policy.readinessOf>[0];
type Fit = Extract<NonNullable<Facts['fit']>, { ok: true }>['grid'];

// 124 BPM, one long segment with a settled downbeat.
const SEG = { anchorMs: 480, periodUs: 483871, beats: 700, downbeatMs: 480 };
const fitOf = (o: Partial<Fit> = {}): Facts['fit'] => ({
  ok: true,
  grid: {
    bpm: 124, beatsPerBar: 4, segments: [SEG], coverage: 0.98, residualMs: 3, downbeatAgreement: 0.95, downbeatHalfbar: null,
    downbeatDropDb: null, downbeatPhase: null, mainShare: 1, beatsDetected: 700, decodedMs: 340_000, ...o,
  },
});
// `intro` soft bars, then `full` full-section bars and an `outro` of soft
// ones (a track whose last stored bar is full has no bar to leave on).
function bars(intro: number, full = 32, outro = 8) {
  const n = intro + full + outro;
  return {
    structure_version: 1 as const,
    runs: [[480, 1_935_484, n]] as Array<[number, number, number]>,
    kick: [...Array(intro).fill(-10), ...Array(full).fill(0), ...Array(outro).fill(-10)],
    kicks: Array(n).fill(4),
    beatKicks: Array(n).fill(15),
    bass: [...Array(intro).fill(-20), ...Array(full).fill(-2), ...Array(outro).fill(-20)],
    mid: [...Array(intro).fill(-8), ...Array(full).fill(-1), ...Array(outro).fill(-8)],
    high: Array(n).fill(-3),
    level: Array(n).fill(-1),
    melody: Array(n).fill(6),
  };
}
const NO_FULL = { ...bars(0, 40, 0), kick: Array(40).fill(-10) };
// `intro` soft bars, a 32-bar full section, `blocks` times 4 bars without the
// kick and `run` full bars (a record of 12-bar runs split by breaks), then
// `outro` soft bars.
function laterRun(intro: number, blocks = 3, outro = 0, run = 12) {
  const b = bars(intro, 32 + blocks * (4 + run) + outro, 0);
  for (let i = 0; i < blocks; i++) b.kick.fill(-20, intro + 32 + i * (4 + run), intro + 36 + i * (4 + run));
  for (const k of ['kick', 'bass', 'mid'] as const) b[k].fill(-20, intro + 32 + blocks * (4 + run));
  return b;
}
const okBars = (b: ReturnType<typeof bars>): Facts['structure'] => () => ({ state: 'ok', bars: b });
const facts = (o: Partial<Facts> = {}): Facts => ({ headBpm: 124, grid: 'ready', fit: fitOf(), structure: okBars(bars(16)), ...o });
const tierOf = (f: Facts) => {
  const r = policy.readinessOf(f);
  return r.reason ? `${r.tier}/${r.part}/${r.reason}` : `${r.tier}/${r.part}`;
};

test('out: no Hot Mix tempo, by why', () => {
  assert.equal(tierOf(facts({ grid: 'none', fit: null })), 'out/no-grid');
  assert.equal(tierOf(facts({ grid: 'sparse', fit: null })), 'out/grid-unmeasurable');
  assert.equal(tierOf(facts({ fit: { ok: false, reason: 'unreadable' } })), 'out/grid-failed');
  assert.equal(tierOf(facts({ fit: { ok: false, reason: 'no-steady-grid' } as Facts['fit'] })), 'out/grid-unmeasurable');
  assert.equal(tierOf(facts({ headBpm: 80, fit: fitOf({ coverage: 0.2 }) })), 'out/grid-held');
  assert.equal(policy.readinessOf(facts({ grid: 'none', fit: null })).mixBpm, null);
});

test('safe: a Hot Mix tempo, but every beat match is refused', () => {
  assert.equal(tierOf(facts({ fit: fitOf({ downbeatAgreement: 0.5 }) })), 'safe/bars-held');
  assert.equal(tierOf(facts({ fit: fitOf({ downbeatAgreement: 0.5, downbeatHalfbar: 0.97 }) })), 'safe/bars-half-bar');
  assert.equal(tierOf(facts({ fit: fitOf({ beatsPerBar: 2 }) })), 'safe/bars-not-four');
  // A loose fit: the planner refuses it whole.
  assert.equal(tierOf(facts({ fit: fitOf({ residualMs: 40 }) })), 'safe/no-trusted-bars');
  assert.equal(policy.readinessOf(facts({ fit: fitOf({ downbeatAgreement: 0.5 }) })).mixBpm, 124);
});

test('beat: trusted bars, no phrase, by why', () => {
  const st = (s: ReturnType<Facts['structure']>) => tierOf(facts({ structure: () => s }));
  assert.equal(st({ state: 'none' }), 'beat/structure-not-measured');
  assert.equal(st({ state: 'other-line' }), 'beat/structure-older-grid');
  assert.equal(st({ state: 'failed' }), 'beat/structure-failed');
  assert.equal(st({ state: 'unmeasurable', reason: 'odd-meter' }), 'beat/structure-unmeasurable/odd-meter');
  assert.equal(tierOf(facts({ structure: okBars(NO_FULL) })), 'beat/no-full-section');
  assert.equal(tierOf(facts({ structure: okBars(laterRun(4)) })), 'beat/no-phrase-side');
});

test('phrase: a structure with a full section, by its sides', () => {
  assert.equal(tierOf(facts()), 'phrase/phrase-both');
  assert.equal(tierOf(facts({ structure: okBars(bars(4)) })), 'phrase/phrase-out-only');
  assert.equal(tierOf(facts({ structure: okBars(bars(16, 32, 0)) })), 'phrase/phrase-in-only');
  assert.equal(tierOf(facts({ structure: okBars(laterRun(16)) })), 'phrase/phrase-in-only');
  assert.equal(tierOf(facts({ structure: okBars(laterRun(16, 3, 16)) })), 'phrase/phrase-both');
});

test('the structure is read only for a track with trusted bars', () => {
  let reads = 0;
  const structure: Facts['structure'] = () => { reads++; return { state: 'ok', bars: bars(16) }; };
  policy.readinessOf(facts({ headBpm: 80, fit: fitOf({ coverage: 0.2 }), structure }));
  policy.readinessOf(facts({ fit: fitOf({ downbeatAgreement: 0.5 }), structure }));
  assert.equal(reads, 0);
  assert.equal(policy.readinessOf(facts({ structure })).tier, 'phrase');
  assert.equal(reads, 1);
});

test('canEnterOnPhrase agrees with planPhraseWindow on the incoming intro', () => {
  // The outgoing side: a full section, then a 16-bar outro to leave over.
  const out = bars(16, 48, 0);
  for (const k of ['kick', 'bass', 'mid'] as const) out[k].splice(48, 16, ...Array(16).fill(-20));
  const a = { points: structurePoints(out), runs: out.runs, rawFull: rawFullBars(out), cueInSec: 0, endSec: (480 + out.kick.length * 1935.484) / 1000 };
  // At the longest phrase a show can ask for, the shallowest entry: the
  // intro's length, its depth (over 56 bars skipped: refused) and a groove
  // before the entry (refused) all say the same on both sides.
  const grooved = (intro: number) => {
    const b = bars(intro);
    for (const k of ['kick', 'bass', 'mid'] as const) b[k].fill(0, 0, 8);
    return b;
  };
  const cases: Array<[string, ReturnType<typeof bars>, boolean]> = [
    ['4', bars(4), false], ['7', bars(7), false], ['8', bars(8), true], ['9', bars(9), true], ['16', bars(16), true],
    ['88', bars(88), true], ['89', bars(89), false], ['96', bars(96), false], ['40 with a groove', grooved(40), false],
  ];
  for (const [name, b, enters] of cases) {
    const points = structurePoints(b);
    const v = planPhraseWindow({ bars: 32, a, b: { points, runs: b.runs, cueInSec: 0 } });
    assert.equal(canEnterOnPhrase(points, b.runs), v.ok, `intro ${name}`);
    assert.equal(v.ok, enters, `intro ${name}: ${JSON.stringify(v)}`);
  }
});

test('canExitOnPhrase agrees with planPhraseWindow on the outgoing end', () => {
  // The incoming side: a 32-bar intro, so every phrase length fits.
  const inc = bars(32);
  const b = { points: structurePoints(inc), runs: inc.runs, cueInSec: 0 };
  // At the phrase length that leaves best, the track played to its last bar
  // line: later main sections (the walk then starts after the last of them,
  // so one running to the last stored bar leaves no bar to leave on: refused),
  // runs under a phrase, a 64-bar outro, and one so long even a 32-bar
  // transition leaves over 56 bars (refused).
  const cases: Array<[string, ReturnType<typeof bars>, boolean]> = [
    ['a 16-bar outro', laterRun(16, 0, 16), true],
    ['one 12-bar run to the last bar', laterRun(16, 1), false],
    ['three 12-bar runs', laterRun(16, 3), false],
    ['three 12-bar runs, then an outro', laterRun(16, 3, 32), true],
    ['three 7-bar runs', laterRun(16, 3, 0, 7), true],
    ['a 64-bar outro', laterRun(16, 0, 64), true],
    ['a 96-bar outro', laterRun(16, 0, 96), false],
  ];
  for (const [name, o, exits] of cases) {
    const points = structurePoints(o);
    const endSec = (480 + o.kick.length * 1935.484) / 1000;
    const any = [8, 16, 24, 32].some((L) => planPhraseWindow({ bars: L, a: { points, runs: o.runs, rawFull: rawFullBars(o), cueInSec: 0, endSec }, b }).ok);
    assert.equal(canExitOnPhrase(points, o.runs, rawFullBars(o)), any, name);
    assert.equal(any, exits, name);
  }
});

test('a show reaches what the show editor counts: curve ± step, octave-safe', () => {
  const hm = hotMixOf({ hotMix: { enabled: true, maxStepPct: 3, curve: [{ at: 0, bpm: 120 }, { at: 100, bpm: 128 }] } })!;
  assert.equal(policy.inShowReach(116.5, hm), true);   // 120 - 2.9 %
  assert.equal(policy.inShowReach(116, hm), false);    // 120 - 3.3 %
  assert.equal(policy.inShowReach(131.8, hm), true);   // 128 + 3 %
  assert.equal(policy.inShowReach(132, hm), false);
  assert.equal(policy.inShowReach(62, hm), true);      // half time of 124
  assert.equal(policy.inShowReach(250, hm), true);     // double time of 125
  assert.equal(policy.inShowReach(null, hm), false);
  const free = hotMixOf({ hotMix: { enabled: true, maxStepPct: 3 } })!;
  assert.equal(policy.inShowReach(90, free), true, 'no curve: every known tempo');
  assert.equal(policy.inShowReach(null, free), false);
});

test('the tally: tiers, parts, stems, and per show only Hot Mix tempos in reach', () => {
  const hm = hotMixOf({ hotMix: { enabled: true, maxStepPct: 3, curve: [{ at: 0, bpm: 120 }, { at: 100, bpm: 128 }] } })!;
  const show = { id: 's', name: 'S', hm, tiers: policy.emptyShowTiers(), outByStoredTempo: 0 };
  const t = new policy.ReadinessTally([show]);
  t.add(policy.readinessOf(facts()), { stems: true, storedBpm: 124 });
  t.add(policy.readinessOf(facts({ headBpm: 100, fit: fitOf({ bpm: 100, segments: [{ ...SEG, periodUs: 600_000 }] }) })), { stems: false, storedBpm: 100 });
  t.add(policy.readinessOf(facts({ structure: () => ({ state: 'none' }) })), { stems: false, storedBpm: 124 });
  t.add(policy.readinessOf(facts({ headBpm: 80, fit: fitOf({ coverage: 0.2 }) })), { stems: true, storedBpm: 123.05 });
  t.add(policy.readinessOf(facts({ headBpm: 99.4, grid: 'none', fit: null })), { stems: false, storedBpm: 99.4 });
  const r = t.result();
  assert.deepEqual(r.map((x) => [x.tier, x.tracks, x.stems]), [['phrase', 2, 1], ['beat', 1, 0], ['safe', 0, 0], ['out', 2, 1]]);
  // The 100 BPM phrase track is out of reach; the held 123.05 counts only by its stored tempo.
  assert.deepEqual(show.tiers, { phrase: 1, beat: 1, safe: 0 });
  assert.equal(show.outByStoredTempo, 1);
});

// ── The pass, on a real library ─────────────────────────────────────────────

const d = () => db.requireDb();
async function setShows(shows: Array<Record<string, unknown>>) {
  await settings.update({ shows: shows.map((s) => ({ personaId: settings.get().personas[0].id, ...s })) } as never);
}
beforeEach(async () => {
  d().exec('DELETE FROM tracks; DELETE FROM whole_track_beat_grids;');
  await settings.update({ audio: { wholeTrackBeatGrids: false, wholeTrackGridShadow: true } } as never);
  await setShows([]);
  pass._reset();
});

const plain = (id: string, bpm: number) => {
  db.upsertTrackMeta(id, { title: id, artist: 'A', album: 'B', duration: 300 } as never);
  db.upsertTrackAnalysis(id, { bpm, musicalKey: '8A', loudnessLufs: -9, source: 'full' } as never);
};
async function seedLibrary() {
  await storeSteadyTrack('p1', 124);
  await storeBarsOf('p1', 124, barsOf(124, 140, 33, 124));
  d().prepare('UPDATE tracks SET stems_at = ? WHERE id = ?').run('2026-11-01T00:00:00.000Z', 'p1');
  await storeSteadyTrack('p2', 125);
  await storeBarsOf('p2', 125, barsOf(125, 140, 5, 124));    // a 4-bar intro: leaves only
  await storeSteadyTrack('b1', 100);
  await storeSteadyTrack('s1', 124);
  // Its downbeats move a beat every four bars: a tempo, no bar line.
  const g = JSON.parse(d().prepare('SELECT grid_json FROM whole_track_beat_grids WHERE track_id = ?').pluck().get('s1') as string);
  g.downbeatsMs = g.beatsMs.filter((_: number, i: number) => i % 4 === Math.floor(i / 16) % 4);
  d().prepare('UPDATE whole_track_beat_grids SET grid_json = ? WHERE track_id = ?').run(JSON.stringify(g), 's1');
  plain('o1', 99.4);
}

test('the pass lands every tier, part, stem and show count in one snapshot', async () => {
  await seedLibrary();
  await setShows([
    { id: 'house', name: 'House', hotMix: { enabled: true, maxStepPct: 3, curve: [{ at: 0, bpm: 120 }, { at: 100, bpm: 126 }] } },
    { id: 'free', name: 'Free', hotMix: { enabled: true, maxStepPct: 3, phraseMix: false } },
    { id: 'plain', name: 'Plain' },
  ]);
  const r = await pass.countTransitionReadiness();
  assert.equal(r.library, 5);
  assert.deepEqual(r.tiers.map((t) => [t.tier, t.tracks, t.stems, t.parts.map((p) => p.part)]), [
    ['phrase', 2, 1, ['phrase-both', 'phrase-out-only']], ['beat', 1, 0, ['structure-not-measured']],
    ['safe', 1, 0, ['bars-held']], ['out', 1, 0, ['no-grid']],
  ]);
  assert.deepEqual(r.shows.map((s) => [s.id, s.phraseMix, s.tiers]), [
    ['house', true, { phrase: 2, beat: 0, safe: 1 }], ['free', false, { phrase: 2, beat: 1, safe: 1 }],
  ]);
  assert.ok(transitionReadinessResponseSchema.safeParse({ readiness: r }).success);
});

test('the count agrees with the planner itself', async () => {
  await seedLibrary();
  const seam = (a: string, b: string, bpmA: number, bpmB: number) => {
    const [x, y] = [hotMixStructureFor(a, bpmA), hotMixStructureFor(b, bpmB)];
    if (!x.side.ok || !y.side.ok) return 'out';
    const input = { a: { ...x.side.side, cueInSec: 0, endSec: 290 }, b: { ...y.side.side, cueInSec: 0 }, stepPct: 6 } as Parameters<typeof planHotMixSeam>[0];
    if (planPhraseSeam(input, 16, x.structure, y.structure).ok) return 'phrase';
    return planHotMixSeam(input).ok ? 'beat' : 'safe';
  };
  assert.equal(seam('p2', 'p1', 125, 124), 'phrase');
  assert.equal(seam('p1', 'p2', 124, 125), 'beat', 'p2 cannot enter on a phrase');
  assert.equal(seam('p1', 's1', 124, 124), 'safe');
  assert.equal(seam('s1', 'p1', 124, 124), 'safe');
});

test('both grid switches off: Hot Mix has no tempo at all', async () => {
  await seedLibrary();
  await settings.update({ audio: { wholeTrackBeatGrids: false, wholeTrackGridShadow: false } } as never);
  const r = await pass.countTransitionReadiness();
  assert.deepEqual(r.tiers.map((t) => t.tracks), [0, 0, 0, 5]);
});

test('the pass reads in chunks: more tracks than one chunk all count', async () => {
  const ins = d().prepare('INSERT INTO tracks (id, title, bpm) VALUES (?, ?, ?)');
  d().transaction(() => { for (let i = 0; i < 4500; i++) ins.run(`n${String(i).padStart(5, '0')}`, 't', 120); })();
  const r = await pass.countTransitionReadiness();
  assert.equal(r.library, 4500);
  assert.equal(r.tiers[3].tracks, 4500);
});

test('the read route never counts: null first, the pass after, then the snapshot', async () => {
  await seedLibrary();
  const app = express();
  app.use(maintenance);
  const srv = await listen(app);
  const auth = { authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}`, 'x-subwave-console': '1' };
  try {
    const first = await fetch(`${srv.url}/library/transitions`, { headers: auth });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { readiness: null });
    await pass._settled();
    assert.equal(pass._passes(), 1);
    const second = await (await fetch(`${srv.url}/library/transitions`, { headers: auth })).json();
    const parsed = transitionReadinessResponseSchema.parse(second);
    assert.equal(parsed.readiness?.library, 5);
    // Fresh and unchanged: a third read starts nothing.
    await fetch(`${srv.url}/library/transitions`, { headers: auth });
    await pass._settled();
    assert.equal(pass._passes(), 1);
  } finally {
    await srv.close();
  }
});

test('a look never counts in its own turn', async () => {
  await seedLibrary();
  assert.equal(pass.getTransitionReadiness(), null);
  assert.equal(pass._passes(), 0, 'nothing counted before the look returned');
  await pass._settled();
  assert.equal(pass._passes(), 1);
  assert.equal(pass.getTransitionReadiness()?.library, 5);
});

test('a stale look recounts only when an input moved; a Hot Mix show change is seen at once', async () => {
  await seedLibrary();
  pass.getTransitionReadiness();
  await pass._settled();
  assert.equal(pass._passes(), 1);
  // Past the TTL with nothing moved: the look reads the inputs' key and keeps the counts.
  pass.getTransitionReadiness(Date.now() + 31 * 60_000);
  await pass._settled();
  assert.equal(pass._passes(), 1);
  // Bars land: the library committed, and a look a minute on recounts.
  await storeBarsOf('b1', 100, barsOf(100, 120, 33, 104));
  pass.getTransitionReadiness(Date.now() + 61_000);
  await pass._settled();
  assert.equal(pass._passes(), 2);
  assert.equal(pass.getTransitionReadiness()?.tiers[0].tracks, 3);
  // A Hot Mix show is added: seen on the next look, without the minute.
  await setShows([{ id: 'house', name: 'House', hotMix: { enabled: true, maxStepPct: 3, curve: [{ at: 0, bpm: 120 }] } }]);
  pass.getTransitionReadiness();
  await pass._settled();
  assert.equal(pass._passes(), 3);
  assert.deepEqual(pass.getTransitionReadiness()?.shows.map((s) => s.id), ['house']);
});
