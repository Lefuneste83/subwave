// The whole-track beat grid's FIT, in the controller: a faithful port of the
// analyzer's `fit_grid` / `grid_answer` (controller/scripts/analyze_worker.py,
// with its `_merge_resumed_grids` and `_fold_sparse_grid`), fed beat and
// downbeat times instead of the analyzer's own Beat This! pass.
//
// Why a port. Upstream's whole-track grid (#2496, music/whole-beat-grid.ts)
// stores the raw Beat This! timestamps and leaves every reading of them to the
// controller (music/mix.ts `stableGridPulse` and friends, window by window).
// The fork's Hot Mix needs the whole-track reading the analyzer's fit gives:
// tempo segments, the bar line, and the quality figures the grid policy
// (grid-policy.ts) trusts or refuses on. Computing it here from stored
// timestamps reads every grid already measured, with no analyzer change and no
// schema version. Until it has proven itself (fork plan I45: offline parity
// with the Python fit, then a model comparison, then shadow mode, then a
// switch) nothing on air reads it; the Hybrid BPM check (#2867) reads its tempo
// (fitGridTempo).
//
// Faithful means the same answer for the same input, to the microsecond on the
// segments: the same greedy tracker (a segment starts at a detected beat,
// predicts the next from its own least-squares line refitted on every hit,
// takes a beat within GRID_TOLERANCE_MS of a grid line, closes after
// GRID_BREAK_AFTER misses), the same fold of a grid fitted at a divisor of
// the beat, the same merge of a segment the beat came back on (each part
// keeping its own beat indices; a join whose line misses its beats refused),
// the same downbeat placement, and the same tie-breaks as numpy's (np.unique
// sorts, argmax takes the first) and Python's (round() is half-to-even).
//
// The half-bar case's drop (`place_half_bar`) measures the bass on the audio,
// so the analyzer measures it with the grid (`halfBarDrop`, analyze_worker.py
// whole_grid_half_bar_drop) and `placeHalfBar` here applies the same
// choose_phase rule to it. A grid in that case without one (measured before
// it existed) keeps the model's majority phase with `downbeatPhase: null`, so
// grid-policy.ts holds its bars (the cautious direction). The parity check
// compares against the Python fit before that step.

export const GRID_TOLERANCE_MS = 25;
export const GRID_BREAK_AFTER = 4;
export const GRID_MIN_SEGMENT_BEATS = 8;
export const GRID_MIN_BEATS = 16;
export const GRID_MIN_COVERAGE = 0.5;
// Same tempo within this ratio: a later segment that also lands on an earlier
// one's grid continues it (the beat came back after a breakdown).
export const GRID_SAME_TEMPO = 0.002;
// At least this share of the steps between hits being one multiple m (2..4)
// folds a grid fitted at a divisor of the beat (analyze_worker.py).
export const GRID_FOLD_SHARE = 0.6;
// Every tolerance test is widened by this (analyze_worker.py GRID_TIE_EPS_S):
// a distance exactly on the tolerance reads the same in both fits whatever
// the floating-point noise of their line fits.
export const GRID_TIE_EPS_S = 1e-6;

// One fitted segment, in seconds (the analyzer's internal shape).
interface FitSegment {
  anchor: number;
  period: number;
  lastK: number;
  hits: number;
  ts: number[];
  ks: number[];
  downbeat: number | null;
}

export interface GridFit {
  segments: Array<{ anchorS: number; periodS: number; lastK: number; hits: number; downbeatS: number | null }>;
  beatsPerBar: number | null;
  coverage: number;
  residualS: number | null;
  downbeatAgreement: number | null;
  downbeatHalfbar: number | null;
  mainSegment: number;
}

// The grid as the library stores it (library-db/grid.ts TrackGrid's measured
// part): the analyzer's `grid_answer`, field for field.
export interface FittedGrid {
  bpm: number;
  beatsPerBar: number | null;
  segments: Array<{ anchorMs: number; periodUs: number; beats: number; downbeatMs: number | null }>;
  coverage: number;
  residualMs: number | null;
  downbeatAgreement: number | null;
  downbeatHalfbar: number | null;
  downbeatDropDb: number | null;
  downbeatPhase: 'drop' | 'majority' | null;
  mainShare: number | null;
  beatsDetected: number;
  decodedMs: number;
}

