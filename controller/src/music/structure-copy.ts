// Fork: carries the bar structures of the older `structure` facet
// (track_structure, library-db/structure.ts) over to the table Hot Mix reads
// (track_bar_structures, bar-structure.ts), so a library measured once is not
// read again. Both were measured by the same analyzer code
// (analyze_worker.py measure_structure), the old one on the library's own grid,
// the new one on the fitted whole-track grid, so on the same bar line the
// answers are the same bars.
//
// The rule is therefore the line and nothing else: the bars the analyzer would
// count on today's trusted line (lineRuns, a port of its structure_bars) must
// be the bars the old answer holds, within a millisecond of rounding. Anything
// else stays due, for the bar-line run to measure. Only the last run may
// differ, by one bar: whether the audio holds the very last bar whole is read
// from the decoded audio, and the old answer did that.
//
// An old answer may lack `beatKicks` (a worker from before the kick case): it
// is left out, never made up. Its percussion phase is copied when it was
// measured on those very bars.
//
// A copied row says so in `reason`, which is what undo deletes by. The old rows
// are never touched.

import { deflateRawSync } from 'node:zlib';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { BAR_STRUCTURE_VERSION, barStructureSchema } from '../schemas/beat-grid.js';
import { barStructureDue } from './bar-structure.js';
import { fitStoredGrid } from './fitted-grid.js';
import { hotMixHeadFor } from './hot-mix-grid.js';
import type { SeamSegment } from './hot-mix-seam.js';
import { hotMixSideOf } from './hot-mix-side.js';
import { writeBarStructure, writePercussionPhase } from './library-db/bar-structure.js';
import { requireDb } from './library-db/handle.js';
import { parseStoredBars, type StructureRun } from './library-db/structure.js';
import { parseStoredPhase } from './percussion-phase-policy.js';
import { cachedWholeBeatGridEvidence } from './whole-beat-grid.js';

export const COPIED_REASON = 'copied from track_structure';
const BATCH = 100;

// analyze_worker.py STRUCTURE_BEATS_PER_BAR, STRUCTURE_TEMPO_BAND.
const BEATS_PER_BAR = 4;
const TEMPO_BAND = 0.04;

/** The runs of whole bars the analyzer counts on a four-beat line. */
export function lineRuns(segments: readonly SeamSegment[], durationMs: number): StructureRun[] {
  const spans = new Map<number, number>();
  for (const s of segments) spans.set(s.periodUs, (spans.get(s.periodUs) ?? 0) + s.beats * s.periodUs);
  const main = [...spans].reduce((a, b) => (b[1] > a[1] ? b : a), [0, -1])[0];
  const found: Array<{ t: number; per: number }> = [];
  for (const s of segments) {
    if (s.downbeatMs == null || Math.abs(s.periodUs - main) > TEMPO_BAND * main) continue;
    const per = s.periodUs / 1e6;
    const bar = per * BEATS_PER_BAR;
    const downbeat = s.downbeatMs / 1000;
    const lo = s.anchorMs / 1000 - per / 2;
    const hi = s.anchorMs / 1000 + (s.beats - 1) * per + per / 2;
    for (let j = Math.ceil((lo - downbeat) / bar - 1e-9); ; j++) {
      const t = downbeat + j * bar;
      if (t > hi) break;
      if (t >= 0 && t + bar <= durationMs / 1000 + 1e-9) found.push({ t, per });
    }
  }
  found.sort((a, b) => a.t - b.t || a.per - b.per);
  const runs: StructureRun[] = [];
  let last: { t: number; per: number } | null = null;
  for (const b of found) {
    if (last && b.t < last.t + last.per * BEATS_PER_BAR - b.per / 2) continue; // inside the bar before it
    last = b;
    const barUs = Math.round(b.per * BEATS_PER_BAR * 1e6);
    const run = runs[runs.length - 1];
    if (run && run[1] === barUs && Math.abs(run[0] / 1000 + (run[2] * barUs) / 1e6 - b.t) < 0.002) run[2]++;
    else runs.push([Math.round(b.t * 1000), barUs, 1]);
  }
  return runs;
}

