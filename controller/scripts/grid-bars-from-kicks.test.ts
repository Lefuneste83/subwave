// Bars study P2 + P4 (+ the P6 safety check): the bar line chosen by the kick
// entries (music/bar-phase-policy.ts), on grids held only for their downbeat
// phase, measured provisionally (music/grid-policy.ts, the kick case), behind
// the operator switch `audio.barsFromKicks` (off by default). Pinned:
//   - the resolver: every phase scored from one measurement of per-beat kicks,
//     the right line found among four, the line one beat late told apart, the
//     margins (>= 2 clean entries, 2:1 over every other phase and over its own
//     straddles + one-beat entries), the halfbar group's two competitors, the
//     count-only fallback (the calibrated yardstick: phases 0 and 2 only), and
//     the 2-beat-bar check;
//   - off (absent, false, malformed) decides exactly as before, against a
//     verbatim copy of the decision before the switch, stored verdicts or not;
//   - on: the groups, a verdict reached on another measurement ignored, an
//     accepted line trusting the bars, P6 holding a 2-beat grid;
//   - structureLineOf: today's line off; none on a provisional or P6-held
//     grid; the moved line's own key on an accepted one;
//   - in the library: a provisional structure is measured but never read
//     (phrase-ready, Transitions, the facet planner's key), grid-apply moves
//     the bar line by k beats and writes the bars from the moved downbeat, the
//     re-measured structure confirms it and is read; rollback (switch off)
//     refuses it at once and grid-apply writes today's bars back; P6 holds a
//     2-beat grid; the verdict columns round-trip; the setting round-trips.
// Run: `npm test -- grid-bars-from-kicks`.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-bars-kicks-'));
process.env.STATE_DIR = stateDir;
const P = await import('../src/music/grid-policy.js');
const K = await import('../src/music/bar-phase-policy.js');
const O = await import('../src/music/grid-policy-options.js');
const settings = await import('../src/settings.js');
const store = await import('../src/settings/store.js');
const db = await import('../src/music/library-db.js');
const C = await import('../src/music/grid-apply-cli.js');
const T = await import('../src/music/transition-readiness.js');
const TP = await import('../src/music/transition-readiness-policy.js');
const { phraseReadyTiers, clearPhraseReadyCache } = await import('../src/music/phrase-ready.js');
await settings.load();
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

// ── Kick patterns ───────────────────────────────────────────────────────────

const Q = 6; // quiet bars before each entry
const F = 8; // full bars after it
// Per-bar masks on the stored line of a track whose kick comes back once per
// cycle, `shifts[i]` beats after the stored bar line (the right line for that
// entry is the stored one moved by that many beats).
function masksOf(shifts: readonly number[]): number[] {
  const beats: boolean[] = [];
  for (const s of shifts) {
    const c = beats.length; // a bar line
    for (let b = 0; b < (Q + F + 1) * 4; b++) beats.push(b >= Q * 4 + s && b < (Q + F) * 4 + s);
    assert.equal(beats.length % 4, c % 4);
  }
  for (let i = 0; i < Q * 4; i++) beats.push(false);
  const out: number[] = [];
  for (let j = 0; j < beats.length / 4; j++) {
    let m = 0;
    for (let k = 0; k < 4; k++) if (beats[j * 4 + k]) m |= 1 << k;
    out.push(m);
  }
  return out;
}
const pop = (m: number) => [0, 1, 2, 3].filter((k) => m & (1 << k)).length;
const BAR_US = 1_935_484;
const barsOf = (masks: number[], withMasks = true) => ({
  runs: [[480, BAR_US, masks.length]] as Array<[number, number, number]>,
  kicks: masks.map(pop),
  ...(withMasks ? { beatKicks: masks } : {}),
});

// ── The resolver ────────────────────────────────────────────────────────────

test('the yardstick: transition bars of 2, 3 and 4 only, entries only', () => {
  // quiet x4, transition, full x4: one entry; 0 and 1 are the same entry seen
  // a bar early, and exits are never read.
  assert.deepEqual(K.entryTransitions([0, 0, 0, 0, 4, 4, 4, 4, 4, 0, 0, 0, 0, 0]), [4]);
  assert.deepEqual(K.entryTransitions([0, 0, 0, 0, 0, 2, 4, 4, 4, 4]), [2]);
  assert.deepEqual(K.entryTransitions([1, 0, 1, 0, 3, 4, 4, 4, 4]), [3]);
  assert.deepEqual(K.entryTransitions([0, 0, 0, 2, 4, 4, 4, 4]), [], 'only three quiet bars');
  assert.deepEqual(K.entryTransitions([0, 0, 0, 0, 4, 4, 4, 3, 4]), [], 'a full side that breaks');
});

