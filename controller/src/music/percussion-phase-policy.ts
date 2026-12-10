// Stored percussion phase (audio.percussionPhaseStored, off by default): where
// a track's on-beat percussion sits against its grid in the windows a Hot Mix
// seam plays it through (its head coming in, its tail going out), measured
// once at analysis time
// (`npm run perc-phase`, music/percussion-phase-cli.ts) and stored beside the
// structure (library-db/structure.ts, `perc_*`). Pure: the folds in, the
// stored value or the seam's choice out.
//
// Why stored, and why sub-windows. The seam's live check (percussion-phase.ts)
// folds the overlap's 32-64 beats at once and trusts the fold only when its
// peak holds PEAK_MIN_SHARE of them. That peak is 1-2 ms wide, so the share
// measures how sample-tight the percussion repeats against the grid's period,
// not how clear it is: a 0.01 % period error, or a slightly loose groove,
// smears it under 0.35 while every 16 beats of the same overlap read the same
// offset clearly. On the operator's 15 judged seams the gate refused the four
// largest errors (25-49 ms) it had measured right; across 200 seeded
// phrase-ready tracks it refused 16 of the 19 tracks whose percussion sits
// more than 15 ms from the library's norm. Folded over 16-beat sub-windows
// instead and summarised robustly (robustPhase), a per-track value predicts
// the operator's accepted offset within 10 ms on 13 of 15 seams
// (tmp/seam-baseline/ANALYSIS.md in the fork's tracker workspace).
//
// The rule (robustPhase): fold each run of SUB_BEATS consecutive grid beats
// (the percussion-phase.ts fold, unchanged); keep a sub-window whose peak
// holds at least SUB_MIN_SHARE of its beats and sits within SUB_ON_BEAT_SEC
// of the grid (16th-note hats read a quarter beat early, ~-117 ms at 128 BPM:
// not an on-beat point); drop kept values more than OUTLIER_SEC from their
// median (a sub-window that switched element); the window is measured only
// with at least MIN_KEPT left whose spread is at most SPREAD_MAX_SEC, its
// value their median. Anything else is unmeasured, never a guess.
//
// The windows (phaseWindowsOf), in the structure's bars (structure-policy.ts
// points), are the ones the planner plays each side through: the HEAD
// windows for a track coming in, the TAIL window for one going out.
//   entry  (head) the ENTRY_BARS bars before the first hard kick: the phrase
//          mix enters L <= 16 bars before that kick;
//   open   (head) the track's first EDGE_BARS bars: the searched beat mix
//          enters on a downbeat within 30 s of the cue-in;
//   exit   (tail) EXIT_BEFORE_BARS bars up to and EXIT_AFTER_BARS after the
//          last hard kick: the phrase mix leaves after that kick or a phrase
//          or two before it.
// Replayed on the 1,218 Hot Mix seams aired 1-10 Dec that reproduce their
// logged plan, the three give both sides a value on 287 of the 497 the live
// check refused or never checked (the phrase pair alone reaches almost no
// beat mix; `open` brings those in). Grids drift slowly within a segment (one
// record moved 23 ms over 170 s), and head and tail differ by more than 10 ms
// on ~8 % of tracks: one value per track would be wrong for one end of it.
//
// No `end` window (the track's last 16 bars, where the searched beat mix
// leaves). It was measured at first, and in the operator's blind test (10
// seams the live check refused, 10 Dec) the stored alignment won all 7 that
// read exit, entry or open, but lost 2 of the 3 that read the outgoing `end`
// (+32 and -11 ms; the third, -12 ms, won). So the end window is never read:
// a seam is held only by the windows above, and where none holds its half it
// falls back as an unmeasured window does (the live check, else grid on
// grid). Rows stored with an `end` key still parse; the key is ignored.
//
// What it is measured against: the beats exactly as getGrid hands them (a
// kick-chosen line's moved downbeats included: whole beats, so the beats are
// the same) and the bars of the structure the planner reads. The row stamps
// that structure's grid line (`perc_grid_at`, structure-policy grid_at) and
// measured_at (`perc_structure_at`); a later grid or structure makes it
// unmeasured (storedPhaseOf), never stale.
//
// At the seam (seamPhaseOf): the live check runs exactly as before, and its
// correction, when its own gate passes, is kept unchanged. Only when it
// refuses (or never ran: no time, no source), and each side has a measured
// stored window of its end (A's tail, B's head) holding at least
// IN_USE_SHARE of the beats the seam plays it through (the one holding most,
// when two do), does the stored value decide: `late = offB / r - offA / q`
// (r, q: B's and A's tempo factors through the overlap, as
// percussion-phase.ts), applied at |late| >= STORED_MIN_SEC (the measure's
// noise floor), refused past STORED_MAX_SEC (one judged seam wanted 31-34
// ms, past the live check's 30 ms cap). The grid itself never moves: bars,
// structure and the kick audits read it.

