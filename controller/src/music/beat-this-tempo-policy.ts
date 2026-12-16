// Beat This's tempo over librosa's for a track whose grid is held (fork B41).
//
// The head tempo is librosa over the first 40 s (ANALYZE_SECONDS): it answers
// in coarse steps and is an octave off on about 1 track in 9. A whole-track
// Beat This grid that passes the gate (grid-policy.ts gridDecision) already
// replaces it, beats and bars included. A grid held for its coverage or its
// steady share still measured the track's main tempo over the whole file, so
// that tempo alone is the better figure, in two cases:
//   - within the refinement band of the head (±10 %): the same tempo, read
//     more finely;
//   - half the head, within the same band (×0.45–0.55): librosa's double
//     time. Measured on the station's held grids 16 Dec: 2,295 within 2 %,
//     1,995 at 2–10 %, 2,432 at half; the operator's ear check in B42 found
//     the halvings mostly right.
// Never twice the head (the operator's check found those doublings wrong),
// never above GRID_WRITE_GATE.maxBpm, never against another version of the
// song that sides with the head (tempo-reference-policy.ts), and never the
// three-to-two, four-to-three or unrelated readings, which no check has
// settled yet.
//
// Only the tempo: the beats and bars stay the head's, and the row is marked
// `applied` = 2 (library-db/grid.ts), which Hot Mix does not read as a mix
// tempo (hot-mix-policy.ts mixTempoOf wants a fully applied grid). Behind
// `audio.beatThisTempo`, off by default: off, the decision is the one before
// this rule, and `npm run grid-apply` writes the head's tempo back.

// The refinement band (grid-policy.ts GRID_WRITE_GATE.refineBand), restated
// here so this module stays a leaf; grid-policy.test pins the two equal.
export const BEAT_THIS_TEMPO_BAND = 0.1;

export interface BeatThisTempoInput {
  on: boolean;
  gridBpm: number | null | undefined;
  headBpm: number | null | undefined;
  // The grid's tempo already passed the gate (then the grid is applied whole).
  tempoPassed: boolean;
  overMax: boolean;
  heldByReference: boolean;
}

const usable = (v: number | null | undefined): v is number => v != null && Number.isFinite(v) && v > 0;

// Whether the grid's tempo alone replaces the head's.
export function beatThisTempoOnly(i: BeatThisTempoInput): boolean {
  if (!i.on || i.tempoPassed || i.overMax || i.heldByReference) return false;
  if (!usable(i.gridBpm) || !usable(i.headBpm)) return false;
  const r = i.gridBpm / i.headBpm;
  // The band's edge is in (a float epsilon, as the refinement's).
  const within = (x: number) => Math.abs(x - 1) <= BEAT_THIS_TEMPO_BAND + 1e-9;
  return within(r) || within(2 * r);
}