test('phase k regroups the beats from beat k of each run', () => {
  // Bar masks 0b1100 then 0b1111: phase 2's first bar is beats 2,3 + 0,1 = 4.
  assert.deepEqual(K.phaseBarMasks([0b1100, 0b1111], [[0, BAR_US, 2]], 2), [0b1111]);
  assert.deepEqual(K.phaseBarMasks([0b1000, 0b0111], [[0, BAR_US, 2]], 3), [0b1111]);
  assert.deepEqual(K.phaseBarKicks([0b0001, 0b0001], [[0, BAR_US, 2]], 1), [1]);
  // A bar never borrows across runs.
  assert.deepEqual(K.phaseBarMasks([0b1100, 0b1111, 0b1111], [[0, BAR_US, 1], [5000, BAR_US, 2]], 2), [0b1111]);
  assert.deepEqual(K.phaseBarMasks([3, 5], [[0, BAR_US, 2]], 0), [3, 5]);
});

test('four phases: the kicks find the right line, a beat late told apart', () => {
  for (const s of [0, 1, 2, 3]) {
    const v = K.resolveBarPhase(barsOf(masksOf([s, s])), 'phase');
    // A one-beat winner holds the bars (TRUSTED_SHIFTS): found, never moved.
    if (s % 2) {
      assert.equal(v.shift, null, `line ${s}: ${K.formatScores(v.scores)}`);
      assert.match(v.why, new RegExp(`one beat ${s === 1 ? 'later' : 'earlier'}: a one-beat move is not trusted`));
      assert.equal(K.winningPhase(v.scores), s, 'the scores still find it');
    } else assert.equal(v.shift, s, `line ${s}: ${K.formatScores(v.scores)}`);
    assert.equal(v.source, 'beats');
    const win = v.scores.find((x) => x.phase === s)!;
    assert.deepEqual([win.clean, win.straddle, win.oneBeat], [2, 0, 0]);
    // One beat late reads clean on the bar counts alone: a one-beat entry here.
    const late = v.scores.find((x) => x.phase === (s + 1) % 4)!;
    assert.deepEqual([late.clean, late.oneBeat], [0, 2], K.formatScores(v.scores));
    const off2 = v.scores.find((x) => x.phase === (s + 2) % 4)!;
    assert.equal(off2.straddle, 2);
  }
});

test('the margins: >= 2 clean entries, 2:1 over every other phase and over its own misses', () => {
  const shift = (shifts: number[], group: 'phase' | 'halfbar' = 'phase') => K.resolveBarPhase(barsOf(masksOf(shifts)), group).shift;
  assert.equal(shift([0]), null, 'one clean entry is not enough');
  assert.equal(shift([0, 0, 2]), 0, '2 vs 1: exactly 2:1');
  assert.equal(shift([0, 0, 0, 2]), 0);
  assert.equal(shift([0, 0, 2, 2]), null, 'a tie');
  assert.equal(shift([0, 0, 0, 2, 2]), null, '3 vs 2: under 2:1');
  assert.equal(shift([2, 2, 2, 2, 0, 0]), 2);
  // Its own one-beat entries count against it (a line one beat early reads 3).
  assert.equal(shift([0, 0, 3]), 0);
  assert.equal(shift([0, 0, 3, 3]), null, 'two one-beat-early entries against two clean');
  // Pure rule on scores.
  const sc = (c: number, s: number, o: number, phase = 0) => ({ phase, clean: c, straddle: s, oneBeat: o });
  assert.equal(K.winningPhase([sc(2, 1, 0), sc(0, 0, 0, 2)]), 0);
  assert.equal(K.winningPhase([sc(2, 1, 1), sc(0, 0, 0, 2)]), null);
  assert.equal(K.winningPhase([sc(4, 0, 0), sc(2, 0, 0, 2)]), 0);
  assert.equal(K.winningPhase([sc(4, 0, 0), sc(3, 0, 0, 2)]), null);
  assert.equal(K.winningPhase([sc(1, 0, 0)]), null);
  assert.equal(K.winningPhase([]), null);
});

test('halfbar (G3): only the stored line and two beats on compete', () => {
  assert.equal(K.resolveBarPhase(barsOf(masksOf([2, 2])), 'halfbar').shift, 2);
  assert.equal(K.resolveBarPhase(barsOf(masksOf([0, 0])), 'halfbar').shift, 0);
  // The right line is one beat off: neither competitor wins.
  const v = K.resolveBarPhase(barsOf(masksOf([1, 1])), 'halfbar');
  assert.equal(v.shift, null);
  assert.deepEqual(v.scores.map((s) => s.phase), [0, 2]);
});

