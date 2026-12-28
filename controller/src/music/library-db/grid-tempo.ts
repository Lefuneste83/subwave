// Which tempo owns a track once the fork's whole-track grid (track_grid) is
// written over it: the one place that rule is spelled in SQL.
//
// Two measurements can hold a track's tempo. Upstream's Librosa Track reading
// lives in tracks.track_bpm and outranks tracks.bpm for playback; an applied
// grid (applied 1 = whole, 2 = tempo alone) is Beat This's, written to
// tracks.bpm. The order is: the operator's own review, the applied grid, then
// upstream's reading. It is a read-side preference: track_bpm is never touched,
// so a reverted (-1) or held (0) grid leaves upstream's reading as it was.
//
// `t` is the tracks row in every fragment. track_grid is built at open, and a
// build that failed must not take playback with it: callers pass
// hasGridTable(db), and without the table each fragment is the plain reading.
import type Database from 'better-sqlite3';

export function hasGridTable(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'track_grid'").get();
}

/** 1 when the track's stored tempo is an applied grid's. */
export const gridAppliedSql = (has: boolean): string => (has
  ? 'EXISTS (SELECT 1 FROM track_grid fg WHERE fg.track_id = t.id AND fg.applied IN (1, 2) AND fg.bpm > 0)' : '0');

/** The applied grid's tempo, or NULL. */
export const gridTempoSql = (has: boolean): string => (has
  ? '(SELECT fg.bpm FROM track_grid fg WHERE fg.track_id = t.id AND fg.applied IN (1, 2) AND fg.bpm > 0)' : 'NULL');

/** tracks.bpm as it was before a grid was written over it: what a review chose. */
export const underGridTempoSql = (has: boolean): string => (has
  ? 'COALESCE((SELECT fg.head_bpm FROM track_grid fg WHERE fg.track_id = t.id AND fg.applied IN (1, 2)), t.bpm)' : 't.bpm');
