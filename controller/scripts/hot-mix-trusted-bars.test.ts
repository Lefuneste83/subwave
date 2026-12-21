// DJ Hot Mix on trusted bars only (music/hot-mix-bars-policy.ts): with
// `audio.hotMixTrustedBarsOnly` (on by default on this fork) a side whose bar
// line the grid policy holds, and with `audio.hotMixFourBeatBarsOnly` (off by
// default) a side read as other than four beats a bar, takes the safe
// transition instead of a beat mix on its stored downbeats.
//
// Pinned here:
//   - the policy: trusted 4-beat bars pass; held bars (downbeat agreement,
//     the kicks' two-beats-off hold) are refused by the first switch alone, a
//     2-beat grid by the second alone; the outgoing side named first; nothing
//     refused with both off;
//   - the booth sentence becomes `bars-unsure-out` / `bars-unsure-in`;
//   - the planner: a held side gets the safe transition (phrase mix on or
//     off) under the first switch, a 2-beat side under the second only, a
//     trusted pair is still planned, and with both off every pair is planned
//     on its stored downbeats as before (the rollback);
//   - Library → Transitions counts the same tracks as safe under the same
//     switches;
//   - the settings: the first on and the second off when absent, a saved
//     value of each surviving a cold load.
// Run: npm test -- hot-mix-trusted-bars

import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';
import { coldLoadSettings } from './test-utils/settings.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-hot-mix-trusted-bars-'));
process.env.STATE_DIR = stateDir;

const settings = await import('../src/settings.js');
const db = await import('../src/music/library-db.js');
const { queue } = await import('../src/broadcast/queue.js');
const { sideBarsOf, seamBarsRefusal, barsRulesOf, NO_BARS_RULES } = await import('../src/music/hot-mix-bars-policy.js');
const { hotMixReasonOf } = await import('../src/music/hot-mix-reason.js');
const { readinessOf } = await import('../src/music/transition-readiness-policy.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close();
  await removeTempDir(stateDir);
});

type Answer = import('../src/music/library-db/grid.js').GridAnswer;
const answer = (bpm: number, anchorMs: number, o: Partial<Answer> = {}) => ({
  version: 1, engine: 'beat_this', model: 'final0', bpm, beatsPerBar: 4,
  segments: [{ anchorMs, periodUs: Math.round(60e6 / bpm), beats: 600, downbeatMs: anchorMs }],
  coverage: 0.97, residualMs: 5, downbeatAgreement: 0.9, mainShare: 0.99, decodedMs: 300_000, ...o,
}) as Answer;

// ── The policy ─────────────────────────────────────────────────────────────

const AT = '2026-11-01T00:00:00.000Z';
const shape = (o: Record<string, unknown> = {}) => ({
  status: 'ok' as const, bpm: 124, beatsPerBar: 4, decodedMs: 340_000, coverage: 0.98, downbeatAgreement: 0.9,
  segments: [{ anchorMs: 480, periodUs: 483871, beats: 700, downbeatMs: 480 }], measuredAt: AT, ...o,
}) as never;

const TRUSTED = { trustedBarsOnly: true, fourBeatBarsOnly: false };
const FOUR = { trustedBarsOnly: false, fourBeatBarsOnly: true };
const BOTH = { trustedBarsOnly: true, fourBeatBarsOnly: true };
const HELD = { downbeatAgreement: 0.6, downbeatHalfbar: 0.95, downbeatPhase: 'majority', downbeatDropDb: 3 };

test('the trusted-bars rule refuses held bars only; a 2-beat grid passes it', () => {
  assert.deepEqual(sideBarsOf(shape(), null, TRUSTED), { trusted: true });
  const held = sideBarsOf(shape(HELD), null, TRUSTED);
  assert.equal(held.trusted, false);
  assert.ok(!held.trusted && held.kind === 'held');
  assert.match(!held.trusted ? held.detail : '', /^downbeat agreement 0\.6, half-bar 0\.95, no clear drop$/);
  assert.deepEqual(sideBarsOf(shape({ beatsPerBar: 2 }), null, TRUSTED), { trusted: true });
  // A grid with no tempo trusted says the tempo's reasons.
  const loose = sideBarsOf(shape({ coverage: 0.4 }), null, TRUSTED);
  assert.ok(!loose.trusted && /^coverage 0\.4/.test(loose.detail), JSON.stringify(loose));
});

