// When the whole-track beat grid replaces the head analysis's tempo and bar
// lines (F17; the operator approved this gate on a 300-track dry run). One
// decision for every caller: the write (library-db/tracks.ts
// applyGridToTrack) and the dry-run report (music/grid-report.ts). Pure.
//
// A grid replaces the stored BPM only when the model held it with confidence:
//   - most detected beats sit on the fitted grid (coverage), OR the grid
//     refines the head's own tempo (below);
//   - the main tempo covers most of the track, counted over every segment
//     within STEADY_TEMPO_BAND of it (a live drummer or a break splits a steady
//     song into segments that all agree; the main segment alone held 27 such
//     songs out of 300);
//   - at most maxBpm: the only confident grids above it were double-time
//     readings (220 and 226 for songs near 110). Octave-safe: a grid above it
//     is held, the stored value kept, never halved to fit;
//   - (fork) not a factor of two off the head when another version of the
//     same song sides with the head (tempo-reference-policy.ts; the reference
//     is stored on the grid row by library-db/tempo-reference.ts).
// The refinement. The head's tempo (tracks.bpm without an applied grid) is
// librosa beat_track over the first 40 s, quantised to the tempogram's lags
// (…112.35, 117.45, 123.05, 129.20…, about 5 % apart near 120): it can be off
// by half a step even when it found the right pulse. A grid whose tempo sits
// within refineBand (10 %, a plain ratio, never octave-folded) of that head
// estimate agrees with it on the metrical level, and is always the more
// precise reading of the same pulse, so the coverage gate holds the TEMPO only
// when the two disagree on the level (x2, x0.5, 3:2, x1.26…): a metrical
// correction needs the evidence coverage gives. The steady share and the
// 200 BPM ceiling still apply. Only the tempo: a coverage-held grid's beats
// and bars are never written (both stay the head's, as when the bars are
// held for their downbeats), since coverage is what says the grid's beats
// sit where the music's do. No head tempo (null, 0, absent: a caller that has
// none, or a track the head never measured) is the coverage rule alone. For a
// row the grid is already written over, the head is the kept one
// (track_grid.head_bpm), never the grid's own value (headTempoOf).
//
// Bar lines also need the downbeats to agree on one phase (one real track
// read 0.56: its bar line split across two phases). With the BPM written and
// the bars held, beats and bars both stay the head's own, so they never
// disagree with each other.
//
// Or, the half-bar case. Beat This! often cannot tell beat 1 from beat 3 in
// the body of a 4/4 track: its downbeats land on phase p and p+2 alternately,
// the single-phase agreement falls under the gate, and the track lost its bars
// (no structure facet, no phrase mix) although its tempo grid is excellent.
// The bars are also trusted when, on the main segment, nearly every downbeat
// sits on that half-bar pair (`downbeatHalfbar`, the share on the dominant
// phase and the one two beats away, 4/4 only, >= minHalfbar). Which half is
// the bar line is the worker's call, made before the grid is stored
// (analyze_worker.py place_half_bar): the model's majority phase, unless the
// beat where the track's biggest low-end change lands (the drop) sits one or
// two beats after it, which puts the bar line on the other half
// (`downbeatPhase` 'drop' / 'majority', `downbeatDropDb` the drop's jump).
// Checked by blind listening tests on half-bar tracks: the majority was right
// on 20 of 24, the drop rule matched 23 of 24 of the operator's verdicts, and
// 14 of 15 on a fresh set when the drop is clear. The misses gathered on weak
// drops, and a wrong bar line is worse than none (a phrase-mix seam two beats
// off, where a plain beat mix was fine), so only a half-bar grid whose bar
// line the drop placed (`downbeatPhase` 'drop', `downbeatDropDb` >=
// minDropDb) is trusted; one left on the majority keeps its bars held. minHalfbar,
// minDropDb and
// minDownbeatAgreement are mirrored by analyze_worker.py's GRID_MIN_HALFBAR,
// GRID_DROP_MIN_DB and GRID_MIN_DOWNBEAT_AGREEMENT (the worker only looks for the half in the
// band this rule rescues); the decision is made here. A grid measured before
// the worker reported the share (null) decides exactly as before.
//
// Or, the main-segment case (bars study P1, behind the operator switch
// `audio.barsOnMainSegment`, off by default: off, every decision is the one
// above). Coverage is hits over EVERY detected beat, so extra (sub-beat)
// detections and the lost beats of a breakdown pull it under the gate on a
// grid whose main body is as clean as any trusted one. When the tempo already
// passed by the refinement (it agrees with the head on the metrical level),
// the bar line may stand on the main segment instead of whole-track coverage:
// coverage >= mainSegment.minCoverage (0.6), the main segment on >=
// minMainShare (0.8) of the track, a fit residual <= maxResidualMs (8 ms), the
// main tempo on >= minSteadyShare (0.9) of the track, and 4 beats a bar (a
// 2-beat grid leaves the 1-vs-3 question open: never rescued). The downbeat
// gate above still applies unchanged. A missing main share or residual (a grid
// measured before the worker reported them) is never rescued. So, for the
// bars:
//   bars = bpm && (covered || (refines && coverage >= 0.6 && mainShare >= 0.8
//          && residualMs <= 8 && steady >= 0.9 && beatsPerBar === 4))
//          && phased && (agreement >= 0.75 || halfbarTrusted)
// with the bracketed main-segment term only while the switch is on. Turned
// off again, those bars are untrusted everywhere: every reader asks this
// decision with the switch (gridPolicyOptions), a structure measured on such
// a grid is never read (barsRevoked), and `npm run grid-apply` puts the
// head's beats and bars back.
//
// Or, the kick case (bars study P2 + P4, behind `audio.barsFromKicks`, off by
// default; off, every decision is the one above). A grid whose bars are held
// ONLY for the downbeat phase (tempo passed, coverage or the main-segment case
// passed, 4 beats a bar, agreement under the gate, no trusted half-bar) has a
// good beat grid and an unknown beat 1. With the switch on, its structure is
// measured PROVISIONALLY on the model's own line (`provisional`: the structure
// facet runs, every reader refuses it) and the kicks pick the line
// (structure-bar-phase-policy.ts): `npm run grid-apply` stores the verdict on the grid
// row (kick_shift, kick_verdict, kick_at = the measured_at it was reached on).
// An accepted phase trusts the bars, moved by `kickShift` beats: getGrid hands
// every reader the moved line (library-db/grid.ts), so the bars grid-apply
// writes, the seam's downbeats and the structure re-measured on it all follow.
// The groups: 'halfbar' (half-bar >= minHalfbar without the clear drop, G3:
// the stored line and two beats on compete) and 'phase' (the rest, G2: all
// four). And the P6 safety check: a grid TRUSTED today with 2-beat bars whose
// kicks say its four-beat bars run two beats off is held (`kick.held`), never
// moved. A verdict reached on another grid measurement is ignored. Switched
// off, the stored verdicts are ignored, structures measured under the switch
// are never read (structureLineOf), and `npm run grid-apply` writes today's
// bars back.