// Python's round(): half to even.
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

// Python's round(x, n) for the reported figures. Python rounds the exact
// binary value half to even; the decimal shift here is exact for these
// magnitudes except at true ties, which the figures never hit in practice.
function roundTo(x: number, n: number): number {
  const m = 10 ** n;
  return roundHalfEven(x * m) / m;
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// numpy's unique + argmax: the most common value, the smallest on a tie, and
// its count.
function mode(xs: readonly number[]): { value: number; count: number } {
  const c = new Map<number, number>();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  let value = NaN;
  let count = -1;
  for (const [v, n] of [...c.entries()].sort((a, b) => a[0] - b[0])) {
    if (n > count) { value = v; count = n; }
  }
  return { value, count };
}

// Least squares t = a + p*k (np.polyfit degree 1); p null under two points.
export function fitLine(ks: readonly number[], ts: readonly number[]): { a: number; p: number | null } {
  const n = ks.length;
  if (n < 2) return { a: ts[0], p: null };
  let mk = 0;
  let mt = 0;
  for (let i = 0; i < n; i++) { mk += ks[i]; mt += ts[i]; }
  mk /= n;
  mt /= n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dk = ks[i] - mk;
    sxx += dk * dk;
    sxy += dk * (ts[i] - mt);
  }
  if (sxx === 0) return { a: ts[0], p: null };
  const p = sxy / sxx;
  return { a: mt - p * mk, p };
}

function foldSparseGrid(a: number, p: number, ks: number[], ts: number[], tol: number):
  { a: number; p: number; ks: number[]; ts: number[] } {
  const same = { a, p, ks, ts };
  if (ks.length < 3) return same;
  const steps = ks.slice(1).map((k, i) => k - ks[i]);
  const { value: m, count } = mode(steps);
  if (m < 2 || m > 4 || count / steps.length < GRID_FOLD_SHARE) return same;
  const phase = mode(ks.map((k) => ((k % m) + m) % m)).value;
  const keep = ks.map((k, i) => [k, ts[i]] as const).filter(([k]) => ((k % m) + m) % m === phase);
  if (keep.length < 2) return same;
  const k0 = keep[0][0];
  const nks = keep.map(([k]) => Math.floor((k - k0) / m));
  const nts = keep.map(([, t]) => t);
  const f1 = fitLine(nks, nts);
  if (!f1.p || f1.p <= 0) return same;
  const good = nks.map((k, i) => [k, nts[i]] as const).filter(([k, t]) => Math.abs(t - (f1.a + k * f1.p!)) <= tol + GRID_TIE_EPS_S);
  if (good.length < 2) return same;
  const f2 = fitLine(good.map(([k]) => k), good.map(([, t]) => t));
  // numpy's polyfit never returns None for two or more distinct points; keep
  // the first fit if this one degenerates.
  if (f2.p == null) return same;
  return { a: f2.a, p: f2.p, ks: good.map(([k]) => k), ts: good.map(([, t]) => t) };
}

function mergeResumedGrids(segs: FitSegment[], tol: number, joinAcrossMusic = false): FitSegment[] {
  let out: FitSegment[] = [];
  for (const s of segs) {
    let joined = false;
    // A join drops fewer beats, at any tempo, than the two parts it joins
    // hold: more is the music itself with its line moved, not a breakdown
    // (analyze_worker.py _merge_resumed_grids).
    let between = 0;
    for (let gi = out.length - 1; gi >= 0; gi--) {
      const g = out[gi];
      if (gi < out.length - 1) between += out[gi + 1].hits;
      if (!joinAcrossMusic && between >= g.hits + s.hits) continue;
      if (Math.abs(s.period / g.period - 1) > GRID_SAME_TEMPO) continue;
      const k = (s.anchor - g.anchor) / g.period;
      const kr = roundHalfEven(k);
      if (Math.abs(s.anchor - (g.anchor + kr * g.period)) > tol + GRID_TIE_EPS_S) continue;
      const ts = [...g.ts, ...s.ts];
      const ks = [...g.ks, ...s.ks.map((sk) => kr + sk)];
      const { a, p } = fitLine(ks, ts);
      if (!p || p <= 0) continue;
      if (median(ts.map((t, i) => Math.abs(t - (a + ks[i] * p)))) > tol + GRID_TIE_EPS_S) continue;
      const merged: FitSegment = {
        anchor: a, period: p, lastK: Math.max(...ks), hits: g.hits + s.hits, ts, ks, downbeat: null,
      };
      // Everything after g inside the merged span was the lost beat.
      out = [...out.slice(0, gi), merged];
      joined = true;
      break;
    }
    if (!joined) out.push(s);
  }
  return out;
}