test('the four-beat rule refuses a 2-beat grid only; held bars pass it', () => {
  assert.deepEqual(sideBarsOf(shape(), null, FOUR), { trusted: true });
  assert.deepEqual(sideBarsOf(shape({ beatsPerBar: 2 }), null, FOUR), { trusted: false, kind: 'not-four', detail: 'the grid reads 2 beats a bar' });
  assert.deepEqual(sideBarsOf(shape({ beatsPerBar: 3 }), null, FOUR), { trusted: false, kind: 'not-four', detail: 'the grid reads 3 beats a bar' });
  assert.deepEqual(sideBarsOf(shape(HELD), null, FOUR), { trusted: true });
});

test('both rules: a held side is named held first; both off refuse nothing', () => {
  assert.equal((sideBarsOf(shape({ ...HELD, beatsPerBar: 2 }), null, BOTH) as { kind?: string }).kind, 'held');
  assert.equal((sideBarsOf(shape({ beatsPerBar: 2 }), null, BOTH) as { kind?: string }).kind, 'not-four');
  for (const g of [shape(HELD), shape({ beatsPerBar: 2 }), shape({ coverage: 0.4 })]) {
    assert.deepEqual(sideBarsOf(g, null, NO_BARS_RULES), { trusted: true });
  }
});

test('the switches are read from settings.audio, only a true turning a rule on', () => {
  assert.deepEqual(barsRulesOf(undefined), NO_BARS_RULES);
  assert.deepEqual(barsRulesOf({ hotMixTrustedBarsOnly: true }), TRUSTED);
  assert.deepEqual(barsRulesOf({ hotMixFourBeatBarsOnly: true }), FOUR);
  assert.deepEqual(barsRulesOf({ hotMixTrustedBarsOnly: true, hotMixFourBeatBarsOnly: 'yes' }), TRUSTED);
});

test('the kicks\' two-beats-off hold on a 2-beat grid is a held side (barsFromKicks on)', () => {
  const g = shape({ beatsPerBar: 2, kickVerdict: 'two-beats-off', kickAt: AT, kickShift: null });
  const s = sideBarsOf(g, null, TRUSTED, { barsFromKicks: true });
  assert.ok(!s.trusted && s.kind === 'held' && /the kicks say the four-beat bars run two beats off/.test(s.detail), JSON.stringify(s));
});

test('the seam names the outgoing side first', () => {
  const ok = { trusted: true } as const;
  const held = { trusted: false, kind: 'held', detail: 'downbeat agreement 0.6' } as const;
  const two = { trusted: false, kind: 'not-four', detail: 'the grid reads 2 beats a bar' } as const;
  assert.equal(seamBarsRefusal(ok, ok), null);
  assert.equal(seamBarsRefusal(held, two), "the outgoing track's bar line is not trusted (downbeat agreement 0.6)");
  assert.equal(seamBarsRefusal(ok, two), "the incoming track's bar line is not trusted (the grid reads 2 beats a bar)");
});

test('the booth sentence is a bars-unsure code, whatever its detail says', () => {
  assert.equal(hotMixReasonOf("the outgoing track's bar line is not trusted (downbeat agreement 0.6)"), 'bars-unsure-out');
  assert.equal(hotMixReasonOf("the incoming track's bar line is not trusted (the grid reads 2 beats a bar)"), 'bars-unsure-in');
  assert.equal(hotMixReasonOf("the incoming track's bar line is not trusted (coverage 0.4, grid 124 vs head 62 BPM (x2.00); 240 BPM, above 200: possibly double time)"), 'bars-unsure-in');
});

// ── Library → Transitions ──────────────────────────────────────────────────