import type { GridSegment, TrackGrid } from './library-db/grid.js';
import { trustedShift, type KickGroup } from './structure-bar-phase-policy.js';
import { referenceSidesWithHead } from './tempo-reference-policy.js';
import { beatThisTempoOnly } from './beat-this-tempo-policy.js';

export const STEADY_TEMPO_BAND = 0.04;
export const GRID_WRITE_GATE = {
  minCoverage: 0.8,       // detected beats on the grid
  minSteadyShare: 0.6,    // the track's share on the main tempo (any segment)
  minDownbeatAgreement: 0.75,
  // The half-bar case (header).
  minHalfbar: 0.9,        // downbeats on the dominant phase or two beats away
  minDropDb: 15,          // the drop that placed a half-bar grid's bar line
  maxBpm: 200,
  // A grid within this ratio of the head's tempo refines it (header): the
  // tempo is written without the coverage, never the beats or bars.
  refineBand: 0.1,
  // The main-segment case (header), only with `barsOnMainSegment` on.
  mainSegment: {
    minCoverage: 0.6,
    minMainShare: 0.8,
    maxResidualMs: 8,
    minSteadyShare: 0.9,
    beatsPerBar: 4,
  },
} as const;

// The policy's operator switches. Absent = off: the decision before the
// switch existed. The settings reader is grid-policy-options.ts.
export interface GridPolicyOptions {
  barsOnMainSegment?: boolean;
  barsFromKicks?: boolean;
  // Beat This's tempo alone for a held grid (beat-this-tempo-policy.ts).
  beatThisTempo?: boolean;
}