function downbeatHalfbar(ks: readonly number[], bpb: number): number | null {
  if (bpb !== 4 || !ks.length) return null;
  const c = [0, 0, 0, 0];
  for (const k of ks) c[((k % bpb) + bpb) % bpb]++;
  let phi = 0;
  for (let q = 1; q < bpb; q++) if (c[q] > c[phi]) phi = q;
  return (c[phi] + c[(phi + 2) % bpb]) / ks.length;
}

// fit_grid: beat and downbeat times in SECONDS. Null with too few beats or a
// pulse the segments hold under GRID_MIN_COVERAGE of.
export function fitGrid(
  beats: readonly number[],
  downbeats: readonly number[] | null,
  tolS = GRID_TOLERANCE_MS / 1000,
  joinAcrossMusic = false,
): GridFit | null {
  const b = [...beats].sort((x, y) => x - y);
  const n = b.length;
  if (n < GRID_MIN_BEATS) return null;
  let segs: FitSegment[] = [];
  let i = 0;
  while (i < n - 1) {
    const start = i;
    const head: number[] = [];
    for (let j = i; j < Math.min(n, i + 9) - 1; j++) {
      const d = b[j + 1] - b[j];
      if (d > 0) head.push(d);
    }
    if (!head.length) { i += 1; continue; }
    let a = b[i];
    let p = median(head);
    let ks = [0];
    let ts = [b[i]];
    let lastK = 0;
    let lastHit = i;
    let misses = 0;
    for (let j = i + 1; j < n; j++) {
      const tj = b[j];
      const k = roundHalfEven((tj - a) / p);
      if (k > lastK && Math.abs(tj - (a + k * p)) <= tolS + GRID_TIE_EPS_S) {
        ks.push(k);
        ts.push(tj);
        lastK = k;
        lastHit = j;
        misses = 0;
        if (ks.length >= 4) {
          const f = fitLine(ks, ts);
          if (f.p && f.p > 0) { a = f.a; p = f.p; }
        }
      } else {
        misses += 1;
        if (misses >= GRID_BREAK_AFTER) break;
      }
    }
    if (ks.length >= GRID_MIN_SEGMENT_BEATS) {
      const f = fitLine(ks, ts);
      if (f.p && f.p > 0) { a = f.a; p = f.p; }
      ({ a, p, ks, ts } = foldSparseGrid(a, p, ks, ts, tolS));
      lastK = ks[ks.length - 1];
      segs.push({ anchor: a, period: p, lastK, hits: ks.length, ts, ks, downbeat: null });
    }
    i = lastHit > start ? lastHit + 1 : start + 1;
  }
  segs = mergeResumedGrids(segs, tolS, joinAcrossMusic);
  const residuals: number[] = [];
  for (const s of segs) {
    for (const t of s.ts) residuals.push(Math.abs(t - (s.anchor + roundHalfEven((t - s.anchor) / s.period) * s.period)));
  }
  const hitsAll = segs.reduce((x, s) => x + s.hits, 0);
  if (!segs.length || hitsAll / n < GRID_MIN_COVERAGE) return null;

  // Downbeats on each segment's grid.
  const db = [...(downbeats ?? [])].sort((x, y) => x - y);
  const placed: Array<[number, number]> = [];
  segs.forEach((s, si) => {
    const lo = s.anchor - tolS - GRID_TIE_EPS_S;
    const hi = s.anchor + s.lastK * s.period + tolS + GRID_TIE_EPS_S;
    for (const d of db) {
      if (d < lo || d > hi) continue;
      const k = roundHalfEven((d - s.anchor) / s.period);
      if (Math.abs(d - (s.anchor + k * s.period)) <= tolS + GRID_TIE_EPS_S) placed.push([si, k]);
    }
  });
  let bpb: number | null = null;
  let agreement: number | null = null;
  if (placed.length >= 2) {
    const spacings: number[] = [];
    for (let q = 1; q < placed.length; q++) {
      const [s1, k1] = placed[q - 1];
      const [s2, k2] = placed[q];
      if (s1 === s2 && k2 - k1 >= 2 && k2 - k1 <= 7) spacings.push(k2 - k1);
    }
    if (spacings.length) bpb = mode(spacings).value;
  }
  if (bpb) {
    let hitTotal = 0;
    segs.forEach((s, si) => {
      const mods = placed.filter(([sj]) => sj === si).map(([, k]) => ((k % bpb!) + bpb!) % bpb!);
      if (!mods.length) { s.downbeat = null; return; }
      const { value: phase, count } = mode(mods);
      hitTotal += count;
      s.downbeat = s.anchor + phase * s.period;
    });
    agreement = hitTotal / placed.length;
  }
  let mainSi = 0;
  for (let q = 1; q < segs.length; q++) if (segs[q].lastK > segs[mainSi].lastK) mainSi = q;
  const halfbar = bpb ? downbeatHalfbar(placed.filter(([sj]) => sj === mainSi).map(([, k]) => k), bpb) : null;
  return {
    segments: segs.map((s) => ({ anchorS: s.anchor, periodS: s.period, lastK: s.lastK, hits: s.hits, downbeatS: s.downbeat })),
    beatsPerBar: bpb,
    coverage: hitsAll / n,
    residualS: residuals.length ? median(residuals) : null,
    downbeatAgreement: agreement,
    downbeatHalfbar: halfbar,
    mainSegment: mainSi,
  };
}

