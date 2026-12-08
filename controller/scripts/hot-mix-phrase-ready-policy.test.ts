// A Hot Mix show's phrase-ready preference on its own (music/phrase-ready-
// policy.ts): the three tiers judged on the planner's own incoming-side check,
// the preference that never drops a candidate, and the switch that is off
// unless the show sets it (absent, false and malformed alike).
// Run: `npm test -- hot-mix-phrase-ready-policy`.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PHRASE_READY_CLAUSE, phraseReadyBarsOf, phraseReadyClause, phraseReadyVerdict, preferPhraseReady,
  type PhraseReadyFacts, type PhraseReadyTier,
} from '../src/music/phrase-ready-policy.js';
import { planPhraseWindow } from '../src/music/phrase-mix-policy.js';
import { rawFullBars, structurePoints } from '../src/music/structure-policy.js';
import type { StructureBars } from '../src/music/library-db/structure.js';
import { repairHotMix, showSchema } from '../src/schemas/show.js';

const GRID_AT = '2026-12-01T10:00:00.000Z';

// `bars` four-beat bars of 2 s from 0.5 s, the full section (hard kick, bass,
// mids) on bars first..last and on any extra [from, to] runs, quiet elsewhere:
// structurePoints reads the first hard kick on `first`.
function bars(n: number, first: number, last: number, extra: Array<[number, number]> = []): StructureBars {
  const full = (i: number) => (i + 1 >= first && i + 1 <= last) || extra.some(([a, z]) => i + 1 >= a && i + 1 <= z);
  const arr = (on: number, off: number) => Array.from({ length: n }, (_, i) => (full(i) ? on : off));
  return {
    runs: [[500, 2_000_000, n]],
    kick: arr(0, -20), kicks: arr(4, 0), bass: arr(0, -30), mid: arr(0, -20),
    high: arr(-6, -20), level: arr(0, -20), melody: arr(10, 10),
  };
}

const facts = (b: StructureBars | null, over: Partial<PhraseReadyFacts> = {}): PhraseReadyFacts => ({
  gridStatus: 'ok', gridMeasuredAt: GRID_AT,
  structure: b ? { status: 'ok', gridAt: GRID_AT, bars: b } : null,
  cueInSec: 0,
  ...over,
});

const INTRO_64 = bars(150, 65, 140);       // a DJ intro: 64 bars before the kick
const INTRO_4 = bars(150, 5, 140);         // 4 bars before the kick
const INTRO_8 = bars(150, 9, 140);         // exactly 8 bars, entry on bar 1 (0.5 s)
// A 12-bar groove on bars 1-12, a breakdown, the main section from bar 41: the
// entry 8 bars before its kick would skip the opening groove.
const SKIPS_FULL = bars(150, 41, 140, [[1, 12]]);

test('tier 0: a structure measured on the current grid and an intro the planner enters on', () => {
  assert.deepEqual(phraseReadyVerdict(facts(INTRO_64), 8), { tier: 0, why: 'intro fits' });
  assert.equal(phraseReadyVerdict(facts(INTRO_64), 32).tier, 0);
  assert.equal(phraseReadyVerdict(facts(INTRO_8), 8).tier, 0);
});

test('tier 2: no structure, a failed one, one measured on an older grid, or no beat grid', () => {
  assert.deepEqual(phraseReadyVerdict(facts(null), 8), { tier: 2, why: 'not-measured' });
  assert.equal(phraseReadyVerdict(facts(INTRO_64, { structure: { status: 'failed', gridAt: GRID_AT, bars: null } }), 8).tier, 2);
  assert.equal(phraseReadyVerdict(facts(INTRO_64, { structure: { status: 'unmeasurable', gridAt: GRID_AT, bars: null } }), 8).tier, 2);
  assert.deepEqual(
    phraseReadyVerdict(facts(INTRO_64, { structure: { status: 'ok', gridAt: '2026-11-01T00:00:00.000Z', bars: INTRO_64 } }), 8),
    { tier: 2, why: 'older-grid' },
  );
  assert.equal(phraseReadyVerdict(facts(INTRO_64, { gridStatus: 'failed' }), 8).tier, 2);
  assert.equal(phraseReadyVerdict(facts(INTRO_64, { gridStatus: null, gridMeasuredAt: null }), 8).tier, 2);
});