// The switches as the settings hold them: only a stored `true` turns one on
// (absent or malformed is off).
export function gridPolicyOptionsOf(s: unknown): Required<GridPolicyOptions> {
  const audio = (s as { audio?: { barsOnMainSegment?: unknown; barsFromKicks?: unknown; beatThisTempo?: unknown } } | null | undefined)?.audio;
  return {
    barsOnMainSegment: audio?.barsOnMainSegment === true, barsFromKicks: audio?.barsFromKicks === true,
    beatThisTempo: audio?.beatThisTempo === true,
  };
}

// The head analysis reads the first ANALYZE_SECONDS (40 s by default): with no
// stored beat to bound it, the grid's beats and bars are written over that.
export const DEFAULT_HEAD_WINDOW_MS = 40_000;

// The half-bar case's fields are optional: an absent share is null, the
// single-phase rule alone. The drop's figures ride along (the structure
// facet's grid carries them) and never change the decision. So are the
// main-segment case's, and the kick case's stored verdict: absent, that case
// never applies.
export type GridShape = Pick<TrackGrid, 'status' | 'bpm' | 'segments' | 'decodedMs' | 'coverage' | 'downbeatAgreement' | 'beatsPerBar'> &
  Partial<Pick<TrackGrid, 'downbeatHalfbar' | 'downbeatDropDb' | 'downbeatPhase' | 'mainShare' | 'residualMs' |
    'measuredAt' | 'kickShift' | 'kickVerdict' | 'kickAt' | 'tempoRefBpm' | 'tempoRefAt'>>;

// The kick case's verdicts, as grid-apply stores them (kick_verdict):
//   accepted      the kicks chose a line: bars trusted, moved by kick_shift;
//   held          no line won: bars held, still provisional;
//   unconfirmed   the structure re-measured on the moved line did not confirm
//                 it: bars held, never measured provisionally again on this
//                 grid measurement;
//   two-beats-off a trusted 2-beat-bar grid the kicks say runs two beats off
//                 (P6): bars held;
//   kept          a trusted 2-beat-bar grid checked and kept.
export const KICK_VERDICTS = ['accepted', 'held', 'unconfirmed', 'two-beats-off', 'kept'] as const;
export type KickVerdict = (typeof KICK_VERDICTS)[number];
export const kickVerdictOrNull = (v: unknown): KickVerdict | null =>
  (KICK_VERDICTS as readonly unknown[]).includes(v) ? (v as KickVerdict) : null;

// The kick case's reading of one grid (only with the switch on).
export interface KickDecision {
  group: KickGroup;
  // The stored verdict, when reached on this grid measurement.
  verdict: KickVerdict | null;
  // The accepted move of the bar line in beats (bars trusted), else null.
  shift: number | null;
  // Measured provisionally: the structure facet runs, nothing reads it.
  provisional: boolean;
  // P6: a trusted 2-beat-bar grid held by its kicks.
  held: boolean;
}

export function steadyShare(g: Pick<TrackGrid, 'bpm' | 'segments' | 'decodedMs'>): number | null {
  if (!g.bpm || !g.decodedMs || g.decodedMs <= 0) return null;
  let ms = 0;
  for (const s of g.segments) {
    const bpm = 60_000_000 / s.periodUs;
    if (Math.abs(bpm / g.bpm - 1) <= STEADY_TEMPO_BAND) ms += ((s.beats - 1) * s.periodUs) / 1000;
  }
  return Math.min(1, ms / g.decodedMs);
}

export interface GridDecision {
  bpm: boolean;
  bars: boolean;
  steadyShare: number | null;
  held: string[];
  // The tempo passed by the refinement alone (coverage under the gate).
  refined: boolean;
  // The bar line stands on the main segment, not on whole-track coverage
  // (the main-segment case; only with the switch on).
  mainSegment: boolean;
  // The kick case (header; null with its switch off or outside its groups).
  kick: KickDecision | null;
  // The tempo held, but Beat This's tempo alone replaces the head's
  // (beat-this-tempo-policy.ts; only with `audio.beatThisTempo` on).
  tempoOnly: boolean;
}