test('Transitions: a held bar line is safe under the trusted-bars switch, a 2-beat one under the four-beat switch', () => {
  const g = (o: Record<string, unknown>) => ({
    status: 'ok', applied: 1, bpm: 124, beatsPerBar: 4, segments: [{ anchorMs: 480, periodUs: 483871, beats: 700, downbeatMs: 480 }],
    coverage: 0.98, downbeatAgreement: 0.9, downbeatHalfbar: null, downbeatDropDb: null, downbeatPhase: null,
    decodedMs: 340_000, measuredAt: AT, ...o,
  }) as never;
  const held = { bpm: 124, grid: g({ downbeatAgreement: 0.6 }), structure: null };
  const half = { bpm: 124, grid: g({ downbeatAgreement: 0.6, downbeatHalfbar: 0.95, downbeatPhase: 'majority', downbeatDropDb: 3 }), structure: null };
  const two = { bpm: 124, grid: g({ beatsPerBar: 2 }), structure: null };
  const fine = { bpm: 124, grid: g({}), structure: null };
  const tp = (f: typeof held, r?: typeof TRUSTED) => { const x = readinessOf(f, {}, r); return [x.tier, x.part]; };
  assert.deepEqual(tp(held), ['beat', 'bars-held']);
  assert.deepEqual(tp(held, TRUSTED), ['safe', 'bars-held']);
  assert.deepEqual(tp(held, FOUR), ['beat', 'bars-held']);
  assert.deepEqual(tp(half, TRUSTED), ['safe', 'bars-half-bar']);
  assert.equal(tp(two)[0], 'beat');
  assert.equal(tp(two, TRUSTED)[0], 'beat');
  assert.deepEqual(tp(two, FOUR), ['safe', 'bars-not-four']);
  assert.deepEqual(tp(two, BOTH), ['safe', 'bars-not-four']);
  assert.deepEqual(tp(fine, BOTH), ['beat', 'structure-not-measured']);
});

// ── The setting ────────────────────────────────────────────────────────────

test('the trusted-bars setting: on when absent, a saved false survives a cold load, and a true one too', async () => {
  assert.equal((await coldLoadSettings({})).audio.hotMixTrustedBarsOnly, true);
  assert.equal((await coldLoadSettings({ audio: { hotMixTrustedBarsOnly: 'yes' } })).audio.hotMixTrustedBarsOnly, true, 'malformed: the default');
  await settings.update({ audio: { hotMixTrustedBarsOnly: false } } as never);
  assert.equal(settings.get().audio.hotMixTrustedBarsOnly, false, 'applies at once');
  const { setCache } = await import('../src/settings/store.js');
  setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.hotMixTrustedBarsOnly, false, 'the rollback survives a restart');
  await settings.update({ audio: { hotMixTrustedBarsOnly: true } } as never);
  setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.hotMixTrustedBarsOnly, true);
});

test('the four-beat setting: off when absent or malformed, a saved true survives a cold load, and a false one too', async () => {
  assert.equal((await coldLoadSettings({})).audio.hotMixFourBeatBarsOnly, false);
  assert.equal((await coldLoadSettings({ audio: { hotMixFourBeatBarsOnly: 'yes' } })).audio.hotMixFourBeatBarsOnly, false, 'malformed: off');
  assert.equal((await coldLoadSettings({ audio: { hotMixFourBeatBarsOnly: true } })).audio.hotMixFourBeatBarsOnly, true);
  await settings.update({ audio: { hotMixFourBeatBarsOnly: true } } as never);
  assert.equal(settings.get().audio.hotMixFourBeatBarsOnly, true, 'applies at once');
  const { setCache } = await import('../src/settings/store.js');
  setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.hotMixFourBeatBarsOnly, true, 'survives a restart');
  assert.equal(settings.get().audio.hotMixTrustedBarsOnly, true, 'the other switch untouched');
  await settings.update({ audio: { hotMixFourBeatBarsOnly: false } } as never);
  setCache(null);
  await settings.load();
  assert.equal(settings.get().audio.hotMixFourBeatBarsOnly, false);
});

// ── The planner ────────────────────────────────────────────────────────────

function track(id: string, bpm: number, anchorMs: number, o: Partial<Answer> = {}) {
  db.upsertTrackMeta(id, { title: id, artist: 'A', album: id, duration: 300 } as never);
  db.writeGrid(id, answer(bpm, anchorMs, o));
  return { id, title: id, artist: 'A', album: id, duration: 300 };
}
const A = track('out-120', 120, 500);
const B = track('in-123', 123, 200);
const H = track('held-122', 122, 200, { downbeatAgreement: 0.6, downbeatHalfbar: 0.95, downbeatPhase: 'majority', downbeatDropDb: 3 } as never);
const T = track('two-121', 121, 300, { beatsPerBar: 2 });