test('tier 1: a short intro, an entry that would skip full bars, one under the silence trim', () => {
  const short = phraseReadyVerdict(facts(INTRO_4), 8);
  assert.equal(short.tier, 1);
  assert.match(short.why, /fewer than 8 bars before its first hard kick/);
  const skips = phraseReadyVerdict(facts(SKIPS_FULL), 8);
  assert.equal(skips.tier, 1);
  assert.match(skips.why, /would skip the incoming track's full bars/);
  // Eight bars before the kick fit from the top, not once the trim starts the
  // track 3 s in: the entry would fall before it.
  const trimmed = phraseReadyVerdict(facts(INTRO_8, { cueInSec: 3 }), 8);
  assert.equal(trimmed.tier, 1);
  assert.match(trimmed.why, /silence trim leaves fewer than 8 bars/);
  // A track with no full section at all has a structure but nothing to enter on.
  const flat = bars(150, 200, 0);
  assert.equal(phraseReadyVerdict(facts(flat), 8).tier, 1);
});

test('the tier agrees with the planner on every fixture: tier 0 exactly when it places a window', () => {
  const a = bars(150, 20, 100);
  const aPoints = structurePoints(a);
  for (const [b, cueInSec] of [[INTRO_64, 0], [INTRO_4, 0], [INTRO_8, 0], [INTRO_8, 3], [SKIPS_FULL, 0]] as const) {
    for (const phraseBars of [8, 16, 32]) {
      const tier = phraseReadyVerdict(facts(b, { cueInSec }), phraseBars).tier;
      const planned = planPhraseWindow({
        bars: phraseBars,
        a: { points: aPoints, runs: a.runs, rawFull: rawFullBars(a), cueInSec: 0, endSec: 0.5 + 2 * 150 },
        b: { points: structurePoints(b), runs: b.runs, cueInSec },
      });
      assert.equal(tier === 0, planned.ok, `${phraseBars} bars, cue-in ${cueInSec}: ${JSON.stringify(planned)}`);
    }
  }
});

test('the preference never drops a candidate, keeps the order within a tier, and returns a fresh array', () => {
  const items = ['a2', 'b0', 'c1', 'd0', 'e2', 'f1'];
  const tierOf = (s: string) => Number(s[1]) as PhraseReadyTier;
  const out = preferPhraseReady(items, tierOf);
  assert.deepEqual(out, ['b0', 'd0', 'c1', 'f1', 'a2', 'e2']);
  assert.deepEqual([...out].sort(), [...items].sort());
  const same = ['x0', 'y0'];
  const kept = preferPhraseReady(same, () => 0);
  assert.deepEqual(kept, same);
  assert.notEqual(kept, same, 'never the input array');
  assert.notEqual(preferPhraseReady([], () => 0), preferPhraseReady([], () => 0));
  assert.deepEqual(items, ['a2', 'b0', 'c1', 'd0', 'e2', 'f1'], 'the input is untouched');
});

test('the switch: on only with Hot Mix, its phrase mix and preferPhraseReady true', () => {
  const on = { enabled: true, phraseMix: true, preferPhraseReady: true, phraseBars: 16 };
  assert.equal(phraseReadyBarsOf({ hotMix: on }), 16);
  assert.equal(phraseReadyBarsOf({ hotMix: { ...on, phraseBars: undefined } }), 8);
  assert.equal(phraseReadyBarsOf({ hotMix: { ...on, preferPhraseReady: undefined } }), null);
  assert.equal(phraseReadyBarsOf({ hotMix: { ...on, preferPhraseReady: false } }), null);
  assert.equal(phraseReadyBarsOf({ hotMix: { ...on, preferPhraseReady: 'yes' } }), null);
  assert.equal(phraseReadyBarsOf({ hotMix: { ...on, phraseMix: false } }), null);
  assert.equal(phraseReadyBarsOf({ hotMix: { ...on, enabled: false } }), null);
  assert.equal(phraseReadyBarsOf({}), null);
  assert.equal(phraseReadyBarsOf(null), null);
  assert.equal(phraseReadyClause({ hotMix: on }), PHRASE_READY_CLAUSE);
  assert.equal(phraseReadyClause({ hotMix: { ...on, preferPhraseReady: false } }), '');
  assert.equal(phraseReadyClause(null), '');
  // One short clause: under ~40 tokens.
  assert.ok(PHRASE_READY_CLAUSE.trim().split(/\s+/).length <= 25, PHRASE_READY_CLAUSE);
});

test('stored only when on: absent, false and malformed leave no key, so a saved show keeps its bytes', () => {
  const schema = showSchema({ personaIds: null, moodNames: null, themeIds: null, minTrackSeconds: null });
  const show = (hotMix: unknown) => schema.parse({ id: 's', name: 'Mix', personaId: 'host', hotMix }).hotMix;
  for (const v of [undefined, false, 'true', 1, null]) {
    const parsed = show({ enabled: true, phraseMix: true, ...(v === undefined ? {} : { preferPhraseReady: v }) });
    assert.equal('preferPhraseReady' in parsed, false, `schema, ${String(v)}`);
    assert.equal('preferPhraseReady' in repairHotMix({ enabled: true, phraseMix: true, preferPhraseReady: v }), false, `repair, ${String(v)}`);
  }
  assert.equal(show({ enabled: true, phraseMix: true, preferPhraseReady: true }).preferPhraseReady, true);
  assert.equal(repairHotMix({ enabled: true, preferPhraseReady: true }).preferPhraseReady, true);
  assert.equal('preferPhraseReady' in show(undefined), false);
  assert.equal(JSON.stringify(show({ enabled: true, phraseMix: true })), JSON.stringify(show({ enabled: true, phraseMix: true, preferPhraseReady: false })));
});