import type { BeatOffset, PhaseVerdict } from './percussion-phase.js';
import { barStartMs, type StructurePoints } from './structure-policy.js';
import type { GridSegment } from './library-db/grid.js';

export const SUB_BEATS = 16;
export const SUB_MIN_SHARE = 0.2;
export const SUB_ON_BEAT_SEC = 0.06;
export const OUTLIER_SEC = 0.01;
export const MIN_KEPT = 2;
export const SPREAD_MAX_SEC = 0.008;
export const STORED_MIN_SEC = 0.005;
export const STORED_MAX_SEC = 0.045;
export const ENTRY_BARS = 16;
export const EXIT_BEFORE_BARS = 16;
export const EXIT_AFTER_BARS = 16;
export const EDGE_BARS = 16;
export const IN_USE_SHARE = 0.5;
// A beat belongs to a bar from this much before its line (the bar line and its
// first beat are the same instant on two roundings).
const BAR_EDGE_SEC = 0.05;
// The stored JSON's shape; another version reads as unmeasured.
export const STORED_PHASE_VERSION = 1;

const ms1 = (sec: number) => Math.round(sec * 10000) / 10; // 0.1 ms
const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export type RobustPhase =
  | { ok: true; offsetSec: number; spreadSec: number; kept: number; subs: number }
  | { ok: false; why: string; subs: number };

// The header's rule over one window's sub-window folds.
export function robustPhase(subs: ReadonlyArray<BeatOffset | null>): RobustPhase {
  const n = subs.length;
  if (n < MIN_KEPT) return { ok: false, why: 'too few beats', subs: n };
  // Compared in 0.1 ms, as stored: a value on the bound reads the same twice.
  const clear = subs.filter((o): o is BeatOffset => !!o && o.share >= SUB_MIN_SHARE && Math.abs(ms1(o.offsetSec)) <= SUB_ON_BEAT_SEC * 1000)
    .map((o) => ms1(o.offsetSec));
  if (clear.length < MIN_KEPT) return { ok: false, why: 'no clear on-beat percussion', subs: n };
  const m = median(clear);
  const kept = clear.filter((v) => Math.abs(v - m) <= OUTLIER_SEC * 1000 + 1e-9);
  if (kept.length < MIN_KEPT) return { ok: false, why: 'no two windows agree', subs: n };
  const spread = Math.max(...kept) - Math.min(...kept);
  if (spread > SPREAD_MAX_SEC * 1000 + 1e-9) return { ok: false, why: 'windows disagree', subs: n };
  return { ok: true, offsetSec: Math.round(median(kept) * 10) / 1e4, spreadSec: Math.round(spread * 10) / 1e4, kept: kept.length, subs: n };
}

export interface PhaseWindow { fromBar: number; toBar: number; fromSec: number; toSec: number }

type Runs = ReadonlyArray<readonly [number, number, number]>;

// Where bar `bar` ends (the next bar's line; the last bar's at its run's bar
// length), seconds.
function barEndSec(runs: Runs, bar: number): number | null {
  const next = barStartMs(runs, bar + 1);
  if (next != null) return next / 1000;
  const start = barStartMs(runs, bar);
  if (start == null || !runs.length) return null;
  return (start + runs[runs.length - 1][1] / 1000) / 1000;
}

