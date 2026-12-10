// The stored percussion phase against the operator's ear: the 15 Hot Mix seams
// he judged blind (10 Dec 2026, an offset sweep per seam), as the branch's
// planner replays them from the aired inputs, with each side's stored windows
// as the branch measured them from the audio (fixtures/
// percussion-phase-baseline.json, titles only). Per seam, N is the new
// version's offset from the one that aired, in his sign (+ = incoming later):
// -(new correction - aired correction).
//
// What it pins:
//   - the policy reaches the same choice the offline replay recorded;
//   - every seam the live check corrected keeps its correction (no move);
//   - 11 of the 13 seams the percussion measure explains land within 10 ms of
//     his accepted window: the three the live check refused and the stored
//     values decide (9 After Work -> Africanism, 10 Beacht -> On My Knees,
//     13 Bleu Cobalt -> Let Me In move into or near it), and every seam the
//     live check corrected;
//   - the misses are known: 1 Rodar -> The Global Spoof (it leaves through
//     Rodar's last 16 bars, the `end` window the operator's blind test turned
//     down, so it stays as aired: the fixture keeps that window, as a row
//     stored before it was dropped, and the policy ignores it; with it the
//     seam moved 28.5 of the 40 ms he wanted), 7 Signed My Name -> Rodar (the
//     outgoing track's end re-locks its grid 37 ms off line, so its tail
//     reads no single value and the seam stays as aired), and the two seams
//     no onset measure explains (3, 12; ANALYSIS.md in the fork's tracker
//     workspace);
//   - no seam is moved further from his window than it aired.
// Run: `npm test -- percussion-phase-stored`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStoredPhase, seamPhaseOf, type StoredPhase } from '../src/music/percussion-phase-policy.js';

const here = dirname(fileURLToPath(import.meta.url));
interface Pair {
  pair: number; outgoing: string; incoming: string; phrased: boolean;
  live: { ok: true; ms: number } | { ok: false; why: string } | null;
  r: number; q: number; aBeats: [number, number, number]; bBeats: [number, number, number];
  a: Record<string, unknown> | null; b: Record<string, unknown> | null;
  accepted: [number, number]; explained: boolean;
  replay: { source: string; lateSec?: number; cueShiftSec?: number; windows?: string[]; reason?: string | null };
}
const { pairs } = JSON.parse(readFileSync(join(here, 'fixtures', 'percussion-phase-baseline.json'), 'utf8')) as { pairs: Pair[] };
const beats = ([first, step, n]: [number, number, number]) => Array.from({ length: n }, (_, k) => Math.round((first + k * step) * 1e4) / 1e4);
// Through the stored JSON's own parser, as the seam reads a row.
const phase = (p: Record<string, unknown> | null): StoredPhase | null => (p ? parseStoredPhase(JSON.stringify({ v: 1, ...p })) : null);

function judge(p: Pair) {
  const live = p.live?.ok ? { ok: true as const, lateSec: p.live.ms / 1000, cueShiftSec: (p.live.ms / 1000) * p.r }
    : p.live ? { ok: false as const, reason: p.live.why } : null;
  const choice = seamPhaseOf({ live, a: phase(p.a), b: phase(p.b), aBeats: beats(p.aBeats), bBeats: beats(p.bBeats), r: p.r, q: p.q });
  const aired = p.live?.ok ? p.live.ms : 0;
  const now = choice.source === 'live' ? choice.lateSec * 1000
    : choice.source === 'stored' ? (choice.cueShiftSec ? choice.lateSec * 1000 : 0) : aired;
  const N = -(now - aired);
  const [lo, hi] = p.accepted;
  const dist = (x: number) => Math.max(lo - x, x - hi, 0);
  return { choice, N, dist: dist(N), airedDist: dist(0) };
}

test('the fixture: 15 judged seams, titles only', () => {
  assert.equal(pairs.length, 15);
  assert.deepEqual(pairs.filter((p) => !p.explained).map((p) => p.pair), [3, 12]);
  for (const p of pairs) assert.ok(!('id' in p) && !JSON.stringify(p).includes('Id"'), 'no track ids');
});

test('the policy reaches the choice the replay recorded', () => {
  for (const p of pairs) {
    const { choice } = judge(p);
    assert.equal(choice.source, p.replay.source, `pair ${p.pair}`);
    if (choice.source !== 'none') {
      assert.ok(Math.abs(choice.lateSec - p.replay.lateSec!) < 1e-6, `pair ${p.pair}`);
      assert.equal(choice.cueShiftSec === 0, p.replay.cueShiftSec === 0, `pair ${p.pair}`);
    }
    if (choice.source === 'stored') assert.deepEqual(choice.windows, p.replay.windows, `pair ${p.pair}`);
  }
});

test('a seam the live check corrected keeps its correction', () => {
  const corrected = pairs.filter((p) => p.live?.ok);
  assert.equal(corrected.length, 10);
  for (const p of corrected) assert.equal(judge(p).N + 0, 0, `pair ${p.pair}`);
});

test('11 of the 13 explained seams land within 10 ms of the accepted window; the misses are the known ones', () => {
  const within = pairs.filter((p) => p.explained && judge(p).dist <= 10).map((p) => p.pair);
  assert.deepEqual(within, [2, 4, 5, 6, 8, 9, 10, 11, 13, 14, 15]);
  // Where the stored values decide.
  const stored = Object.fromEntries(pairs.filter((p) => judge(p).choice.source === 'stored').map((p) => [p.pair, Math.round(judge(p).N * 10) / 10 + 0]));
  assert.deepEqual(stored, { 9: -19.5, 10: 0, 13: 27.3 });
  // 1: its outgoing end window is never read, so as aired; 7: no stored value (its end re-locks).
  assert.ok('end' in pairs[0].a! && judge(pairs[0]).choice.source === 'none' && judge(pairs[0]).N === 0);
  assert.equal(judge(pairs[6]).choice.source, 'none');
});

test('no seam moves further from the operator\'s window than it aired', () => {
  for (const p of pairs) {
    const j = judge(p);
    assert.ok(j.dist <= j.airedDist + 1e-9, `pair ${p.pair}: ${j.dist} vs ${j.airedDist}`);
  }
});