test('without per-beat kicks: the calibrated yardstick for 0 vs 2 only', () => {
  const counts = (shifts: number[], group: 'phase' | 'halfbar' | 'two-beat') => K.resolveBarPhase(barsOf(masksOf(shifts), false), group);
  assert.equal(counts([0, 0], 'halfbar').shift, 0);
  assert.equal(counts([2, 2], 'halfbar').shift, 2);
  assert.equal(counts([2, 2], 'halfbar').source, 'bars');
  assert.equal(counts([0, 2], 'halfbar').shift, null);
  // Four phases need the masks: a line one beat late reads clean on counts.
  const g2 = counts([2, 2], 'phase');
  assert.equal(g2.shift, null);
  assert.match(g2.why, /no per-beat kicks/);
  // P6: two straddles on a trusted 2-beat grid.
  assert.equal(counts([2, 2], 'two-beat').shift, 2);
  assert.equal(counts([0, 0], 'two-beat').shift, 0);
  // Malformed masks are ignored, not trusted.
  assert.equal(K.resolveBarPhase({ ...barsOf(masksOf([2, 2])), beatKicks: [1, 2] }, 'phase').shift, null);
  assert.equal(K.resolveBarPhase(null, 'phase').shift, null);
  assert.equal(K.resolveBarPhase(barsOf(Array(30).fill(15)), 'phase').why, 'no kick entry');
});

// ── The decision ────────────────────────────────────────────────────────────

type Shape = NonNullable<Parameters<typeof P.gridDecision>[0]>;
const SEG = { anchorMs: 480, periodUs: 483871, beats: 700, downbeatMs: 480 };
const HEAD = 120;
const AT = '2026-12-01T00:00:00.000Z';
// The G2 shape: a covered, steady grid whose downbeats split.
const g2 = (over: Partial<Shape> = {}): Shape => ({
  status: 'ok', bpm: 124, beatsPerBar: 4, segments: [SEG], decodedMs: 340_000, measuredAt: AT,
  coverage: 0.9, downbeatAgreement: 0.6, downbeatHalfbar: 0.7, mainShare: 0.95, residualMs: 6, ...over,
});
const ON = { barsFromKicks: true };

