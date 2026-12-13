// Fork plan I45 step 3: shadow mode for whole-track grids (#2496's raw beat
// and downbeat times, fitted in the controller by music/grid-fit.ts).
//
// With audio.wholeTrackGridShadow on, every Hot Mix seam the queue plans is
// planned a second time with each side's stored grid replaced by the fit of
// its whole-track grid, and the two plans are compared in one event
// (`hotMix.shadowSeam`). Nothing airs from the shadow plan: the queue keeps
// its own verdict, and this module only reads.
//
// The substitution is the stored grid's own shape (getGrid's TrackGrid) with
// the fit's figures in place of the measured ones, and everything the fit
// does not measure kept: the head tempo, the applied flag, the kick verdict.
// The kick shift getGrid applies is applied here only when the fit's bar line
// is the stored line it was judged on (same main-segment downbeat within
// LINE_MATCH_MS, modulo a bar); on another line it is not, and the record says
// so. The drop placement (downbeatPhase 'drop') is the analyzer's alone until
// the structure pass carries it, so a stored drop line the fit does not
// reproduce shows up here as a moved bar line: the gap this mode measures.
import { planHotMixSeam, type SeamInput, type SeamVerdict } from './hot-mix-seam.js';
import { fitWholeTrackGrid, gridMissReason } from './grid-fit.js';
import { gridDecision, shiftedSegments } from './grid-policy.js';
import { gridPolicyOptions } from './grid-policy-options.js';
import type { GridSegment, TrackGrid } from './library-db/grid.js';
import type { WholeTrackBeatGrid } from '../schemas/beat-grid.js';

export const LINE_MATCH_MS = 30;

export type ShadowSide = { ok: true; grid: TrackGrid; kickShift: 'applied' | 'none' | 'dropped' } | { ok: false; why: string };

const mainSegment = (segs: readonly GridSegment[]) =>
  segs.reduce((m, s) => ((s.beats - 1) * s.periodUs > (m.beats - 1) * m.periodUs ? s : m), segs[0]);

// Whether two grids put beat 1 at the same place on their main segments
// (modulo a whole bar). Unknown either way is not the same line.
export function sameBarLine(a: TrackGrid, b: TrackGrid): boolean {
  if (!a.segments.length || !b.segments.length || a.beatsPerBar == null || a.beatsPerBar !== b.beatsPerBar) return false;
  const ma = mainSegment(a.segments);
  const mb = mainSegment(b.segments);
  if (ma.downbeatMs == null || mb.downbeatMs == null) return false;
  const barMs = (ma.periodUs / 1000) * a.beatsPerBar;
  let d = (mb.downbeatMs - ma.downbeatMs) % barMs;
  if (d < 0) d += barMs;
  return Math.min(d, barMs - d) <= LINE_MATCH_MS;
}

// The stored grid with the whole-track fit's figures in it. `stored` is
// getGrid's answer, its kick shift (if any) already applied; undoing that
// shift gives the line the kick verdict was judged on.
export function shadowSide(stored: TrackGrid, whole: WholeTrackBeatGrid | null): ShadowSide {
  if (!whole) return { ok: false, why: 'no whole-track grid' };
  const fit = fitWholeTrackGrid(whole);
  if (!fit) {
    return {
      ok: false,
      why: gridMissReason(whole.beatsMs) === 'no-beat'
        ? 'too few beats in the whole-track grid'
        : 'no steady tempo in the whole-track grid',
    };
  }
  const unshifted: TrackGrid = stored.barShift
    ? { ...stored, segments: shiftedSegments(stored.segments, -stored.barShift), barShift: 0 }
    : stored;
  const grid: TrackGrid = {
    ...stored,
    status: 'ok',
    bpm: fit.bpm,
    beatsPerBar: fit.beatsPerBar,
    segments: fit.segments.map((s) => ({ ...s })),
    coverage: fit.coverage,
    residualMs: fit.residualMs,
    downbeatAgreement: fit.downbeatAgreement,
    downbeatHalfbar: fit.downbeatHalfbar,
    downbeatDropDb: fit.downbeatDropDb,
    downbeatPhase: fit.downbeatPhase,
    mainShare: fit.mainShare,
    decodedMs: fit.decodedMs,
    barShift: 0,
  };
  if (!stored.barShift) return { ok: true, grid, kickShift: 'none' };
  if (!sameBarLine(unshifted, grid)) return { ok: true, grid, kickShift: 'dropped' };
  const shift = gridDecision(grid, grid.headBpm, gridPolicyOptions()).kick?.shift ?? 0;
  if (!shift) return { ok: true, grid, kickShift: 'dropped' };
  grid.segments = shiftedSegments(grid.segments, shift);
  grid.barShift = shift;
  return { ok: true, grid, kickShift: 'applied' };
}