// The head tempo the decision compares the grid with: the kept head of a row
// the grid is written over (whole, or its tempo alone), else the row's own
// stored tempo.
export function headTempoOf(g: (Pick<TrackGrid, 'applied'> & { headBpm?: number | null }) | null | undefined, storedBpm: number | null | undefined): number | null {
  const v = g?.applied === 1 || g?.applied === 2 ? g.headBpm : storedBpm;
  return v != null && Number.isFinite(v) && v > 0 ? v : null;
}

// The grid's tempo over the head's, or null with no usable head.
export function headRatio(gridBpm: number, headBpm: number | null | undefined): number | null {
  return headBpm != null && Number.isFinite(headBpm) && headBpm > 0 && Number.isFinite(gridBpm) ? gridBpm / headBpm : null;
}

const r2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const f2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? 'n/a' : v.toFixed(2));

// The half-bar case (header): the share at its threshold, and the bar line
// placed by a clear drop.
export function halfbarTrusted(g: Pick<GridShape, 'downbeatHalfbar' | 'downbeatPhase' | 'downbeatDropDb'>): boolean {
  const half = g.downbeatHalfbar;
  const drop = g.downbeatDropDb;
  return half != null && Number.isFinite(half) && half >= GRID_WRITE_GATE.minHalfbar &&
    g.downbeatPhase === 'drop' && drop != null && Number.isFinite(drop) && drop >= GRID_WRITE_GATE.minDropDb;
}

// The main-segment case's own figures (header), each threshold an inclusive
// edge; the inputs that miss, for the held message (empty: it passes).
function mainSegmentMisses(g: GridShape, steady: number | null): string[] {
  const m = GRID_WRITE_GATE.mainSegment;
  const ok = (v: number | null | undefined): v is number => v != null && Number.isFinite(v);
  const out: string[] = [];
  if (!ok(g.coverage) || g.coverage < m.minCoverage) out.push(`coverage ${r2(g.coverage)}`);
  if (!ok(g.mainShare) || g.mainShare < m.minMainShare) out.push(`main segment on ${r2(g.mainShare)}`);
  if (!ok(g.residualMs) || g.residualMs > m.maxResidualMs) out.push(`residual ${r2(g.residualMs)} ms`);
  if (!ok(steady) || steady < m.minSteadyShare) out.push(`steady ${r2(steady)}`);
  if (g.beatsPerBar !== m.beatsPerBar) out.push(`${g.beatsPerBar ?? 'n/a'} beats a bar`);
  return out;
}

export function gridDecision(g: GridShape | null | undefined, headBpm?: number | null, opts: GridPolicyOptions = {}): GridDecision {
  if (!g || g.status !== 'ok' || g.bpm == null || !g.segments.length) {
    return { bpm: false, bars: false, steadyShare: null, held: ['no measured grid'], refined: false, mainSegment: false, kick: null, tempoOnly: false };
  }
  const steady = steadyShare(g);
  const held: string[] = [];
  const covered = (g.coverage ?? 0) >= GRID_WRITE_GATE.minCoverage;
  const ratio = headRatio(g.bpm, headBpm);
  // The band's edge is in (a float epsilon: 110 / 100 - 1 is 0.10000000000000009).
  const refines = ratio != null && Math.abs(ratio - 1) <= GRID_WRITE_GATE.refineBand + 1e-9;
  if (!covered && !refines) {
    held.push(`coverage ${r2(g.coverage)}` +
      (ratio != null ? `, grid ${g.bpm} vs head ${headBpm} BPM (x${f2(ratio)})` : ''));
  }
  if ((steady ?? 0) < GRID_WRITE_GATE.minSteadyShare) held.push(`steady tempo on ${r2(steady)} of the track`);
  const overMax = g.bpm > GRID_WRITE_GATE.maxBpm;
  if (overMax) held.push(`${g.bpm} BPM, above ${GRID_WRITE_GATE.maxBpm}: possibly double time`);
  // Another version of the song as the tie-break between a grid and a head a
  // factor of two apart (tempo-reference-policy.ts): only a reference stored
  // on this grid measurement, and only ever towards the head.
  const ref = g.tempoRefAt != null && g.tempoRefAt === g.measuredAt ? g.tempoRefBpm : null;
  const heldByReference = referenceSidesWithHead(g.bpm, headBpm, ref);
  if (heldByReference) {
    held.push(`tempo: another version of the song at ${ref} BPM sides with the head's ${headBpm} over the grid's ${g.bpm}`);
  }
  const bpm = held.length === 0;
  // The main-segment case (header): only with the switch on, only for a
  // tempo the refinement passed.
  const misses = opts.barsOnMainSegment === true && bpm && !covered && refines ? mainSegmentMisses(g, steady) : null;
  const mainSegment = misses != null && misses.length === 0;
  const barLine = covered || mainSegment;
  const phased = !!g.beatsPerBar && g.segments.some((s) => s.downbeatMs != null);
  const todayBars = bpm && barLine && phased &&
    ((g.downbeatAgreement ?? 0) >= GRID_WRITE_GATE.minDownbeatAgreement || halfbarTrusted(g));
  const kick = opts.barsFromKicks === true ? kickDecisionOf(g, bpm && barLine && phased, todayBars) : null;
  const bars = kick?.held ? false : todayBars || kick?.shift != null;
  if (kick?.held) {
    held.push('bars: the kicks say the four-beat bars run two beats off');
  } else if (bars && !todayBars) {
    // Trusted by the kicks: no bars message.
  } else if (bpm && !barLine) {
    held.push(`bars: coverage ${r2(g.coverage)}` + (misses ? ` (main segment: ${misses.join(', ')})` : ''));
  } else if (bpm && !bars) {
    // The share appears only once the worker reported it: a grid measured
    // before keeps its old message.
    held.push(`bars: downbeat agreement ${r2(g.downbeatAgreement)}` +
      (g.downbeatHalfbar != null
        ? `, half-bar ${f2(g.downbeatHalfbar)}, ${g.downbeatPhase === 'drop' ? `drop ${g.downbeatDropDb} dB` : 'no clear drop'}`
        : ''));
  }
  const tempoOnly = beatThisTempoOnly({ on: opts.beatThisTempo === true, gridBpm: g.bpm, headBpm, tempoPassed: bpm, overMax, heldByReference });
  return { bpm, bars, steadyShare: steady, held, refined: bpm && !covered, mainSegment: bars && mainSegment, kick, tempoOnly };
}