// The decision before the switch, verbatim (develop 57273f44d).
const r2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const f2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? 'n/a' : v.toFixed(2));
function beforeDecision(g: Shape | null | undefined, headBpm?: number | null, opts: { barsOnMainSegment?: boolean } = {}) {
  const G = P.GRID_WRITE_GATE;
  if (!g || g.status !== 'ok' || g.bpm == null || !g.segments.length) {
    return { bpm: false, bars: false, steadyShare: null, held: ['no measured grid'], refined: false, mainSegment: false };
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
  const m = G.mainSegment;
  const ok = (v: number | null | undefined): v is number => v != null && Number.isFinite(v);
  let misses: string[] | null = null;
  if (opts.barsOnMainSegment === true && bpm && !covered && refines) {
    misses = [];
    if (!ok(g.coverage) || g.coverage < m.minCoverage) misses.push(`coverage ${r2(g.coverage)}`);
    if (!ok(g.mainShare) || g.mainShare < m.minMainShare) misses.push(`main segment on ${r2(g.mainShare)}`);
    if (!ok(g.residualMs) || g.residualMs > m.maxResidualMs) misses.push(`residual ${r2(g.residualMs)} ms`);
    if (!ok(steady) || steady < m.minSteadyShare) misses.push(`steady ${r2(steady)}`);
    if (g.beatsPerBar !== m.beatsPerBar) misses.push(`${g.beatsPerBar ?? 'n/a'} beats a bar`);
  }
  const mainSegment = misses != null && misses.length === 0;
  const barLine = covered || mainSegment;
  const phased = !!g.beatsPerBar && g.segments.some((s) => s.downbeatMs != null);
  const bars = bpm && barLine && phased && ((g.downbeatAgreement ?? 0) >= G.minDownbeatAgreement || P.halfbarTrusted(g));
  if (bpm && !barLine) {
    held.push(`bars: coverage ${r2(g.coverage)}` + (misses ? ` (main segment: ${misses.join(', ')})` : ''));
  } else if (bpm && !bars) {
    held.push(`bars: downbeat agreement ${r2(g.downbeatAgreement)}` +
      (g.downbeatHalfbar != null
        ? `, half-bar ${f2(g.downbeatHalfbar)}, ${g.downbeatPhase === 'drop' ? `drop ${g.downbeatDropDb} dB` : 'no clear drop'}`
        : ''));
  }
  return { bpm, bars, steadyShare: steady, held, refined: bpm && !covered, mainSegment: bars && mainSegment };
}

const FIXTURES: Array<[Shape | null, number | null | undefined]> = [];
for (const coverage of [null, 0.59, 0.7, 0.8, 0.97]) {
  for (const head of [undefined, null, HEAD, 62]) {
    for (const over of [
      {}, { downbeatAgreement: 0.74 }, { downbeatAgreement: 0.75 }, { downbeatAgreement: 0.95, beatsPerBar: 2 },
      { downbeatHalfbar: 0.95, downbeatPhase: 'majority' as const, downbeatDropDb: 4 },
      { downbeatHalfbar: 0.95, downbeatPhase: 'drop' as const, downbeatDropDb: 18 },
      { downbeatHalfbar: null }, { beatsPerBar: 3 }, { beatsPerBar: 2 }, { segments: [{ ...SEG, downbeatMs: null }] },
      { bpm: 230 }, { mainShare: 0.5 },
    ]) {
      for (const kick of [
        {}, { kickShift: 2, kickVerdict: 'accepted', kickAt: AT }, { kickShift: 1, kickVerdict: 'accepted', kickAt: 'other' },
        { kickShift: null, kickVerdict: 'unconfirmed', kickAt: AT }, { kickShift: null, kickVerdict: 'two-beats-off', kickAt: AT },
        { kickShift: 7, kickVerdict: 'accepted', kickAt: AT }, { kickVerdict: 'bogus', kickAt: AT },
      ]) FIXTURES.push([g2({ coverage, ...over, ...kick }), head]);
    }
  }
}
FIXTURES.push([null, HEAD], [g2({ status: 'unmeasurable' as Shape['status'] }), HEAD], [g2({ segments: [] }), HEAD]);

test('off decides exactly as before the switch, stored verdicts or not', () => {
  for (const [g, head] of FIXTURES) {
    for (const p1 of [false, true]) {
      const before = beforeDecision(g, head, { barsOnMainSegment: p1 });
      for (const kicks of [undefined, false, 'true', 1]) {
        const opts = { barsOnMainSegment: p1, ...(kicks === undefined ? {} : { barsFromKicks: kicks as boolean }) };
        // The Beat This tempo case has its own switch, off here.
        const { kick, tempoOnly, ...rest } = P.gridDecision(g, head, opts);
        assert.equal(tempoOnly, false);
        assert.deepEqual(rest, before, JSON.stringify([g?.coverage, g?.kickVerdict, head, opts]));
        assert.equal(kick, null);
        if (g?.measuredAt) {
          // The structure line is today's: the measured_at unless P1 revoked it.
          assert.equal(P.structureLineOf({ ...g, measuredAt: g.measuredAt }, head, opts),
            P.barsRevoked(g, head, opts) ? null : g.measuredAt);
        }
      }
    }
  }
});

test('on: the groups, the verdicts, and nothing else changes', () => {
  let moved = 0;
  for (const [g, head] of FIXTURES) {
    const before = beforeDecision(g, head);
    const on = P.gridDecision(g, head, ON);
    if (on.bars !== before.bars) {
      moved += 1;
      // Only a stored, valid verdict changes the bars.
      assert.equal(g?.kickAt, AT);
      assert.ok(on.kick && (on.kick.shift != null || on.kick.held));
    }
    assert.equal(on.bpm, before.bpm);
    assert.equal(on.refined, before.refined);
  }
  assert.ok(moved > 10, `some fixtures move (${moved})`);
  // The groups.
  assert.equal(P.gridDecision(g2(), HEAD, ON).kick?.group, 'phase');
  assert.equal(P.gridDecision(g2({ downbeatHalfbar: 0.95, downbeatPhase: 'majority', downbeatDropDb: 4 }), HEAD, ON).kick?.group, 'halfbar');
  assert.equal(P.gridDecision(g2({ downbeatHalfbar: 0.95, downbeatPhase: 'drop', downbeatDropDb: 12 }), HEAD, ON).kick?.group, 'halfbar');
  assert.equal(P.gridDecision(g2({ downbeatHalfbar: null }), HEAD, ON).kick?.group, 'phase');
  assert.equal(P.gridDecision(g2({ downbeatAgreement: 0.8 }), HEAD, ON).kick, null, 'trusted 4/4: not the kick case');
  assert.equal(P.gridDecision(g2({ downbeatAgreement: 0.95, beatsPerBar: 2 }), HEAD, ON).kick?.group, 'two-beat');
  assert.equal(P.gridDecision(g2({ beatsPerBar: 3 }), HEAD, ON).kick, null, 'odd meter');
  assert.equal(P.gridDecision(g2({ beatsPerBar: 2 }), HEAD, ON).kick, null, 'a held 2-beat grid');
  assert.equal(P.gridDecision(g2({ coverage: 0.7, mainShare: 0.5 }), HEAD, ON).kick, null, 'coverage holds the line');
  assert.equal(P.gridDecision(g2({ coverage: 0.7 }), HEAD, { ...ON, barsOnMainSegment: true }).kick?.group, 'phase', 'P1 lineable');
  assert.equal(P.gridDecision(g2({ segments: [{ ...SEG, downbeatMs: null }] }), HEAD, ON).kick, null);
  // Provisional until a verdict accepts a line.
  const prov = P.gridDecision(g2(), HEAD, ON);
  assert.deepEqual([prov.bars, prov.kick?.provisional, prov.kick?.shift], [false, true, null]);
  assert.match(prov.held.join(';'), /bars: downbeat agreement 0\.6/);
  const acc = P.gridDecision(g2({ kickShift: 2, kickVerdict: 'accepted', kickAt: AT }), HEAD, ON);
  assert.deepEqual([acc.bars, acc.kick?.provisional, acc.kick?.shift, acc.held], [true, false, 2, []]);
  // A verdict reached on another measurement is ignored.
  const stale = P.gridDecision(g2({ kickShift: 2, kickVerdict: 'accepted', kickAt: 'earlier' }), HEAD, ON);
  assert.deepEqual([stale.bars, stale.kick?.provisional], [false, true]);
  // Unconfirmed: held, and never provisional again on this measurement.
  const unc = P.gridDecision(g2({ kickVerdict: 'unconfirmed', kickAt: AT }), HEAD, ON);
  assert.deepEqual([unc.bars, unc.kick?.provisional], [false, false]);
  assert.equal(P.gridDecision(g2({ kickShift: 9, kickVerdict: 'accepted', kickAt: AT }), HEAD, ON).bars, false, 'a malformed shift');
  // P6: a trusted 2-beat grid the kicks hold.
  const two = g2({ downbeatAgreement: 0.95, beatsPerBar: 2, kickVerdict: 'two-beats-off', kickAt: AT });
  const p6 = P.gridDecision(two, HEAD, ON);
  assert.deepEqual([p6.bars, p6.kick?.held], [false, true]);
  assert.match(p6.held.join(';'), /two beats off/);
  assert.equal(P.gridDecision(two, HEAD, {}).bars, true, 'off: trusted as today');
  assert.equal(P.gridDecision({ ...two, kickVerdict: 'kept' }, HEAD, ON).bars, true);
});

test('structureLineOf: none on a provisional or held grid, the moved line\'s key on an accepted one', () => {
  const at = (over: Partial<Shape>) => ({ ...g2(over), measuredAt: AT });
  assert.equal(P.structureLineOf(at({}), HEAD, ON), null, 'provisional');
  assert.equal(P.structureLineOf(at({}), HEAD, {}), AT, 'off: today\'s');
  assert.equal(P.structureLineOf(at({ kickShift: 2, kickVerdict: 'accepted', kickAt: AT }), HEAD, ON), `${AT}#k2`);
  assert.equal(P.structureLineOf(at({ kickShift: 0, kickVerdict: 'accepted', kickAt: AT }), HEAD, ON), `${AT}#k0`);
  assert.equal(P.structureLineOf(at({ kickShift: 0, kickVerdict: 'accepted', kickAt: AT }), HEAD, {}), AT, 'off: a kick row never matches');
  assert.equal(P.structureLineOf(at({ downbeatAgreement: 0.95, beatsPerBar: 2, kickVerdict: 'two-beats-off', kickAt: AT }), HEAD, ON), null);
  assert.equal(P.structureLineOf(at({ downbeatAgreement: 0.95 }), HEAD, ON), AT, 'trusted 4/4: today\'s line');
  assert.equal(P.kickLineKey(AT, 3), `${AT}#k3`);
  assert.deepEqual(P.shiftedSegments([SEG], 2)[0].downbeatMs, 480 + 2 * 483.871);
  assert.deepEqual(P.shiftedSegments([{ ...SEG, downbeatMs: null }], 2)[0].downbeatMs, null);
});

test('the switch: only a stored true is on; the live switches follow the settings', async () => {
  for (const v of [undefined, null, false, 'true', 1, {}]) {
    assert.equal(P.gridPolicyOptionsOf({ audio: { barsFromKicks: v } }).barsFromKicks, false, String(v));
  }
  assert.equal(P.gridPolicyOptionsOf({ audio: { barsFromKicks: true } }).barsFromKicks, true);
  assert.equal(settings.get().audio.barsFromKicks, false);
  assert.equal(O.gridPolicyKey(), 'bars-coverage');
  await settings.update({ audio: { barsFromKicks: true } });
  assert.equal(O.gridPolicyOptions().barsFromKicks, true);
  assert.equal(O.gridPolicyKey(), 'bars-coverage+kicks');
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.barsFromKicks, true, 'a cold load keeps it');
  const file = join(stateDir, 'settings.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.audio.barsFromKicks = 'yes';
  writeFileSync(file, JSON.stringify(stored));
  store.setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.barsFromKicks, false, 'malformed is off');
  assert.equal(O.gridPolicyOptions().barsFromKicks, false);
});

