// The tracks whose entry tempo is within reach of a target's, for the Library's
// Mixes ranking (music/library-mixes.ts): just the id, tempo and key it scores,
// by the same policy playback uses (playback-tempos.ts).
//
// A window can hold half the library, so the read must not visit the rows: a
// `tracks` row carries kilobytes of analysis JSON (#1937). Almost every track
// enters at its Track tempo, which SQLite walks from idx_tracks_mix_track as a
// covering index. Only a song whose Head reading the operator reviewed can enter
// at another tempo, so only those rows are read, and they leave the
// first half, as do the songs a scan found no suitable beat in.
import { requireDb } from './handle.js';
import { hasGridTable } from './grid-tempo.js';
import { NO_BEAT_IDS_SQL, ownedTempoSql, reviewedEdgeSql } from './playback-tempos.js';

/** One candidate: its id, its entry tempo, and musical_key as stored. */
export type MixPoolRow = readonly [id: string, bpm: number, key: string];

// An applied grid outranks the Track reading (grid-tempo.ts). Where the two
// are equal, or there is no Track reading, the index's own key is already the
// grid's; the rows that differ leave the first half and enter by tracks.bpm,
// which an applied grid wrote, through their own small index. A reviewed Track
// outranks the grid, so it joins the reviewed rows.
const mixPoolSql = (hasGrid: boolean) => {
  const applied = `EXISTS (SELECT 1 FROM track_grid fg WHERE fg.track_id = tracks.id AND fg.applied IN (1, 2) AND fg.bpm > 0)`;
  const differs = 'track_bpm IS NOT NULL AND bpm <> track_bpm';
  return `WITH reviewed AS MATERIALIZED (
  SELECT id, tempo, musical_key FROM (
    SELECT t.id, ${hasGrid
    ? `COALESCE(${reviewedEdgeSql('head')}, CASE WHEN r.track_id IS NOT NULL THEN ${ownedTempoSql(true)} END)`
    : reviewedEdgeSql('head', false)} AS tempo, t.musical_key
    FROM (SELECT track_id FROM bpm_listening_evidence WHERE reading = 'head'${hasGrid
    ? `
      UNION SELECT track_id FROM bpm_review WHERE decision IN ('accept','keep')` : ' GROUP BY track_id'}) h
    CROSS JOIN tracks t ON t.id = h.track_id${hasGrid ? `
    LEFT JOIN bpm_review r ON r.track_id = t.id AND r.decision IN ('accept','keep')` : ''}
  ) WHERE tempo IS NOT NULL
)
SELECT id, COALESCE(track_bpm, bpm), musical_key FROM tracks
  WHERE COALESCE(track_bpm, bpm) BETWEEN ? AND ? AND COALESCE(track_bpm, bpm) IS NOT NULL
    AND musical_key IS NOT NULL AND id NOT IN (SELECT id FROM reviewed)
    AND id NOT IN (${NO_BEAT_IDS_SQL})${hasGrid ? `
    AND NOT (${differs} AND ${applied})` : ''}
UNION ALL
SELECT id, tempo, musical_key FROM reviewed WHERE tempo BETWEEN ? AND ? AND musical_key IS NOT NULL${hasGrid ? `
UNION ALL
SELECT id, bpm, musical_key FROM tracks
  WHERE bpm BETWEEN ? AND ? AND ${differs} AND musical_key IS NOT NULL
    AND ${applied} AND id NOT IN (SELECT id FROM reviewed)` : ''}`;
};
export const MIX_POOL_SQL = mixPoolSql(true);

/**
 * Every measured track with an entry tempo inside one of `windows` (inclusive),
 * which must not overlap. Rows come as arrays: a window of a large library is
 * tens of thousands of rows, and an object each costs three times the read.
 */
export function mixPool(windows: ReadonlyArray<{ min: number; max: number }>): MixPoolRow[] {
  const db = requireDb();
  const hasGrid = hasGridTable(db);
  const stmt = db.prepare(hasGrid ? MIX_POOL_SQL : mixPoolSql(false)).raw();
  return windows.flatMap(w => stmt.all(...Array(hasGrid ? 3 : 2).fill([w.min, w.max]).flat()) as MixPoolRow[]);
}
