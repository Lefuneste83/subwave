// Verify the complete recording before reusing a grid during preparation and
// before saving new evidence. Playback verifies against the resolved audio.
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { logEvent } from '../observability/events.js';
import * as settings from '../settings.js';
import { beatGridSourceSchema, wholeTrackBeatGridSchema, type BeatGridSource, type WholeTrackBeatGrid } from '../schemas/beat-grid.js';
import { requestWholeBeatGrid, type BeatGridDevice } from './analyzer.js';
import { analyzerJobActive, claimAnalyzerJob, releaseAnalyzerJob } from './analyzer-job-slot.js';
import { decodeWholeBeatGrid, encodeWholeBeatGrid } from './beat-grid-codec.js';
import { damageHolds, damageVerdictOf, decodeErrorOf, type GridDecodeError } from './beat-grid-damage-policy.js';
import { recordGridDamage } from './beat-grid-damage.js';
import { requestBeatGridCoverageRefresh } from './beat-grid-coverage.js';
import { getDb, getDbNonce, requireDb } from './library-db.js';
import * as subsonic from './subsonic.js';

type Preparation =
  | { outcome: 'measured' | 'reused'; grid: WholeTrackBeatGrid; device?: 'cpu' | 'gpu'; fallbackReason?: string; decodeError?: DecodeError }
  | { outcome: 'conflict'; code: ConflictCode; reason: string }
  | { outcome: 'missing' | 'unavailable' | 'failed'; reason: string; decodeError?: DecodeError };

// Fork: where the whole-track decode met a decode error (analyze_worker.py
// whole_grid_pcm): `tail`, within a second of the end, kept; `mid`, earlier,
// refused unless the tolerant decode filled its few lost frames in place
// (B47: `tolerated`, with the counted `lostFrames`/`lostMs`/`positionsMs`).
// Logged with the backfill's and the background's events, and recorded per
// track (beat-grid-damage.ts) for the Damaged files report.
export type DecodeError = GridDecodeError;
export { decodeErrorOf };

// The record never fails a preparation: a station whose damage table could
// not be made measures and retries as before.
function noteDamage(
  db: ReturnType<typeof requireDb>, trackId: string, outcome: 'measured' | 'failed',
  decodeError: DecodeError | undefined, source: BeatGridSource | undefined,
): void {
  try {
    recordGridDamage(db, trackId, damageVerdictOf(outcome, decodeError), decodeError, source);
  } catch {
    // degrade silently
  }
}

// A stored "too damaged" verdict that still holds for this file (policy).
function damageHeld(trackId: string, fileSize: number | null): boolean {
  try {
    const row = requireDb().prepare(`SELECT verdict, source_bytes AS sourceBytes
      FROM whole_track_grid_damage WHERE track_id = ?`).get(trackId) as { verdict: string | null; sourceBytes: number | null } | undefined;
    return damageHolds(row ?? null, fileSize);
  } catch {
    return false;
  }
}

// Why a preparation could not run or could not be saved. Callers branch on the
// code; `reason` is the operator-facing text and may change.
//   grid-busy   another grid preparation holds the slot
//   stems-busy  a pick-time stem separation holds the analyzer
//   changed     the track row or recording moved during preparation
//   size        the measured recording's size is not the library's
export type ConflictCode = 'grid-busy' | 'stems-busy' | 'changed' | 'size';

interface TrackSnapshot {
  rowId: number;
  bytes: number | null;
  path: string | null;
  title: string | null;
  revision: string | null;
  gridJson: string | null;
  gridBlob: Buffer | null;
  encodingVersion: number | null;
  sourceBytes: number | null;
}

function snapshot(trackId: string): TrackSnapshot | undefined {
  return requireDb().prepare(`
    SELECT t.rowid AS rowId, t.file_size AS bytes, t.file_path AS path, t.title,
           g.revision, g.grid_json AS gridJson, g.grid_blob AS gridBlob,
           g.encoding_version AS encodingVersion, g.source_bytes AS sourceBytes
    FROM tracks t LEFT JOIN whole_track_beat_grids g ON g.track_id = t.id WHERE t.id = ?
  `).get(trackId) as TrackSnapshot | undefined;
}