// ── In the library ──────────────────────────────────────────────────────────

const HEAD_BEATS = Array.from({ length: 76 }, (_, i) => Math.round(500 + i * 500)).filter((b) => b <= 38_000);
const HEAD_BARS = HEAD_BEATS.filter((_, i) => i % 4 === 1);
const gridAnswer = (over: Record<string, unknown> = {}) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm: 124, beatsPerBar: 4, segments: [SEG],
  coverage: 0.9, residualMs: 6, downbeatAgreement: 0.6, mainShare: 0.95, downbeatHalfbar: 0.7,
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
// A measured structure whose kicks come back `shifts` beats after its line,
// with a hard-kick shape the phrase rules read (quiet bars quiet, full bars
// loud).
function structureOf(shifts: number[], withMasks = true) {
  const masks = masksOf(shifts);
  const loud = masks.map((m) => pop(m) >= 3);
  const n = masks.length;
  return {
    version: 1, decodedMs: 340_000,
    bars: {
      ...barsOf(masks, withMasks),
      kick: loud.map((l) => (l ? 0 : -20)), bass: loud.map((l) => (l ? -2 : -25)), mid: loud.map((l) => (l ? -1 : -6)),
      high: Array(n).fill(-3), level: loud.map((l) => (l ? -1 : -8)), melody: Array(n).fill(6.5),
    },
  };
}
const idsFile = join(stateDir, 'kick-ids.txt');
writeFileSync(idsFile, '# kick sample\nphase\ntwo\nplain\n');
const apply = (dryRun = false, reportPath?: string) =>
  C.runGridApply({ revert: false, reembedMoved: false, dryRun, idsFile, ...(reportPath ? { reportPath } : {}) });