function windowOf(runs: Runs, total: number, fromBar: number, toBar: number): PhaseWindow | null {
  const from = Math.max(1, fromBar);
  const to = Math.min(total, toBar);
  if (to < from) return null;
  const s = barStartMs(runs, from);
  const e = barEndSec(runs, to);
  if (s == null || e == null) return null;
  return { fromBar: from, toBar: to, fromSec: Math.round(s) / 1000, toSec: Math.round(e * 1000) / 1000 };
}

export const HEAD_WINDOWS = ['entry', 'open'] as const;
export const TAIL_WINDOWS = ['exit'] as const;
export type WindowName = typeof HEAD_WINDOWS[number] | typeof TAIL_WINDOWS[number];
export const WINDOW_NAMES: readonly WindowName[] = [...HEAD_WINDOWS, ...TAIL_WINDOWS];

// The header's three windows on one structure, null where it has none.
export function phaseWindowsOf(points: StructurePoints, runs: Runs): Record<WindowName, PhaseWindow | null> {
  const total = runs.reduce((n, r) => n + r[2], 0);
  const fh = points.firstHardKick;
  const lh = points.lastHardKick;
  return {
    entry: fh != null && fh > 1 ? windowOf(runs, total, fh - ENTRY_BARS, fh - 1) : null,
    open: windowOf(runs, total, 1, EDGE_BARS),
    exit: lh != null ? windowOf(runs, total, lh - EXIT_BEFORE_BARS + 1, lh + EXIT_AFTER_BARS) : null,
  };
}

// Every beat of the grid as getGrid hands it, file seconds, ascending.
export function gridBeats(segments: readonly GridSegment[]): number[] {
  const out: number[] = [];
  for (const s of segments) {
    for (let k = 0; k < s.beats; k++) out.push((s.anchorMs + (k * s.periodUs) / 1000) / 1000);
  }
  return out.sort((a, b) => a - b);
}

// The beats a window plays: from its first bar line to its last bar's end.
export function windowBeats(beats: readonly number[], w: PhaseWindow): number[] {
  return beats.filter((b) => b >= w.fromSec - BAR_EDGE_SEC && b < w.toSec - BAR_EDGE_SEC);
}

// ── Storage shape ───────────────────────────────────────────────────────────

export type StoredWindow =
  | { fromSec: number; toSec: number; offsetMs: number; spreadMs: number; kept: number; subs: number }
  | { fromSec: number; toSec: number; why: string; subs: number };

export type StoredPhase = { v: number } & Record<WindowName, StoredWindow | null>;

export function storedWindowOf(w: PhaseWindow, r: RobustPhase): StoredWindow {
  return r.ok
    ? { fromSec: w.fromSec, toSec: w.toSec, offsetMs: Math.round(r.offsetSec * 1e4) / 10, spreadMs: Math.round(r.spreadSec * 1e4) / 10, kept: r.kept, subs: r.subs }
    : { fromSec: w.fromSec, toSec: w.toSec, why: r.why, subs: r.subs };
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseWindow(v: unknown): StoredWindow | null {
  if (!v || typeof v !== 'object') return null;
  const w = v as Record<string, unknown>;
  if (!fin(w.fromSec) || !fin(w.toSec) || !(w.toSec > w.fromSec) || !fin(w.subs)) return null;
  if (fin(w.offsetMs)) {
    if (Math.abs(w.offsetMs) > SUB_ON_BEAT_SEC * 1000 || !fin(w.spreadMs) || !fin(w.kept)) return null;
    return { fromSec: w.fromSec, toSec: w.toSec, offsetMs: w.offsetMs, spreadMs: w.spreadMs, kept: w.kept, subs: w.subs };
  }
  return typeof w.why === 'string' ? { fromSec: w.fromSec, toSec: w.toSec, why: w.why, subs: w.subs } : null;
}

// The stored JSON, or null for anything malformed or of another version.
// Only WINDOW_NAMES are read: an `end` key on a row measured before it was
// dropped is ignored, so that row stays current and is never read at a seam.
export function parseStoredPhase(json: string | null | undefined): StoredPhase | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    if (!v || v.v !== STORED_PHASE_VERSION) return null;
    const out = { v: STORED_PHASE_VERSION } as StoredPhase;
    for (const k of WINDOW_NAMES) out[k] = parseWindow(v[k]);
    return out;
  } catch {
    return null;
  }
}

