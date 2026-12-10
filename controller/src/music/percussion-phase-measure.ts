// One track's stored percussion phase, measured from its audio
// (music/percussion-phase-policy.ts has the rule and the windows). The decode
// is percussion-phase.ts decodeHighBand's, the one the seam's live check
// reads: sequential with `-ss` as an output option, so a VBR MP3 over HTTP
// reads the timeline the mixer plays. One decode per end (the head windows'
// reads only the file's opening, the tail window's only the 32 bars around
// the last hard kick); each 16-beat fold runs on its own slice, which
// gives the same fold as over the whole decode (the envelope is a 2 ms
// running sum, and every fold starts 120 ms into its slice). Never throws.
import { beatOffset, decodeHighBand, FOLD_SEC, PHASE_SR, type BeatOffset } from './percussion-phase.js';
import {
  HEAD_WINDOWS, STORED_PHASE_VERSION, SUB_BEATS, TAIL_WINDOWS, WINDOW_NAMES, gridBeats, phaseWindowsOf, robustPhase,
  storedWindowOf, windowBeats, type StoredPhase,
} from './percussion-phase-policy.js';
import type { StructurePoints } from './structure-policy.js';
import type { GridSegment } from './library-db/grid.js';

type Runs = ReadonlyArray<readonly [number, number, number]>;

export interface MeasureInput {
  source: string;
  segments: readonly GridSegment[];
  points: StructurePoints;
  runs: Runs;
}

// The folds of one window's beats, SUB_BEATS at a time, each on its slice of
// `pcm` (sample 0 at `fromSec`).
export function slicedSubWindowOffsets(pcm: Int16Array, fromSec: number, beats: readonly number[]): Array<BeatOffset | null> {
  const out: Array<BeatOffset | null> = [];
  for (let q = 0; q + SUB_BEATS <= beats.length; q += SUB_BEATS) {
    const run = beats.slice(q, q + SUB_BEATS);
    const s0 = Math.max(0, Math.floor((run[0] - 2 * FOLD_SEC - fromSec) * PHASE_SR));
    const s1 = Math.min(pcm.length, Math.ceil((run[run.length - 1] + 2 * FOLD_SEC - fromSec) * PHASE_SR));
    out.push(s1 > s0 ? beatOffset(pcm.subarray(s0, s1), PHASE_SR, fromSec + s0 / PHASE_SR, run) : null);
  }
  return out;
}

export async function measureStoredPhase(input: MeasureInput, { timeoutMs = 120_000 } = {}):
  Promise<{ phase: StoredPhase | null; reason: string }> {
  const windows = phaseWindowsOf(input.points, input.runs);
  const beats = gridBeats(input.segments);
  const out = { v: STORED_PHASE_VERSION } as StoredPhase;
  for (const k of WINDOW_NAMES) out[k] = null;
  // One decode per end: the head's windows read only the file's opening.
  for (const group of [HEAD_WINDOWS, TAIL_WINDOWS]) {
    const plan = group.map((k) => {
      const w = windows[k];
      return { k, w, beats: w ? windowBeats(beats, w) : [] };
    });
    for (const p of plan) if (p.w && p.beats.length < SUB_BEATS) out[p.k] = storedWindowOf(p.w, robustPhase([]));
    const used = plan.filter((p) => p.w && p.beats.length >= SUB_BEATS);
    if (!used.length) continue;
    // The decode's first sample is the one nearest the requested start as
    // ffmpeg reads it (0.1 ms text), so the folds count from that sample: the
    // same fold as over the whole file's decode, to the sample.
    const from = Number(Math.max(0, Math.min(...used.map((p) => p.beats[0])) - 2 * FOLD_SEC).toFixed(4));
    const origin = Math.round(from * PHASE_SR) / PHASE_SR;
    const to = Math.max(...used.map((p) => p.beats[p.beats.length - 1])) + 2 * FOLD_SEC;
    const { pcm, reason } = await decodeHighBand(input.source, from, to, timeoutMs);
    if (!pcm) return { phase: null, reason };
    for (const p of used) out[p.k] = storedWindowOf(p.w!, robustPhase(slicedSubWindowOffsets(pcm, origin, p.beats)));
  }
  return { phase: out, reason: 'ok' };
}