// grid_answer: the stored shape, integers in ms (the period to the µs), the
// main tempo from the segment spanning the most time.
export function gridAnswer(fit: GridFit, beatsDetected: number, decodedS: number): FittedGrid {
  const segs = fit.segments.map((s) => ({
    anchorMs: roundHalfEven(s.anchorS * 1000),
    periodUs: roundHalfEven(s.periodS * 1_000_000),
    beats: s.lastK + 1,
    downbeatMs: s.downbeatS == null ? null : roundHalfEven(s.downbeatS * 1000),
  }));
  let main = segs[0];
  for (const s of segs) if ((s.beats - 1) * s.periodUs > (main.beats - 1) * main.periodUs) main = s;
  const mainSpanUs = (main.beats - 1) * main.periodUs;
  return {
    bpm: roundTo(60_000_000 / main.periodUs, 2),
    beatsPerBar: fit.beatsPerBar,
    segments: segs,
    coverage: roundTo(fit.coverage, 3),
    residualMs: fit.residualS == null ? null : roundTo(fit.residualS * 1000, 1),
    downbeatAgreement: fit.downbeatAgreement == null ? null : roundTo(fit.downbeatAgreement, 3),
    downbeatHalfbar: fit.downbeatHalfbar == null ? null : roundTo(fit.downbeatHalfbar, 3),
    downbeatDropDb: null,
    downbeatPhase: null,
    mainShare: decodedS > 0 ? roundTo(mainSpanUs / 1_000_000 / decodedS, 3) : null,
    beatsDetected,
    decodedMs: roundHalfEven(decodedS * 1000),
  };
}

// grid_miss_reason: why fitGrid found no grid for these detections. Too few
// to fit (`no-beat`, fitGrid's own GRID_MIN_BEATS test), else no constant
// tempo held GRID_MIN_COVERAGE of them (`no-steady-grid`): mostly played music
// whose tempo drifts a few BPM, its beats leaving a line held to the
// tolerance, rarely music with no pulse.
export type GridMissReason = 'no-beat' | 'no-steady-grid';
export function gridMissReason(beats: readonly unknown[]): GridMissReason {
  return beats.length < GRID_MIN_BEATS ? 'no-beat' : 'no-steady-grid';
}