// What a stored row was measured against, and what the seam reads now.
export interface StoredPhaseRow { json: string | null; gridAt: string | null; structureAt: string | null }
export interface CurrentStructure { line: string | null; gridAt: string | null; measuredAt: string | null }

// The stored phase, only when measured on the structure the planner reads
// now: its grid line and its measurement both unchanged. Null otherwise.
export function storedPhaseOf(row: StoredPhaseRow | null | undefined, now: CurrentStructure): StoredPhase | null {
  if (!row?.json || !now.line || !now.measuredAt) return null;
  if (now.gridAt !== now.line || row.gridAt !== now.line || row.structureAt !== now.measuredAt) return null;
  return parseStoredPhase(row.json);
}

// The share of a seam's beats inside a stored window.
export function windowCover(w: StoredWindow | null | undefined, beats: readonly number[]): number {
  if (!w || !beats.length) return 0;
  return beats.filter((b) => b >= w.fromSec - BAR_EDGE_SEC && b < w.toSec + BAR_EDGE_SEC).length / beats.length;
}

// One side's stored offset for the beats a seam plays it through: of that
// end's measured windows (A's tail, B's head) holding at least IN_USE_SHARE
// of them, the one holding most. Null when none does.
export function storedOffsetFor(phase: StoredPhase | null | undefined, end: 'head' | 'tail', beats: readonly number[]):
  { offsetSec: number; window: WindowName } | null {
  if (!phase) return null;
  let best: { offsetSec: number; window: WindowName; cover: number } | null = null;
  for (const k of end === 'head' ? HEAD_WINDOWS : TAIL_WINDOWS) {
    const w = phase[k];
    if (!w || !('offsetMs' in w)) continue;
    const cover = windowCover(w, beats);
    if (cover >= IN_USE_SHARE && (!best || cover > best.cover)) best = { offsetSec: w.offsetMs / 1000, window: k, cover };
  }
  return best && { offsetSec: best.offsetSec, window: best.window };
}

// ── The seam ────────────────────────────────────────────────────────────────

export type SeamPhase =
  | { source: 'live'; lateSec: number; cueShiftSec: number }
  | { source: 'stored'; lateSec: number; cueShiftSec: number; windows: [WindowName, WindowName] }
  | { source: 'none'; reason: string | null };

export interface SeamPhaseInput {
  // The live check's verdict, null when it did not run.
  live: PhaseVerdict | null;
  // A's stored phase (its tail windows are read) and B's (its head windows),
  // null when none.
  a: StoredPhase | null;
  b: StoredPhase | null;
  aBeats: readonly number[];
  bBeats: readonly number[];
  r: number;
  q?: number;
}

// The header's choice. `none` keeps the live check's own outcome (its reason
// when it refused, null when it never ran), unless the stored values say why.
export function seamPhaseOf(input: SeamPhaseInput): SeamPhase {
  const { live } = input;
  if (live?.ok) return { source: 'live', lateSec: live.lateSec, cueShiftSec: live.cueShiftSec };
  const keepLive: SeamPhase = { source: 'none', reason: null };
  const a = storedOffsetFor(input.a, 'tail', input.aBeats);
  const b = storedOffsetFor(input.b, 'head', input.bBeats);
  if (!a || !b) return keepLive;
  const r = input.r > 0 ? input.r : 1;
  const q = input.q && input.q > 0 ? input.q : 1;
  // In whole microseconds, so a value on a bound reads the same every time.
  const late = Math.round((b.offsetSec / r - a.offsetSec / q) * 1e6) / 1e6;
  if (Math.abs(late) > STORED_MAX_SEC) {
    return { source: 'none', reason: `${Math.round(late * 1000)} ms apart on the stored phases, past the ${STORED_MAX_SEC * 1000} ms cap` };
  }
  const windows: [WindowName, WindowName] = [a.window, b.window];
  if (Math.abs(late) < STORED_MIN_SEC) return { source: 'stored', lateSec: late, cueShiftSec: 0, windows };
  return { source: 'stored', lateSec: late, cueShiftSec: Math.round(late * r * 1e6) / 1e6, windows };
}
