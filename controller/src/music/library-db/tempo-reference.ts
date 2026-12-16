// Gathers and stores the version reference a grid's tempo decision reads
// (music/tempo-reference-policy.ts, grid-policy.ts gridDecision): the tempo
// another version of the same song vouches for. The only writer of
// track_grid.tempo_ref_bpm / tempo_ref_at, called by tracks.applyGridToTrack,
// so every path that writes a grid's decision (a grid landing, `npm run
// grid-apply`) decides on a fresh reference, and every reader of the decision
// sees the one it was written with.
//
// One track's lookup scans `tracks` for titles sharing a word with this one
// (cheap enough per grid landing); a library-wide run builds the index once
// (`tempoReferenceIndex`) and passes it in.

import type Database from 'better-sqlite3';
import { referenceOf, referenceTempo, songKey } from '../tempo-reference-policy.js';
import { setGridTempoRef, type TrackGrid } from './grid.js';

interface VersionRow {
  id: string; artist: string | null; title: string | null;
  applied: number | null; gbpm: number | null; head: number | null;
}

const VERSION_SELECT = `SELECT t.id, t.artist, t.title, g.applied, g.bpm AS gbpm, g.head_bpm AS head
  FROM tracks t JOIN track_grid g ON g.track_id = t.id WHERE g.applied = 1`;

// songKey -> every version's id and the tempo it vouches for (applied grids
// only: nothing else can be a reference).
export type TempoReferenceIndex = Map<string, Array<{ id: string; ref: number }>>;

export function tempoReferenceIndex(d: Database.Database): TempoReferenceIndex {
  const index: TempoReferenceIndex = new Map();
  for (const r of d.prepare(VERSION_SELECT).iterate() as Iterable<VersionRow>) {
    const ref = referenceOf({ applied: r.applied, gridBpm: r.gbpm, headBpm: r.head });
    const key = ref == null ? null : songKey(r.artist, r.title);
    if (key == null || ref == null) continue;
    const list = index.get(key);
    if (list) list.push({ id: r.id, ref });
    else index.set(key, [{ id: r.id, ref }]);
  }
  return index;
}

// The reference for one track, or null when no other version vouches for a
// tempo (or the track has no usable artist and title).
export function tempoReferenceFor(d: Database.Database, id: string, index?: TempoReferenceIndex): number | null {
  const me = d.prepare('SELECT artist, title FROM tracks WHERE id = ?').get(id) as { artist: string | null; title: string | null } | undefined;
  const key = me ? songKey(me.artist, me.title) : null;
  if (!key) return null;
  if (index) return referenceTempo((index.get(key) ?? []).filter((v) => v.id !== id).map((v) => v.ref));
  const word = /[\p{L}\p{N}]{2,}/u.exec(me?.title ?? '')?.[0];
  if (!word) return null;
  const rows = d.prepare(`${VERSION_SELECT} AND t.id <> ? AND t.title LIKE ? ESCAPE '\\'`)
    .all(id, `%${word.replace(/[\\%_]/g, '\\$&')}%`) as VersionRow[];
  return referenceTempo(rows
    .filter((r) => songKey(r.artist, r.title) === key)
    .map((r) => referenceOf({ applied: r.applied, gridBpm: r.gbpm, headBpm: r.head })));
}

// Gathers the reference for this grid measurement and stores it when it
// changed; returns the grid carrying it.
export function refreshTempoReference(d: Database.Database, id: string, g: TrackGrid, index?: TempoReferenceIndex): TrackGrid {
  if (g.status !== 'ok') return g;
  const bpm = tempoReferenceFor(d, id, index);
  const at = bpm == null ? null : g.measuredAt;
  if ((g.tempoRefBpm ?? null) !== bpm || (g.tempoRefAt ?? null) !== at) setGridTempoRef(d, id, bpm, at);
  return { ...g, tempoRefBpm: bpm, tempoRefAt: at };
}
