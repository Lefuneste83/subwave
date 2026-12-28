// Playback uses an edge only when that individual reading was reviewed. The
// Track tempo is used whatever its estimate label: the label says which reading
// to replace first, and a song with a rough tempo must not lose it on air.
// Grid coordinates remain independent of these tempo labels.
import { gridTempoSql, underGridTempoSql } from './grid-tempo.js';
import { BPM_STAMP_SQL, currentUpgrade, noSuitableBeat } from './bpm-review.js';

const positive = (value: string) => `CASE WHEN typeof(${value}) IN ('integer','real') AND ${value} > 0 THEN ${value} END`;

// A scan that found no suitable beat keeps the old catalogue value for undo and
// display. It is hidden from playback only while the recording, grid and saved
// readings still match.
const noBeatJoins = `LEFT JOIN whole_track_beat_grids g ON g.track_id = t.id
  LEFT JOIN bpm_review r ON r.track_id = t.id AND r.stamp = ${BPM_STAMP_SQL}`;
const noBeat = `u.outcome = 'unavailable' AND ${noSuitableBeat} AND ${currentUpgrade} AND r.track_id IS NULL`;

/** The songs hidden that way, read from the scans and never from the library. */
export const NO_BEAT_IDS_SQL = `SELECT t.id FROM bpm_upgrade u CROSS JOIN tracks t ON t.id = u.track_id
  ${noBeatJoins} WHERE ${noBeat}`;

// What the operator chose for the Track, while the decision still describes
// this recording. Read only under an applied grid, which would otherwise hide it.
const reviewedTrackSql = `(SELECT r.chosen_bpm FROM bpm_review r WHERE r.track_id = t.id
  AND r.decision IN ('accept','keep') AND r.stamp = ${BPM_STAMP_SQL} AND r.chosen_bpm > 0)`;

/** The tempo an applied grid leaves the track at (grid-tempo.ts), or NULL
 *  without one: the operator's review, else the grid's. */
export const ownedTempoSql = (hasGrid: boolean) => (hasGrid
  ? `CASE WHEN ${gridTempoSql(true)} IS NOT NULL THEN COALESCE(${reviewedTrackSql}, ${gridTempoSql(true)}) END` : 'NULL');

export function trackTempoSql(hasGrid = true) {
  return `COALESCE(${ownedTempoSql(hasGrid)}, ${positive('t.track_bpm')}, CASE WHEN NOT EXISTS (
    SELECT 1 FROM bpm_upgrade u ${noBeatJoins} WHERE u.track_id = t.id AND ${noBeat}
  ) THEN ${positive('t.bpm')} END)`;
}

export function reviewedEdgeSql(side: 'head' | 'tail', hasGrid = true) {
  const column = side === 'head' ? 't.head_bpm' : 't.tail_bpm';
  const index = side === 'head' ? 1 : 2;
  const preview = '(CASE WHEN json_valid(r.preview_json) THEN r.preview_json END)';
  // Reviews store the SQLite json_array snapshot as a string inside the preview.
  const state = `json_extract(${preview}, '$.state')`;
  return `CASE WHEN ${column} > 0 AND EXISTS (
    SELECT 1 FROM bpm_review r JOIN bpm_listening_evidence e
      ON e.track_id = r.track_id AND e.stamp = r.stamp AND e.token = json_extract(${preview}, '$.token')
    WHERE r.track_id = t.id AND r.stamp = ${BPM_STAMP_SQL}
      AND r.decision IN ('accept','keep') AND r.chosen_bpm = ${underGridTempoSql(hasGrid)}
      AND e.reading = '${side}' AND e.choice IN ('stored','proposed','half','double')
      AND json_extract(CASE WHEN json_valid(${state}) THEN ${state} END, '$[${index}]') = ${column}
  ) THEN ${column} END`;
}