export interface ShadowSeamRecord {
  live: 'ok' | 'refused';
  shadow: 'ok' | 'refused';
  liveReason?: string;
  shadowReason?: string;
  // Both ok: the shadow plan minus the live one.
  aBpmDelta?: number;
  bBpmDelta?: number;
  outCueDeltaMs?: number;
  inCueDeltaMs?: number;
  leadDeltaMs?: number;
  kindChanged?: boolean;
  // |inCueDeltaMs| past a third of a beat: the shadow would enter on another beat.
  otherBeat?: boolean;
  same: boolean;
}

const ms = (s: number) => Math.round(s * 1000);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

// Pure: how the shadow plan differs from the live one.
export function compareSeams(live: SeamVerdict, shadow: SeamVerdict): ShadowSeamRecord {
  if (!live.ok || !shadow.ok) {
    return {
      live: live.ok ? 'ok' : 'refused', shadow: shadow.ok ? 'ok' : 'refused',
      ...(live.ok ? {} : { liveReason: live.reason }), ...(shadow.ok ? {} : { shadowReason: shadow.reason }),
      same: !live.ok && !shadow.ok,
    };
  }
  const a = live.plan;
  const b = shadow.plan;
  const inCueDeltaMs = ms(b.inCueSec - a.inCueSec);
  const outCueDeltaMs = ms(b.outCueSec - a.outCueSec);
  const beatMs = 60_000 / a.bBpm;
  const rec: ShadowSeamRecord = {
    live: 'ok', shadow: 'ok',
    aBpmDelta: r3(b.aBpm - a.aBpm), bBpmDelta: r3(b.bBpm - a.bBpm),
    outCueDeltaMs, inCueDeltaMs, leadDeltaMs: ms(b.leadSec - a.leadSec),
    kindChanged: a.kind !== b.kind,
    otherBeat: Math.abs(inCueDeltaMs) > beatMs / 3,
    same: false,
  };
  rec.same = !rec.kindChanged && Math.abs(inCueDeltaMs) <= 5 && Math.abs(outCueDeltaMs) <= 5
    && Math.abs(rec.aBpmDelta!) < 0.01 && Math.abs(rec.bBpmDelta!) < 0.01;
  return rec;
}

export interface ShadowSeam extends Partial<ShadowSeamRecord> {
  aSide: 'fit' | string;
  bSide: 'fit' | string;
  aKick?: 'applied' | 'none' | 'dropped';
  bKick?: 'applied' | 'none' | 'dropped';
}

// The seam the queue planned without a phrase window (`liveBase`), planned
// again on both fitted sides. A side with no fit is named and nothing is
// compared: the record still counts how often the shadow could not run.
export function shadowSeam(
  input: SeamInput, live: SeamVerdict,
  a: { stored: TrackGrid; whole: WholeTrackBeatGrid | null },
  b: { stored: TrackGrid; whole: WholeTrackBeatGrid | null },
): ShadowSeam {
  const sa = shadowSide(a.stored, a.whole);
  const sb = shadowSide(b.stored, b.whole);
  const out: ShadowSeam = { aSide: sa.ok ? 'fit' : sa.why, bSide: sb.ok ? 'fit' : sb.why };
  if (!sa.ok || !sb.ok) return out;
  const fitOf = (g: TrackGrid) => ({ segments: g.segments, beatsPerBar: g.beatsPerBar, bpm: g.bpm, residualMs: g.residualMs });
  const shadow = planHotMixSeam({ ...input, a: { ...input.a, ...fitOf(sa.grid) }, b: { ...input.b, ...fitOf(sb.grid) } });
  return { ...out, aKick: sa.kickShift, bKick: sb.kickShift, ...compareSeams(live, shadow) };
}