/** Whether two answers count the same bars (header). */
export function sameBars(a: readonly StructureRun[], b: readonly StructureRun[]): boolean {
  return a.length > 0 && a.length === b.length && a.every((r, i) => {
    const o = b[i];
    return Math.abs(r[0] - o[0]) <= 1 && Math.abs(r[1] - o[1]) <= 1
      && Math.abs(r[2] - o[2]) <= (i === a.length - 1 ? 1 : 0);
  });
}

interface OldRow { id: string; bpm: number | null; bars: string | null; phase: string | null }
type Copy = { trackId: string; revision: string; stamp: string; bars: string; phase: string | null };

// What to write for one track, or why nothing is.
function copyOf(row: OldRow): Copy | string {
  const evidence = cachedWholeBeatGridEvidence(row.id);
  if (!evidence?.revision) return 'no whole-track grid of this recording';
  const side = hotMixSideOf(fitStoredGrid(evidence.grid), hotMixHeadFor(row.id, row.bpm));
  if (!side.ok || !side.bars) return 'bar line not trusted';
  const line = barStructureDue(row.id, evidence.revision, side);
  if (!line) return 'already measured';
  if (line.beatsPerBar !== BEATS_PER_BAR) return 'not four-beat bars';
  const old = parseStoredBars(row.bars);
  if (!old) return 'old structure unreadable';
  if (!sameBars(lineRuns(line.segments, evidence.grid.durationMs), old.runs)) return 'measured on another bar line';
  const bars = barStructureSchema.safeParse({ structure_version: BAR_STRUCTURE_VERSION, ...old });
  if (!bars.success) return 'old structure unreadable';
  return {
    trackId: row.id, revision: evidence.revision, stamp: line.stamp, bars: JSON.stringify(bars.data),
    phase: parseStoredPhase(row.phase) ? row.phase : null,
  };
}

export interface CopyResult { looked: number; copied: number; phases: number; left: Record<string, number> }

export async function copyStructures({ ids, dryRun = false, onProgress }: {
  ids?: readonly string[]; dryRun?: boolean; onProgress?: (r: CopyResult, total: number) => void;
} = {}): Promise<CopyResult> {
  const db = requireDb();
  const wanted = ids && new Set(ids);
  const list = (db.prepare("SELECT track_id FROM track_structure WHERE status = 'ok' ORDER BY track_id").pluck().all() as string[])
    .filter((id) => !wanted || wanted.has(id));
  const read = db.prepare(`SELECT s.track_id AS id, t.bpm, s.bars_json AS bars,
      CASE WHEN s.perc_structure_at = s.measured_at THEN s.perc_json END AS phase
    FROM track_structure s JOIN tracks t ON t.id = s.track_id WHERE s.track_id = ? AND s.status = 'ok'`);
  const result: CopyResult = { looked: 0, copied: 0, phases: 0, left: {} };
  // The fits are outside the write lock, the rows of a batch in one short one.
  const write = db.transaction((batch: readonly Copy[]) => {
    for (const c of batch) {
      if (!writeBarStructure(c.trackId, c.revision, { stamp: c.stamp, status: 'ok', reason: COPIED_REASON, bars: deflateRawSync(c.bars) })) {
        result.left['grid changed meanwhile'] = (result.left['grid changed meanwhile'] ?? 0) + 1;
        continue;
      }
      result.copied++;
      if (c.phase && writePercussionPhase(c.trackId, c.stamp, c.phase)) result.phases++;
    }
  });
  for (let i = 0; i < list.length; i += BATCH) {
    const batch: Copy[] = [];
    for (const id of list.slice(i, i + BATCH)) {
      const row = read.get(id) as OldRow | undefined;
      if (!row) continue;
      result.looked++;
      const c = copyOf(row);
      if (typeof c === 'string') result.left[c] = (result.left[c] ?? 0) + 1;
      else batch.push(c);
    }
    if (dryRun) {
      result.copied += batch.length;
      result.phases += batch.filter((c) => c.phase).length;
    } else if (batch.length) write.immediate(batch);
    onProgress?.(result, list.length);
    await yieldTurn();
  }
  return result;
}

/** Deletes every copied row, so its track is due for a measurement again. */
export function undoCopies(dryRun = false): number {
  const where = "FROM track_bar_structures WHERE status = 'ok' AND reason = ?";
  return dryRun ? requireDb().prepare(`SELECT count(*) ${where}`).pluck().get(COPIED_REASON) as number
    : requireDb().prepare(`DELETE ${where}`).run(COPIED_REASON).changes;
}