const tierOf = (id: string) => { clearPhraseReadyCache(); return phraseReadyTiers([{ id, duration: 340 }], 8).get(id); };
const readiness = (id: string) => {
  const rows = db.requireDb().prepare(T.TRANSITION_ROWS_SQL).all('', 1000) as Array<{ id: string }>;
  const r = rows.find((x) => x.id === id)!;
  return TP.readinessOf(T.factsOf(r as never), O.gridPolicyOptions());
};
const grid = (id: string) => db.getGrid(id)!;
const firstBar = (id: string) => (JSON.parse(cols(id).bars_json) as number[])[0];

test('G2 in the library: provisional, moved by the kicks, confirmed, rolled back', async () => {
  await settings.update({ audio: { barsFromKicks: false, barsOnMainSegment: false } });
  seed('phase');
  seed('plain', { downbeatAgreement: 0.95, downbeatHalfbar: null });
  const at = grid('phase').measuredAt;
  // Off: today's decision, nothing measured, nothing stored.
  assert.equal(cols('phase').bpm, 124);
  assert.deepEqual(JSON.parse(cols('phase').bars_json), HEAD_BARS);
  assert.deepEqual(facet('phase'), { status: 'unmeasurable', reason: 'no-bars' });
  assert.equal(db.structureGridOf(grid('phase'), db.gridHeadTempo('phase')), null);
  const offRun = apply();
  assert.doesNotMatch(offRun.summary, /kicks/);
  assert.equal(grid('phase').kickVerdict, null, 'off: no verdict is written');
  const plainBars = cols('plain').bars_json;

  // On: the structure facet measures it provisionally on the model's line.
  await settings.update({ audio: { barsFromKicks: true } });
  apply();
  assert.equal(facet('phase'), undefined, 'no longer no-bars');
  assert.ok(db.facetNeedsIds('structure').includes('phase'), 'the planner wants the provisional structure');
  const sg = db.structureGridOf(grid('phase'), db.gridHeadTempo('phase'))!;
  assert.deepEqual([sg.gridAt, sg.provisional, sg.segments[0].downbeatMs], [`${at}#k0`, true, 480]);
  assert.equal(cols('phase').bars_json, JSON.stringify(HEAD_BARS), 'bars still the head\'s');
  // The provisional structure (its kicks two beats after the line) is stored
  // like any other, and nothing reads it.
  db.writeStructureResult('phase', { structure: structureOf([2, 2, 2]) }, sg.gridAt);
  assert.equal(facet('phase')?.status, 'ok');
  assert.ok(!db.facetNeedsIds('structure').includes('phase'), 'settled');
  assert.equal(tierOf('phase'), 2, 'phrase-ready does not read it');
  assert.equal(readiness('phase').tier, 'beat');
  assert.equal(readiness('phase').part, 'bars-held', 'Transitions: still bars held');
  assert.equal(P.gridDecision(grid('phase'), db.gridHeadTempo('phase'), O.gridPolicyOptions()).bars, false, 'History: bars unsure');

  // grid-apply reads the kicks: two beats on, the bars written from there.
  const dryCsv = join(stateDir, 'kick-dry.csv');
  const dry = apply(true, dryCsv);
  assert.match(dry.summary, /bars from kicks: confirmed 0, moved 1,/);
  assert.equal(grid('phase').kickVerdict, null, 'a dry run writes nothing');
  const csv = readFileSync(dryCsv, 'utf8');
  assert.match(csv, /kick_group,kick_verdict,kick_shift,kick_entries,kick_why/);
  assert.match(csv, /,phase,accepted,2,\+0 c0 s3 o0 \| \+1 c0 s0 o3 \| \+2 c3 s0 o0 \| \+3 c0 s0 o3,the kicks put the line 2 beats later\r\n/);
  const run = apply();
  assert.match(run.summary, /bars from kicks: confirmed 0, moved 1, moved and confirmed 0/);
  assert.deepEqual([grid('phase').kickVerdict, grid('phase').kickShift, grid('phase').kickAt, grid('phase').barShift], ['accepted', 2, at, 2]);
  assert.equal(grid('phase').segments[0].downbeatMs, 480 + 2 * 483.871, 'getGrid hands out the moved line');
  assert.equal(firstBar('phase'), Math.round(480 + 2 * 483.871), 'bars from the moved downbeat');
  const bars = JSON.parse(cols('phase').bars_json) as number[];
  assert.ok(Math.abs(bars[1] - bars[0] - 4 * 483.871) < 1);
  assert.equal(P.gridDecision(grid('phase'), db.gridHeadTempo('phase'), O.gridPolicyOptions()).bars, true);
  // The provisional row is on the old line: due again, re-measured on the moved one.
  assert.ok(db.facetNeedsIds('structure').includes('phase'), 'the moved line is measured again');
  assert.equal(tierOf('phase'), 2, 'the provisional row is never read');
  const moved = db.structureGridOf(grid('phase'), db.gridHeadTempo('phase'))!;
  assert.deepEqual([moved.gridAt, moved.provisional, moved.segments[0].downbeatMs], [`${at}#k2`, false, 480 + 2 * 483.871]);
  assert.equal(readiness('phase').part, 'structure-older-grid');
  db.writeStructureResult('phase', { structure: structureOf([0, 0, 0]) }, moved.gridAt);
  // Its second pass confirms the line, and it is read.
  const second = apply();
  assert.match(second.summary, /moved and confirmed 1/);
  assert.equal(grid('phase').kickVerdict, 'accepted');
  assert.notEqual(tierOf('phase'), 2, 'phrase-ready reads the structure on the moved line');
  assert.notEqual(readiness('phase').part, 'bars-held');
  assert.equal(cols('plain').bars_json, plainBars, 'a trusted 4/4 grid is untouched');

  // Rollback: off refuses it at once; grid-apply writes today's bars back.
  await settings.update({ audio: { barsFromKicks: false } });
  assert.equal(tierOf('phase'), 2, 'refused at once');
  assert.equal(readiness('phase').part, 'bars-held');
  assert.equal(grid('phase').segments[0].downbeatMs, 480, 'the model\'s line again');
  const back = apply();
  assert.doesNotMatch(back.summary, /kicks/);
  assert.deepEqual(JSON.parse(cols('phase').bars_json), HEAD_BARS);
  assert.equal(cols('phase').bpm, 124);
  assert.deepEqual(facet('phase'), { status: 'unmeasurable', reason: 'no-bars' });
  assert.ok(!db.facetNeedsIds('structure').includes('phase'));
  // The verdict and the structure are kept, unread: on again, read at once.
  assert.deepEqual([grid('phase').kickVerdict, grid('phase').kickShift], ['accepted', 2]);
  await settings.update({ audio: { barsFromKicks: true } });
  assert.notEqual(tierOf('phase'), 2);
  apply();
  assert.equal(firstBar('phase'), Math.round(480 + 2 * 483.871));
  await settings.update({ audio: { barsFromKicks: false } });
  apply();
});