function sameSnapshot(a: TrackSnapshot, b: TrackSnapshot | undefined): boolean {
  return !!b && a.rowId === b.rowId && a.bytes === b.bytes && a.path === b.path
    && a.title === b.title && a.revision === b.revision;
}

// The stored grid through the one decoder (beat-grid-codec.ts: formats 0, 1
// and 2), then the schema.
function parseSavedGrid(gridJson: string | null, gridBlob: Buffer | null, encodingVersion: number | null): WholeTrackBeatGrid | null {
  try {
    const raw = decodeWholeBeatGrid(gridJson, gridBlob, encodingVersion);
    if (raw == null) return null;
    const parsed = wholeTrackBeatGridSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Whole-track grids (preparation and on-air timing) are the operator's own
// switch, off unless audio.wholeTrackBeatGrids is set on. ANALYZE_DOWNBEATS
// opts the analyzer's head and tail window grids in to Beat This and never
// turns this on: a station that tried window grids has not asked for new
// timing on air.
export function wholeBeatGridEnabled(): boolean {
  return settings.get().audio.wholeTrackBeatGrids === true;
}

// Fork (I45 step 3): shadow mode, audio.wholeTrackGridShadow, off by default.
// It prepares and stores whole-track grids exactly as the switch above does
// (background, backfill, the per-track route) but nothing airs from them:
// cachedWholeBeatGrid stays behind wholeBeatGridEnabled(), and the Hot Mix
// seam only compares its plan with one timed on the fitted grid
// (music/whole-grid-shadow.ts). Rolling back is the switch alone.
export function wholeBeatGridShadow(): boolean {
  return settings.get().audio.wholeTrackGridShadow === true;
}

// Whether whole-track grids are prepared at all: on air, or in shadow.
export function wholeBeatGridPrepareEnabled(): boolean {
  return wholeBeatGridEnabled() || wholeBeatGridShadow();
}

// The analyzer reads in this container, so this is findLibraryFile(), never
// getLocalPath(), whose proof is the mixer's. A file at another size is not
// the recording the library row describes: the URL route measures that one.
function localAudioPath(row: TrackSnapshot | undefined, trackId: string): string | null {
  if (!row?.path || row.bytes == null || !row.title) return null;
  const path = subsonic.findLibraryFile({ id: trackId, path: row.path, size: row.bytes, title: row.title });
  if (!path) return null;
  try {
    return statSync(path).size === row.bytes ? path : null;
  } catch {
    return null;
  }
}

function savedGridFor(row: TrackSnapshot | undefined): WholeTrackBeatGrid | null {
  const grid = row && parseSavedGrid(row.gridJson, row.gridBlob, row.encodingVersion);
  return grid && (row?.bytes == null || row.bytes === grid.source.bytes)
    && (row?.sourceBytes == null || row.sourceBytes === grid.source.bytes) ? grid : null;
}

// The saved ready grid for a track whatever the on-air switch says, for the
// shadow comparison only (never the mixer's read). Null on any doubt.
export function savedWholeBeatGrid(trackId: string): WholeTrackBeatGrid | null {
  if (!getDb()) return null;
  try {
    const grid = savedGridFor(snapshot(trackId));
    return grid?.status === 'ready' ? grid : null;
  } catch {
    return null;
  }
}

// Candidate only. The mixer compares its raw download to source before use.
export function cachedWholeBeatGrid(trackId: string | null | undefined): WholeTrackBeatGrid | null {
  if (!wholeBeatGridEnabled() || !trackId || !getDb()) return null;
  try {
    const grid = savedGridFor(snapshot(trackId));
    return grid?.status === 'ready' ? grid : null;
  } catch {
    return null;
  }
}

const sameSource = (a: BeatGridSource, b?: BeatGridSource) => !!b && a.sha256 === b.sha256 && a.bytes === b.bytes;
const sourceChanged: Preparation = { outcome: 'conflict', code: 'changed', reason: 'The recording or its library entry changed during preparation. Try again.' };
let preparing = false;
// Fork: tracks being measured right now, by any path, so two preparations
// never measure the same track; and how many bulk (library backfill) lanes
// are in flight. A bulk preparation takes neither `preparing` nor the
// analyzer job slot: those stay the on-air paths' (beat-grid-backfill-policy.ts).
const inFlightTracks = new Set<string>();
let bulkInFlight = 0;
export function bulkBeatGridsInFlight(): number { return bulkInFlight; }
export function onAirBeatGridPreparing(): boolean { return preparing; }
const backgroundRetries = new Map<string, { row: TrackSnapshot; dbNonce: string; after: number }>();

// Limit speculative work to ordinary recordings. Explicit preparation still
// accepts longer tracks. Both paths share the same preparation slot.
const MAX_BACKGROUND_TRACK_SEC = 15 * 60;
const MAX_BACKGROUND_TRACK_BYTES = 128 * 1024 * 1024;
const BACKGROUND_RETRY_MS = 30 * 60_000;
const MAX_BACKGROUND_RETRIES = 512;

export async function prepareQueuedWholeBeatGrid(
  tracks: readonly ({ id?: string | null; duration?: number | null } | undefined)[],
): Promise<void> {
  if (!wholeBeatGridPrepareEnabled() || preparing || analyzerJobActive('pick-time-stems') || !getDb()) return;
  const dbNonce = getDbNonce();
  for (const track of tracks) {
    if (!track?.id || !track.duration || track.duration < 0 || track.duration > MAX_BACKGROUND_TRACK_SEC) continue;
    const row = snapshot(track.id);
    if (!row || (row.bytes ?? 0) > MAX_BACKGROUND_TRACK_BYTES || savedGridFor(row)) continue;
    // Fork (B47): a file too damaged to measure is not retried until it changes.
    if (damageHeld(track.id, row.bytes)) continue;
    const trackId = track.id;
    const retry = backgroundRetries.get(trackId);
    if (retry && retry.dbNonce === dbNonce && sameSnapshot(retry.row, row) && Date.now() < retry.after) continue;
    backgroundRetries.delete(trackId);
    const startedAt = new Date().toISOString();
    const started = performance.now();
    logEvent('beatGrid.backgroundStarted', { trackId, startedAt });
    let result: Preparation;
    try {
      result = await prepareWholeBeatGrid(trackId, settings.get().audio.beatGridPickTimeDevice);
    } catch {
      result = { outcome: 'failed', reason: 'Background beat-grid preparation request failed.' };
    }
    logEvent('beatGrid.backgroundFinished', {
      trackId, startedAt, elapsedMs: Math.round(performance.now() - started),
      outcome: result.outcome,
      gridStatus: 'grid' in result ? result.grid.status : null,
      device: 'device' in result ? result.device : null,
      fallbackReason: 'fallbackReason' in result ? result.fallbackReason : null,
      reason: 'reason' in result ? result.reason : null,
      decodeError: 'decodeError' in result ? result.decodeError ?? null : null,
    });
    if (result.outcome !== 'measured' && result.outcome !== 'reused') {
      if (result.outcome === 'conflict' && result.code === 'stems-busy') return;
      backgroundRetries.set(trackId, { row, dbNonce, after: Date.now() + BACKGROUND_RETRY_MS });
      if (backgroundRetries.size > MAX_BACKGROUND_RETRIES) {
        const oldest = backgroundRetries.keys().next().value;
        if (oldest !== undefined) backgroundRetries.delete(oldest);
      }
    }
    return;
  }
}

export async function prepareWholeBeatGrid(
  trackId: string, device: BeatGridDevice = 'auto', refresh = false, opts: { bulk?: boolean } = {},
): Promise<Preparation> {
  if (!wholeBeatGridPrepareEnabled()) {
    return { outcome: 'unavailable', reason: 'Beat This is off.' };
  }
  const bulk = opts.bulk === true;
  if (inFlightTracks.has(trackId)) return { outcome: 'conflict', code: 'grid-busy', reason: 'This track\'s beat grid is already being prepared.' };
  if (bulk && analyzerJobActive('pick-time-stems')) {
    return { outcome: 'conflict', code: 'stems-busy', reason: 'The analyzer is busy with pick-time stem separation.' };
  }
  if (preparing) return { outcome: 'conflict', code: 'grid-busy', reason: 'A beat grid is already being prepared.' };
  const before = snapshot(trackId);
  if (!before) return { outcome: 'missing', reason: 'This track is not in the library.' };
  const dbNonce = getDbNonce();
  const isCurrent = () => dbNonce === getDbNonce() && sameSnapshot(before, snapshot(trackId));
  const cached = refresh ? null : savedGridFor(before);
  const path = localAudioPath(before, trackId);

  if (bulk) bulkInFlight++;
  else preparing = true;
  inFlightTracks.add(trackId);
  try {
    if (!bulk && !claimAnalyzerJob('beat-grid')) {
      return { outcome: 'conflict', code: 'stems-busy', reason: 'The analyzer is busy with pick-time stem separation.' };
    }
    let answer;
    try {
      answer = await requestWholeBeatGrid(trackId, 'beat_grid', cached?.source, device, path ?? undefined);
    } finally {
      if (!bulk) releaseAnalyzerJob('beat-grid');
    }
    if (answer?.status === 'unavailable') {
      return { outcome: 'unavailable', reason: answer.reason ?? 'Beat This is unavailable on the analyzer.' };
    }
    const decodeError = decodeErrorOf((answer?.data as Record<string, unknown> | undefined)?.decode_error);
    if (answer?.status !== 'ok') {
      // Fork (B47): a decode refusal is remembered against the file the
      // analyzer fingerprinted, while the library row is still the one
      // measured (beat-grid-damage-policy.ts).
      if (decodeError && isCurrent()) {
        const source = beatGridSourceSchema.safeParse(answer?.data?.beat_grid_source);
        noteDamage(requireDb(), trackId, 'failed', decodeError, source.success ? source.data : undefined);
      }
      // The worker's own reason says why (a rejected model output, a decode
      // failure); without it every failure read alike in the logs.
      const why = typeof answer?.reason === 'string' && answer.reason.trim() ? ` (${answer.reason.trim()})` : '';
      return { outcome: 'failed', reason: `The analyzer could not measure a whole-track beat grid${why}.`, ...(decodeError ? { decodeError } : {}) };
    }
    if (cached && sameSource(cached.source, beatGridSourceSchema.safeParse(answer.data?.beat_grid_source).data)) {
      return isCurrent() ? { outcome: 'reused', grid: cached } : sourceChanged;
    }

    const parsed = wholeTrackBeatGridSchema.safeParse(answer.data?.whole_beat_grid);
    if (!parsed.success) return { outcome: 'failed', reason: 'The analyzer returned an invalid whole-track beat grid.' };
    const grid = parsed.data;
    if (before.bytes != null && grid.source.bytes !== before.bytes) {
      return { outcome: 'conflict', code: 'size', reason: `The library records ${before.bytes} bytes and the current stream has ${grid.source.bytes} bytes.` };
    }

    // The worker fingerprints the exact local copy it measured and rechecks a
    // shared path after inference. Playback verifies the same digest on air.
    const db = requireDb();
    const { blob: gridBlob, encoding } = encodeWholeBeatGrid(grid);
    const revision = randomUUID();
    const measuredAt = new Date().toISOString();
    const savedGrid = db.transaction(() => {
      if (!isCurrent()) return false;
      db.prepare(`INSERT INTO whole_track_beat_grids
        (track_id, revision, grid_json, grid_blob, encoding_version, status, source_bytes, model, model_sha256, measured_at)
        VALUES (?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET revision = excluded.revision, grid_json = '{}',
          grid_blob = excluded.grid_blob, encoding_version = excluded.encoding_version,
          status = excluded.status, source_bytes = excluded.source_bytes, model = excluded.model,
          model_sha256 = excluded.model_sha256, measured_at = excluded.measured_at`)
        .run(trackId, revision, gridBlob, encoding, grid.status, grid.source.bytes, grid.model, grid.modelSha256, measuredAt);
      noteDamage(db, trackId, 'measured', decodeError, grid.source);
      return true;
    }).immediate();
    if (savedGrid) requestBeatGridCoverageRefresh();
    const measuredDevice = answer.data?.beat_grid_device;
    const fallbackReason = answer.data?.beat_grid_fallback_reason;
    return savedGrid ? {
      outcome: 'measured', grid,
      ...(measuredDevice === 'cpu' || measuredDevice === 'gpu' ? { device: measuredDevice } : {}),
      ...(typeof fallbackReason === 'string' && fallbackReason ? { fallbackReason } : {}),
      ...(decodeError ? { decodeError } : {}),
    } : sourceChanged;
  } finally {
    inFlightTracks.delete(trackId);
    if (bulk) bulkInFlight--;
    else preparing = false;
  }
}
