// Fork (B47): what a whole-track grid measurement says about the FILE, and
// whether that verdict keeps the track out of the automatic runs. Pure: the
// backfill's selection (DAMAGE_HOLDS_SQL), the background preparation
// (damageHolds) and the damage record's writer (whole-beat-grid.ts) all
// decide here, and the truth-table test runs the JS rule and the SQL one
// over the same rows.
//
// The analyzer decodes a whole-track grid strictly. A mid-file decode error in
// an MP3 is decoded again with the lost frames filled with silence at their
// place, and kept while the damage is small (analyze_worker.py
// whole_grid_tolerant_pcm: at most 10 frames and 300 ms). The verdicts:
//   tolerated  a grid was stored past a decode error: the last frame (`tail`)
//              or a few frames filled in place (`mid`, stamped decodeRepair);
//   refused    a mid-file error the tolerant decode would not take: too many
//              lost frames, or damage it cannot count (FLAC, bad frame data);
//   pending    imported from the events of a run older than the tolerant
//              decode (damaged-files-cli --seed-events): judged by the next
//              scan, held by nothing.
// A refused file decodes the same way every time, so a scan that retried it
// would only re-flag it. The verdict holds it out of the Backfill and the
// background preparation until the file changes, judged by its size: the
// library row's file_size against the bytes the analyzer fingerprinted when
// it refused (the same inexpensive check beat-grid-coverage.ts uses for a
// stored grid; the sha256 is kept beside it for the audit). An unknown size on
// either side never holds: a station that cannot tell whether the file changed
// keeps retrying, as before. An explicit per-track preparation is never held.

export type GridDamageVerdict = 'tolerated' | 'refused' | 'pending';

export interface GridDecodeError {
  kind: 'tail' | 'mid';
  atMs: number;
  endMs: number | null;
  lostFrames?: number;
  lostMs?: number;
  positionsMs?: number[];
  tolerated?: boolean;
}

const finiteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// The analyzer's decode note (whole_grid_pcm), read leniently: anything
// unexpected leaves the field out, and a note without a kind and a position
// is no note.
export function decodeErrorOf(v: unknown): GridDecodeError | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if ((o.kind !== 'tail' && o.kind !== 'mid') || !finiteNumber(o.atMs)) return undefined;
  const endMs = finiteNumber(o.endMs) ? o.endMs : null;
  const counted = finiteNumber(o.lostFrames) && o.lostFrames >= 0 ? {
    lostFrames: o.lostFrames,
    ...(finiteNumber(o.lostMs) ? { lostMs: o.lostMs } : {}),
    positionsMs: Array.isArray(o.positionsMs) ? o.positionsMs.filter(finiteNumber) : [],
  } : {};
  return { kind: o.kind, atMs: o.atMs, endMs, ...counted, ...(typeof o.tolerated === 'boolean' ? { tolerated: o.tolerated } : {}) };
}

// The verdict a preparation's outcome leaves, 'clear' when it shows the file
// clean (its record goes), null when it says nothing about the file (a
// failure with no decode error, or a tail note on a failure that came after
// the decode).
export function damageVerdictOf(
  outcome: 'measured' | 'failed',
  decodeError: GridDecodeError | null | undefined,
): GridDamageVerdict | 'clear' | null {
  if (outcome === 'measured') return decodeError ? 'tolerated' : 'clear';
  return decodeError?.kind === 'mid' ? 'refused' : null;
}

export interface StoredDamage {
  verdict: string | null;
  sourceBytes: number | null;
}

// Whether a stored verdict keeps the track out of the automatic runs.
export function damageHolds(stored: StoredDamage | null | undefined, fileSize: number | null | undefined): boolean {
  return !!stored && stored.verdict === 'refused'
    && fileSize != null && stored.sourceBytes != null && stored.sourceBytes === fileSize;
}

export const GRID_DAMAGE_TABLE = 'whole_track_grid_damage';

// damageHolds over a library row `t` (tracks), for the Backfill's selection.
export const DAMAGE_HOLDS_SQL = `EXISTS (SELECT 1 FROM ${GRID_DAMAGE_TABLE} d WHERE d.track_id = t.id
  AND d.verdict = 'refused' AND t.file_size IS NOT NULL AND d.source_bytes IS NOT NULL AND d.source_bytes = t.file_size)`;
