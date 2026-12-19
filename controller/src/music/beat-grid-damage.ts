// Fork (B47/B46): the whole-track grid's damage record (library.db
// `whole_track_grid_damage`, created by library-db/schema.ts). One writer,
// recordGridDamage(), called by whole-beat-grid.ts with the verdict
// beat-grid-damage-policy.ts reached; read by the Damaged files report
// (damaged-files-report.ts) and, through the policy's SQL, by the Backfill.
import type Database from 'better-sqlite3';
import type { GridDamageReason, GridDamageVerdict, GridDecodeError } from './beat-grid-damage-policy.js';

export interface GridDamageSource { sha256?: string | null; bytes?: number | null }

export interface GridDamageRow {
  trackId: string;
  verdict: GridDamageVerdict;
  kind: 'tail' | 'mid';
  atMs: number | null;
  endMs: number | null;
  lostFrames: number | null;
  lostMs: number | null;
  positionsMs: number[];
  reason: GridDamageReason | null;
  sourceBytes: number | null;
  sourceSha256: string | null;
  recordedAt: string;
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

// Write (or, with 'clear', remove) a track's record. Inside the caller's
// transaction when it has one (the grid save), so a grid and its record
// never disagree.
export function recordGridDamage(
  db: Database.Database,
  trackId: string,
  verdict: GridDamageVerdict | 'clear' | null,
  decodeError: GridDecodeError | null | undefined,
  source: GridDamageSource | null | undefined,
  at: string = new Date().toISOString(),
): void {
  if (verdict == null) return;
  if (verdict === 'clear') {
    db.prepare('DELETE FROM whole_track_grid_damage WHERE track_id = ?').run(trackId);
    return;
  }
  if (!decodeError) return;
  db.prepare(`INSERT INTO whole_track_grid_damage
      (track_id, verdict, kind, at_ms, end_ms, lost_frames, lost_ms, positions_json, source_bytes, source_sha256, recorded_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET verdict = excluded.verdict, kind = excluded.kind, at_ms = excluded.at_ms,
        end_ms = excluded.end_ms, lost_frames = excluded.lost_frames, lost_ms = excluded.lost_ms,
        positions_json = excluded.positions_json, source_bytes = excluded.source_bytes,
        source_sha256 = excluded.source_sha256, recorded_at = excluded.recorded_at, reason = excluded.reason`)
    .run(trackId, verdict, decodeError.kind, finite(decodeError.atMs), finite(decodeError.endMs),
      finite(decodeError.lostFrames), finite(decodeError.lostMs),
      decodeError.positionsMs?.length ? JSON.stringify(decodeError.positionsMs.map(Math.round)) : null,
      finite(source?.bytes), typeof source?.sha256 === 'string' ? source.sha256 : null, at,
      decodeError.reason ?? null);
}

// The Library page's count of recorded files per verdict (library-overview.ts):
// the table holds one row per damaged file, a handful on any library, and
// the join leaves out a pruned track's row the next open drops anyway.
export function gridDamageCounts(db: Database.Database): Record<GridDamageVerdict, number> {
  const counts: Record<GridDamageVerdict, number> = { tolerated: 0, refused: 0, pending: 0 };
  if (!hasGridDamageTable(db)) return counts;
  const rows = db.prepare(`SELECT d.verdict AS verdict, COUNT(*) AS n FROM whole_track_grid_damage d
    JOIN tracks t ON t.id = d.track_id GROUP BY d.verdict`).all() as Array<{ verdict: string; n: number }>;
  for (const r of rows) {
    if (r.verdict === 'tolerated' || r.verdict === 'refused' || r.verdict === 'pending') counts[r.verdict] = r.n;
  }
  return counts;
}

export function parsePositions(json: string | null): number[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

export function hasGridDamageTable(db: Database.Database): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'whole_track_grid_damage'`).get();
}