// From an upstream whole-track grid's timestamps (ms) to the stored shape, or
// null when the fit finds no grid (gridMissReason says why).
export function fitWholeTrackGrid(g: {
  beatsMs: readonly number[]; downbeatsMs: readonly number[]; durationMs: number;
  halfBarDrop?: HalfBarDrop | null;
}): FittedGrid | null {
  const fit = fitGrid(g.beatsMs.map((ms) => ms / 1000), g.downbeatsMs.map((ms) => ms / 1000));
  if (!fit) return null;
  const placed = g.halfBarDrop ? placeHalfBar(fit, g.halfBarDrop) : null;
  const ans = gridAnswer(fit, g.beatsMs.length, g.durationMs / 1000);
  return placed ? { ...ans, downbeatDropDb: placed.dropDb, downbeatPhase: placed.phase } : ans;
}

// The tempo reading the Hybrid BPM check compares a Basic Track BPM with
// (hybrid-track-observation.ts): the same fit, its longest segment's tempo and
// how much of the track runs at it. Catalogue BPM never moves a beat or bar.
// It keeps the join its limits were chosen on, which may drop more beats than
// the two parts hold (`joinAcrossMusic`): without it, about 4 % more grids pass
// those limits, mostly of played music whose tempo drifts.
export function fitGridTempo(beatsMs: readonly number[], durationMs: number) {
  const fit = durationMs > 0 ? fitGrid(beatsMs.map((ms) => ms / 1000), null, undefined, true) : null;
  if (!fit) return null;
  const segments = fit.segments.map((s) => {
    const periodUs = roundHalfEven(s.periodS * 1_000_000);
    return { bpm: 60_000_000 / periodUs, spanMs: s.lastK * periodUs / 1000 };
  });
  const main = segments.reduce((a, s) => s.spanMs > a.spanMs ? s : a);
  const bpm = roundTo(main.bpm, 2);
  const steadyMs = segments.reduce((sum, s) => sum + (Math.abs(s.bpm / bpm - 1) <= 0.04 ? s.spanMs : 0), 0);
  return {
    bpm, coverage: roundTo(fit.coverage, 3), steadyShare: Math.min(1, steadyMs / durationMs),
    segmentCount: segments.length, mainShare: main.spanMs / durationMs,
  };
}

// The analyzer's drop for a grid in the half-bar case (whole_grid_half_bar_drop).
export interface HalfBarDrop { beatMs: number | null; jumpDb: number | null }

// analyze_worker.py GRID_MIN_DOWNBEAT_AGREEMENT, GRID_MIN_HALFBAR, GRID_DROP_MIN_DB.
const HALF_BAR_MAX_AGREEMENT = 0.75;
const HALF_BAR_MIN_SHARE = 0.9;
const HALF_BAR_MIN_DROP_DB = 15;

// place_half_bar + choose_phase on the fit, in place: only in the half-bar
// case (4/4, agreement under 0.75, half-bar at or over 0.9, on the 3-place
// values), with the analyzer's drop. A clear drop (jump >= 15 dB) at beat d
// after the majority bar line keeps it on d mod 4 = 0 or 3 and moves it two
// beats on 1 or 2 ('drop'); no clear drop keeps the majority ('majority').
// Null outside the case, and the fit untouched.
export function placeHalfBar(fit: GridFit, drop: HalfBarDrop): { phase: 'drop' | 'majority'; dropDb: number | null } | null {
  const agreement = fit.downbeatAgreement;
  const halfbar = fit.downbeatHalfbar;
  if (fit.beatsPerBar !== 4 || agreement == null || halfbar == null
    || roundTo(agreement, 3) >= HALF_BAR_MAX_AGREEMENT || roundTo(halfbar, 3) < HALF_BAR_MIN_SHARE) return null;
  const m = fit.segments[fit.mainSegment];
  if (!m || m.downbeatS == null) return null;
  const majority = ((roundHalfEven((m.downbeatS - m.anchorS) / m.periodS) % 4) + 4) % 4;
  const dropDb = drop.jumpDb;
  if (drop.beatMs == null || dropDb == null || dropDb < HALF_BAR_MIN_DROP_DB) return { phase: 'majority', dropDb };
  const dropK = roundHalfEven((drop.beatMs / 1000 - m.anchorS) / m.periodS);
  const d = (((dropK - majority) % 4) + 4) % 4;
  if (d === 1 || d === 2) m.downbeatS = m.anchorS + ((majority + 2) % 4) * m.periodS;
  return { phase: 'drop', dropDb };
}