// The kick case's group of a grid (header), or null. `lineable`: the tempo
// and the bar line's coverage passed and a downbeat phase is settled.
export function kickGroupOf(g: GridShape, lineable: boolean, todayBars: boolean): KickGroup | null {
  if (!lineable) return null;
  if (todayBars) return g.beatsPerBar === 2 ? 'two-beat' : null;
  if (g.beatsPerBar !== 4) return null;
  const half = g.downbeatHalfbar;
  return half != null && Number.isFinite(half) && half >= GRID_WRITE_GATE.minHalfbar ? 'halfbar' : 'phase';
}

function kickDecisionOf(g: GridShape, lineable: boolean, todayBars: boolean): KickDecision | null {
  const group = kickGroupOf(g, lineable, todayBars);
  if (!group) return null;
  const valid = g.kickAt != null && g.measuredAt != null && g.kickAt === g.measuredAt;
  const verdict = valid ? kickVerdictOrNull(g.kickVerdict) : null;
  if (group === 'two-beat') {
    return { group, verdict, shift: null, provisional: false, held: verdict === 'two-beats-off' };
  }
  const s = g.kickShift;
  // A one-beat move stored before structure-bar-phase-policy stopped trusting them reads
  // as no move: provisional, so its structure is refused until grid-apply
  // stores it as held.
  const shift = verdict === 'accepted' && s != null && Number.isInteger(s) && trustedShift(s) ? s : null;
  return { group, verdict, shift, provisional: shift == null && verdict !== 'unconfirmed', held: false };
}

// The track_structure.grid_at of a structure measured under the kick case:
// the grid's measured_at and the line it was measured on, `#k<beats moved>`.
// Never equal to a measured_at, so a reader that compares the two refuses it.
export const kickLineKey = (measuredAt: string, shift: number): string => `${measuredAt}#k${shift}`;

// The grid_at a stored structure must carry to be read on this grid, or null
// when none may be. Off, today's: the measured_at, unless the main-segment
// case's switch revoked the bars (barsRevoked). On: a kick-trusted line's own
// key; nothing on a provisional grid or one the kicks hold (P6).
export function structureLineOf(
  g: (GridShape & { measuredAt: string }) | null | undefined,
  headBpm: number | null | undefined,
  opts: GridPolicyOptions = {},
): string | null {
  if (!g || barsRevoked(g, headBpm, opts)) return null;
  if (opts.barsFromKicks !== true) return g.measuredAt;
  const k = gridDecision(g, headBpm, opts).kick;
  if (!k) return g.measuredAt;
  if (k.held || k.provisional || k.verdict === 'unconfirmed') return null;
  return k.shift != null ? kickLineKey(g.measuredAt, k.shift) : g.measuredAt;
}