async function onAir(rules: { trustedBarsOnly: boolean; fourBeatBarsOnly: boolean }, hotMix: Record<string, unknown> = { enabled: true }) {
  await settings.load();
  const personaId = settings.get().personas[0].id;
  const week: Record<number, (string | null)[]> = {};
  for (let d = 0; d < 7; d++) week[d] = Array(24).fill('mix');
  await settings.update({
    shows: [{ id: 'mix', name: 'Late Mix', topic: 'techno', personaId, hotMix }],
    schedule: week,
    audio: { hotMixTrustedBarsOnly: rules.trustedBarsOnly, hotMixFourBeatBarsOnly: rules.fourBeatBarsOnly },
  } as never);
}
const pairOf = (a: typeof A, b: typeof A) => {
  const item = { track: { ...a } } as never as Parameters<typeof queue.planHotMixSeam>[0];
  const successor = { track: { ...b } } as never as Parameters<typeof queue.planHotMixSeam>[1];
  queue.current = null;
  queue.upcoming = [item, successor];
  return { item, successor };
};
const plan = (p: ReturnType<typeof pairOf>) =>
  queue.planHotMixSeam(p.item, p.successor, { trim: { cueInSec: null, cueOutSec: null }, endSecs: [300], boundaryCueSec: null });
const log = () => queue.djLog.map((l) => l.message).join('\n');

beforeEach(() => {
  queue._hotMixStretchBuilt = async () => true;
  queue._hotMixBassBuilt = async () => true;
  queue._hotMixSafeBuilt = async () => true;
  queue._hotMixPotsBuilt = async () => false;
  queue.djLog.length = 0;
});

test('a trusted pair is still beat-mixed', async () => {
  await onAir(BOTH);
  const p = pairOf(A, B);
  await plan(p);
  assert.ok(p.item.mixOut && p.successor.mixIn, log());
  assert.equal(p.item.safeOut, undefined);
});

test('an incoming side with held bars takes the safe transition, and the booth says why', async () => {
  await onAir(TRUSTED);
  const p = pairOf(A, H);
  await plan(p);
  assert.equal(p.item.mixOut, undefined, log());
  assert.ok(p.item.safeOut, log());
  assert.equal(p.successor.hotMixWhy, 'bars-unsure-in');
  assert.ok(queue.djLog.some((l) => /^Hot Mix: safe transition "out-120" → "held-122" \(the incoming track's bar line is not trusted \(downbeat agreement 0\.6, half-bar 0\.95, no clear drop\)\): outgoing bass out/.test(l.message)), log());
});

test('the trusted-bars switch alone (the default) still beat-mixes a 2-beat side', async () => {
  await onAir(TRUSTED);
  const p = pairOf(T, B);
  await plan(p);
  assert.ok(p.item.mixOut && p.successor.mixIn, log());
  assert.equal(p.item.safeOut, undefined);
});

test('the four-beat switch: an outgoing side read as 2 beats a bar takes the safe transition', async () => {
  await onAir(FOUR);
  const p = pairOf(T, B);
  await plan(p);
  assert.equal(p.item.mixOut, undefined, log());
  assert.ok(p.item.safeOut, log());
  assert.equal(p.successor.hotMixWhy, 'bars-unsure-out');
  assert.ok(queue.djLog.some((l) => /safe transition .*\(the outgoing track's bar line is not trusted \(the grid reads 2 beats a bar\)\)/.test(l.message)), log());
});

test('the four-beat switch alone still beat-mixes a held side', async () => {
  await onAir(FOUR);
  const p = pairOf(A, H);
  await plan(p);
  assert.ok(p.item.mixOut && p.successor.mixIn, log());
  assert.equal(p.item.safeOut, undefined);
});

test('the phrase mix asks the same: a held side never reaches the phrase window', async () => {
  await onAir(TRUSTED, { enabled: true, phraseMix: true });
  const p = pairOf(A, H);
  await plan(p);
  assert.equal(p.item.mixOut, undefined, log());
  assert.ok(p.item.safeOut, log());
  assert.ok(!queue.djLog.some((l) => /phrase mix not used/.test(l.message)), log());
});

test('both switches off (the rollback): a held or 2-beat side is beat-mixed on its stored downbeats, as before', async () => {
  await onAir(NO_BARS_RULES);
  let p = pairOf(A, H);
  await plan(p);
  assert.ok(p.item.mixOut && p.successor.mixIn, log());
  assert.equal(p.item.safeOut, undefined);
  p = pairOf(T, B);
  await plan(p);
  assert.ok(p.item.mixOut && p.successor.mixIn, log());
});