test('a moved line its own kicks do not confirm is held for good on that measurement', async () => {
  seed('unsure');
  writeFileSync(idsFile, 'unsure\n');
  await settings.update({ audio: { barsFromKicks: true } });
  apply();
  const at = grid('unsure').measuredAt;
  db.writeStructureResult('unsure', { structure: structureOf([2, 2]) }, `${at}#k0`);
  apply();
  assert.deepEqual([grid('unsure').kickVerdict, grid('unsure').kickShift], ['accepted', 2]);
  // Re-measured on the moved line, the kicks now say two beats on again.
  db.writeStructureResult('unsure', { structure: structureOf([2, 2]) }, `${at}#k2`);
  const r = apply();
  assert.match(r.summary, /unconfirmed 1/);
  assert.deepEqual([grid('unsure').kickVerdict, grid('unsure').kickShift], ['unconfirmed', null]);
  assert.deepEqual(JSON.parse(cols('unsure').bars_json), HEAD_BARS, 'the head\'s bars back');
  assert.deepEqual(facet('unsure'), { status: 'unmeasurable', reason: 'no-bars' }, 'never provisional again');
  assert.equal(db.structureGridOf(grid('unsure'), db.gridHeadTempo('unsure')), null);
  apply();
  assert.equal(grid('unsure').kickVerdict, 'unconfirmed', 'stable');
  // A new grid measurement starts over.
  db.writeGridResult('unsure', { grid: gridAnswer() });
  assert.ok(db.structureGridOf(grid('unsure'), db.gridHeadTempo('unsure'))?.provisional);
  await settings.update({ audio: { barsFromKicks: false } });
  writeFileSync(idsFile, 'phase\ntwo\nplain\n');
});