// Each segment's downbeat moved by `shift` beats (the kick case's line).
export function shiftedSegments(segments: readonly GridSegment[], shift: number): GridSegment[] {
  if (!shift) return [...segments];
  return segments.map((s) => (s.downbeatMs == null ? s : { ...s, downbeatMs: s.downbeatMs + (shift * s.periodUs) / 1000 }));
}

// Bars the main-segment case alone would trust, while the switch is off: a
// structure measured on such a grid (with the switch on) is never read. Every
// other grid answers false, so with the switch off nothing that was read
// before is refused, and with it on nothing is.
export function barsRevoked(g: GridShape | null | undefined, headBpm: number | null | undefined, opts: GridPolicyOptions = {}): boolean {
  if (opts.barsOnMainSegment === true || !g) return false;
  if ((g.coverage ?? 0) >= GRID_WRITE_GATE.minCoverage) return false;
  return gridDecision(g, headBpm, { barsOnMainSegment: true }).mainSegment;
}

// The head window the stored beats and bars cover: up to the last of them,
// or the default head window when none is stored.
export function headWindowEndMs(beats: readonly number[] | null, bars: readonly number[] | null): number {
  const last = Math.max(-1, ...(beats ?? []), ...(bars ?? []));
  return last >= 0 ? last : DEFAULT_HEAD_WINDOW_MS;
}

const segmentEnd = (s: GridSegment) => s.anchorMs + ((s.beats - 1) * s.periodUs) / 1000;

function uniqueSorted(ms: number[]): number[] {
  const out: number[] = [];
  for (const v of ms.sort((a, b) => a - b)) if (!out.length || v - out[out.length - 1] >= 1) out.push(v);
  return out;
}

// The grid's beats in [fromMs, endMs], ms.
export function gridBeatsWithin(segments: readonly GridSegment[], endMs: number, fromMs = 0): number[] {
  const out: number[] = [];
  for (const s of segments) {
    const p = s.periodUs / 1000;
    for (let k = 0; k < s.beats; k++) {
      const t = s.anchorMs + k * p;
      if (t > endMs) break;
      if (t >= fromMs && t >= 0) out.push(Math.round(t));
    }
  }
  return uniqueSorted(out);
}

// The grid's bar lines in [0, endMs], ms: each segment's downbeat phase, one
// line every beatsPerBar beats across the segment. A segment with no settled
// phase gives none.
export function gridBarsWithin(segments: readonly GridSegment[], beatsPerBar: number, endMs: number, fromMs = 0): number[] {
  const out: number[] = [];
  for (const s of segments) {
    if (s.downbeatMs == null) continue;
    const bar = (s.periodUs / 1000) * beatsPerBar;
    const from = s.anchorMs - s.periodUs / 2000;
    const to = Math.min(segmentEnd(s) + s.periodUs / 2000, endMs);
    const j0 = Math.ceil((from - s.downbeatMs) / bar);
    for (let j = j0; ; j++) {
      const t = s.downbeatMs + j * bar;
      if (t > to) break;
      if (t >= fromMs && t >= 0) out.push(Math.round(t));
    }
  }
  return uniqueSorted(out);
}

// The tempo of the grid segment that covers most of [fromMs, toMs] (an outro
// that slows down keeps its own tempo), 2 decimals; null when no segment
// covers at least MIN_WINDOW_BEATS of it.
const MIN_WINDOW_BEATS = 4;
export function gridTempoWithin(segments: readonly GridSegment[], fromMs: number, toMs: number): number | null {
  let best: GridSegment | null = null;
  let bestMs = 0;
  for (const s of segments) {
    const overlap = Math.min(segmentEnd(s), toMs) - Math.max(s.anchorMs, fromMs);
    if (overlap > bestMs) { best = s; bestMs = overlap; }
  }
  if (!best || bestMs < (MIN_WINDOW_BEATS * best.periodUs) / 1000) return null;
  return Math.round((60_000_000 / best.periodUs) * 100) / 100;
}
