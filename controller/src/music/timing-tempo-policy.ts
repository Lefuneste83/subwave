// Whether on-air timing may use a track's stored tempo (fork B41 step 3).
//
// The stored tempo is the head's (librosa over the first 40 s) unless a
// Beat This grid replaced it, whole (`applied` = 1) or its tempo alone (2,
// beat-this-tempo-policy.ts). Two kinds of track keep a head tempo nothing
// vouches for:
//   - the grid is unmeasurable: Beat This found no steady pulse over the whole
//     file (no-beat, no-steady-grid, too-short). Its raw beats on these were
//     measured 16 Dec: of 5,492, only ~95 keep regular gaps;
//   - the grid measured a tempo, held, that has no musical relation to the
//     head's: folded by octaves, neither the same, three-to-two nor
//     four-to-three (`RELATED`). Then one of the two is wrong and nothing says
//     which.
// For those, with `audio.unknownTempoTiming` on, the timing readers see the
// tempo as unknown (queue.mixAnalysisFor and the tail tempo, stem-blend), and
// every one already has a fallback for that: a time-based crossfade, fixed
// effect periods, no stem blend. The seam fit then judges the key alone
// (mix.ts mixCompat `tempoUnknown`), never a clash. Display, search, picks and
// prompts keep the stored tempo.
//
// Every other track is trusted as before: an applied grid, an operator-
// reverted one (-1, the operator's choice), a held grid at the head's tempo,
// an octave of it, or three-to-two / four-to-three of it (with
// `audio.beatThisTempo` on those take Beat This's tempo, beat-this-tempo-
// policy.ts; off, the head's, as before), no grid row yet, or a failed
// measurement (no verdict).

export interface TimingTempoFacts {
  status: string | null;   // track_grid.status; null = no row
  applied: number | null;  // track_grid.applied
  gridBpm: number | null;  // track_grid.bpm (the grid's own tempo)
  storedBpm: number | null; // tracks.bpm
}

// The folded ratios (in [1, 2)) a held grid may sit at against the head and
// still be trusted to describe the same pulse: same/octave, 4:3, 3:2.
export const RELATED = [1, 4 / 3, 3 / 2] as const;
// How near a folded ratio must be to one of them, as a share.
export const RELATED_BAND = 0.05;

const usable = (v: number | null | undefined): v is number => v != null && Number.isFinite(v) && v > 0;

// The ratio folded by octaves into [1, 2).
export function foldRatio(r: number): number {
  let f = r;
  while (f >= 2) f /= 2;
  while (f < 1) f *= 2;
  return f;
}

export function relatedTempos(a: number, b: number): boolean {
  const f = foldRatio(a / b);
  // 2 folds to 1; a ratio just under 2 is an octave too.
  return RELATED.some((x) => Math.abs(f / x - 1) <= RELATED_BAND) || Math.abs(f / 2 - 1) <= RELATED_BAND;
}

// Whether the stored tempo is unknown for on-air timing.
export function timingTempoUnknown(f: TimingTempoFacts | null | undefined, on: boolean): boolean {
  if (!on || !f || f.status == null) return false;
  if (f.status === 'unmeasurable') return true;
  if (f.status !== 'ok' || f.applied !== 0) return false;
  if (!usable(f.gridBpm) || !usable(f.storedBpm)) return false;
  return !relatedTempos(f.gridBpm, f.storedBpm);
}