test('P6: a trusted 2-beat grid whose kicks say two beats off is held, never moved', async () => {
  seed('two', { beatsPerBar: 2, downbeatAgreement: 0.97, downbeatHalfbar: null });
  const at = grid('two').measuredAt;
  const gridBars = cols('two').bars_json;
  assert.notEqual(gridBars, JSON.stringify(HEAD_BARS), 'trusted: the grid\'s bars');
  // Its structure, measured today (no masks), straddles twice.
  db.writeStructureResult('two', { structure: structureOf([2, 2], false) }, at);
  assert.notEqual(tierOf('two'), 2, 'read today');
  await settings.update({ audio: { barsFromKicks: true } });
  const r = apply();
  assert.match(r.summary, /2-beat bars held 1 of 1 checked/);
  assert.equal(grid('two').kickVerdict, 'two-beats-off');
  assert.equal(grid('two').barShift, 0, 'never moved');
  assert.deepEqual(JSON.parse(cols('two').bars_json), HEAD_BARS, 'held: the head\'s bars');
  assert.equal(tierOf('two'), 2, 'its structure is not read');
  assert.deepEqual(facet('two'), { status: 'unmeasurable', reason: 'no-bars' });
  assert.equal(readiness('two').part, 'bars-held');
  // Off: trusted as today again.
  await settings.update({ audio: { barsFromKicks: false } });
  assert.notEqual(tierOf('two'), 2);
  apply();
  assert.equal(cols('two').bars_json, gridBars);
  // A clean one is kept.
  seed('two-ok', { beatsPerBar: 2, downbeatAgreement: 0.97, downbeatHalfbar: null });
  db.writeStructureResult('two-ok', { structure: structureOf([0, 0], false) }, grid('two-ok').measuredAt);
  await settings.update({ audio: { barsFromKicks: true } });
  writeFileSync(idsFile, 'two-ok\n');
  assert.match(apply().summary, /2-beat bars held 0 of 1 checked/);
  assert.equal(grid('two-ok').kickVerdict, 'kept');
  assert.notEqual(tierOf('two-ok'), 2);
  await settings.update({ audio: { barsFromKicks: false } });
});

test('the verdict columns round-trip and follow an id rotation', () => {
  seed('rot');
  db.setGridKick(db.requireDb(), 'rot', { shift: 3, verdict: 'accepted', at: 'x' });
  assert.deepEqual([grid('rot').kickShift, grid('rot').kickVerdict, grid('rot').kickAt], [3, 'accepted', 'x']);
  db.moveGridRow(db.requireDb(), 'rot', 'rot2');
  assert.deepEqual([db.getGrid('rot2')!.kickShift, db.getGrid('rot2')!.kickVerdict], [3, 'accepted']);
  db.setGridKick(db.requireDb(), 'rot2', null);
  assert.deepEqual([db.getGrid('rot2')!.kickShift, db.getGrid('rot2')!.kickVerdict, db.getGrid('rot2')!.kickAt], [null, null, null]);
  // The structure's per-beat masks round-trip, strict when present.
  assert.equal(db.parseStructureBars({ ...structureOf([0]).bars, beatKicks: [1] }), null);
  assert.deepEqual(db.parseStructureBars(structureOf([0]).bars)?.beatKicks, masksOf([0]));
  assert.equal(db.parseStructureBars(structureOf([0], false).bars)?.beatKicks, undefined);
});

test('a one-beat move is held, and one stored before the rule is refused at once', async () => {
  seed('onebeat');
  writeFileSync(idsFile, 'onebeat\n');
  await settings.update({ audio: { barsFromKicks: true } });
  apply();
  const at = grid('onebeat').measuredAt;
  // The kicks put the line one beat later: held, never moved.
  db.writeStructureResult('onebeat', { structure: structureOf([1, 1]) }, `${at}#k0`);
  const r = apply();
  assert.match(r.summary, /held 1/);
  assert.deepEqual([grid('onebeat').kickVerdict, grid('onebeat').kickShift], ['held', null]);
  assert.equal(tierOf('onebeat'), 2, 'its structure is not read');
  // A +3 move stored before the rule: its moved structure is not read, and
  // grid-apply stores it as held.
  db.setGridKick(db.requireDb(), 'onebeat', { shift: 3, verdict: 'accepted', at });
  db.writeStructureResult('onebeat', { structure: structureOf([0, 0]) }, `${at}#k3`);
  assert.equal(tierOf('onebeat'), 2, 'refused before grid-apply runs');
  apply();
  assert.deepEqual([grid('onebeat').kickVerdict, grid('onebeat').kickShift], ['held', null]);
  assert.deepEqual(JSON.parse(cols('onebeat').bars_json), HEAD_BARS, 'the head\'s bars');
  await settings.update({ audio: { barsFromKicks: false } });
  writeFileSync(idsFile, 'phase\ntwo\nplain\n');
});
