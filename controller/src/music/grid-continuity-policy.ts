// The main grid line through a short edge segment (a phrase-mix seam only;
// `audio.phraseMainLine`, off by default). Pure: grid segments in, how far a
// seam may lean on one segment's beat line out.
//
// A beat tracker often closes a track on a SHORT segment of its own: the
// outro's kick drops out, the off-beat hats or an off-beat bass are left, and
// the tracker re-locks half a beat off (or a few tens of ms off) the line it
// held for the whole record. It opens some tracks the same way, a short intro
// segment before the main one. The beat itself does not move: a record's beat
// is one line from its first kick to its last. Hot Mix's planner
// (hot-mix-seam.ts) keeps every overlap inside ONE segment, which is right
// for the searched beat mix (it can always pick a window inside the main
// segment) but refuses the phrase mix, whose window is named by the
// structure: an outgoing overlap that starts on the main segment and runs a
// few bars into such an outro, or an incoming entry a few bars before the main
// segment starts. Measured on air 8-9 Dec: 14 phrase seams refused
// 'grid-unsteady', 11 of them this shape.
//
// The rule, each side only past what the planner already allows:
//  - OUTGOING: the overlap may run past the end of the segment holding its
//    first downbeat (the main one, at least MAIN_MIN_BEATS long) on that
//    segment's own line, through at most ONE later segment, the track's last,
//    when that one is short (at most EDGE_MAX_SHARE of the main one's beats)
//    and starts within EDGE_GAP_MAX_BARS of the main one's last beat, whatever
//    its phase, as long as its tempo would drift no more than EDGE_DRIFT_MAX_SEC
//    from the main line by the end of the reach (a real tempo change in the
//    outro is not a tracker re-lock), and one bar past that (the last stored
//    bar's own length: the structure's last bar starts on the grid's last
//    downbeat). With no later segment, one bar past the main one's last beat.
//    The planner still cuts before the track's effective end.
//  - INCOMING: when the entry sits in the track's FIRST segment, short by the
//    same measure, the main segment after it (within the same gap) lends its
//    line backwards: the entry is the main line's downbeat within the window's
//    match of the structure's entry, the same drift bound holds over the span
//    it lends across, and the main line counted from there must put the
//    structure's first hard kick (the window's punch) where the overlap ends,
//    within the same match. A structure measured on a short segment half a
//    beat off its main line fails that match and stays refused, as does one
//    whose bars skip a beatless gap.
// Never used for the searched beat mix, never ahead of the plan the planner
// makes without it, so no seam planned before moves.
import type { GridSegment } from './library-db/grid.js';

export const MAIN_MIN_BEATS = 128;
export const EDGE_MAX_SHARE = 0.25;
export const EDGE_GAP_MAX_BARS = 2;
export const EDGE_DRIFT_MAX_SEC = 0.02;

const periodOf = (s: GridSegment) => s.periodUs / 1e6;
const startOf = (s: GridSegment) => s.anchorMs / 1000;
const endOf = (s: GridSegment) => startOf(s) + (s.beats - 1) * periodOf(s);
const byStart = (segs: readonly GridSegment[]) => [...segs].sort((x, y) => x.anchorMs - y.anchorMs);

// Whether `edge` is a short neighbour of `main` the main line may run through:
// short, close, and not a real tempo change over `spanSec`.
function shortNeighbour(main: GridSegment, edge: GridSegment, gapSec: number, spanSec: number, beatsPerBar: number): boolean {
  if (main.beats < MAIN_MIN_BEATS || edge.beats > EDGE_MAX_SHARE * main.beats) return false;
  if (!(edge.periodUs > 0) || gapSec > EDGE_GAP_MAX_BARS * beatsPerBar * periodOf(main) + 1e-6) return false;
  return Math.abs(periodOf(edge) / periodOf(main) - 1) * Math.max(0, spanSec) <= EDGE_DRIFT_MAX_SEC + 1e-9;
}

// The outgoing side: the latest file second the overlap may END at on `main`'s
// line, or null when the rule does not reach past what the planner allows.
export function outgoingMainLineEndSec(segments: readonly GridSegment[], main: GridSegment, beatsPerBar: number): number | null {
  if (main.beats < MAIN_MIN_BEATS || !(main.periodUs > 0)) return null;
  const bar = beatsPerBar * periodOf(main);
  const later = byStart(segments).filter((s) => s.anchorMs > main.anchorMs);
  if (!later.length) return endOf(main) + bar;
  if (later.length > 1) return null;
  const edge = later[0];
  const reach = endOf(edge) + bar;
  return shortNeighbour(main, edge, startOf(edge) - endOf(main), reach - endOf(main), beatsPerBar) ? reach : null;
}

// The incoming side: the main segment's line lent back over a short first
// segment, as one segment that starts on the entry, or null. `matchSec` is the
// planner's window match (WINDOW_MATCH_SEC); `overlapBeats` the window's.
export function incomingMainLineSegment(
  segments: readonly GridSegment[], beatsPerBar: number,
  win: { bEntrySec: number; bPunchSec?: number | null }, overlapBeats: number, matchSec: number,
): GridSegment | null {
  if (win.bPunchSec == null || !Number.isFinite(win.bPunchSec)) return null;
  const segs = byStart(segments);
  if (segs.length < 2) return null;
  const [edge, main] = segs;
  if (main.downbeatMs == null || win.bEntrySec >= startOf(main)) return null;
  if (win.bEntrySec < startOf(edge) - matchSec) return null;
  const p = periodOf(main);
  if (!shortNeighbour(main, edge, startOf(main) - endOf(edge), startOf(main) - win.bEntrySec, beatsPerBar)) return null;
  const bar = beatsPerBar * p;
  const db = main.downbeatMs / 1000;
  const at = db - Math.round((db - win.bEntrySec) / bar) * bar;
  if (Math.abs(at - win.bEntrySec) > matchSec + 1e-9 || at < 0) return null;
  if (Math.abs(at + overlapBeats * p - win.bPunchSec) > matchSec + 1e-9) return null;
  const lent = Math.round((startOf(main) - at) / p);
  return { anchorMs: at * 1000, periodUs: main.periodUs, beats: main.beats + lent, downbeatMs: at * 1000 };
}
