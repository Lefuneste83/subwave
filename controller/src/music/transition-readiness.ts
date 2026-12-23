// Settings → Beat grids → Hot Mix transitions: the count behind the card. One
// pass over every track (its tempo, its whole-track grid and the bar structure
// measured on it), each classified by music/transition-readiness-policy.ts with
// the rules of the planner on air (hot-mix-side.ts, bar-structure.ts,
// phrase-mix-policy.ts), tallied overall and per Hot Mix show.
//
// Cost and caching (the counts-line rule: a library-wide count never runs on
// the read path). The route hands back the last snapshot at once (null before
// the first) and asks for a refresh in the background when it may be stale.
// The refresh starts after the request's turn, reads the library in keyset
// chunks of CHUNK rows (never a held iterator: the connection must stay free
// for the mixer's reads between chunks), and yields by elapsed time
// (util/slice-yielder.ts), since a first count fits every grid (a few ms each).
// Each track's verdict is remembered on everything it depends on (the stored
// grid's bytes and sizes, the head tempo, the structure's stamp and state), so
// a recount fits and parses only what changed.
//
// When it recounts: the snapshot is looked at again on a poll once the
// library committed anything and MIN_RECOUNT_MS passed (every play commits),
// or after SLOW_TTL_MS, or at once when the Hot Mix shows changed. A look
// first reads the inputs' key (every grid's and structure's stamp, stems,
// the stored tempos, the shows, the grid switches), in pages, and recounts only
// when it moved.

import { createHash } from 'node:crypto';
import * as db from './library-db.js';
import * as settings from '../settings.js';
import { hotMixOf } from './hot-mix-policy.js';
import { GRID_HEAD_SQL } from './library-db/grid.js';
import { barStructuresReady } from './library-db/bar-structure.js';
import { readBarStructure, trustedBarLine } from './bar-structure.js';
import { CURRENT_GRID_SQL } from './beat-grid-coverage.js';
import { fitStoredGrid, storedBytes } from './fitted-grid.js';
import { gridEvidenceOf, hotMixGridsEnabled, type GridEvidenceRow } from './whole-beat-grid.js';
import { hotMixHeadBpm } from './hot-mix-grid.js';
import { hotMixSideOf } from './hot-mix-side.js';
import { backgroundYielder } from '../util/slice-yielder.js';
import { ReadinessTally, emptyShowTiers, readinessOf, type Readiness, type ReadinessStructure, type ShowTally } from './transition-readiness-policy.js';
import type { TransitionReadiness } from '../schemas/transition-readiness.js';

const CHUNK = 50;
const MIN_RECOUNT_MS = 60_000;
const SLOW_TTL_MS = 30 * 60_000;

interface Row extends GridEvidenceRow {
  id: string;
  bpm: number | null;
  head: number | null;
  stems: number;
  current: number | null;
  status: string | null;
  s_stamp: string | null;
  s_status: string | null;
  s_reason: string | null;
}

// One chunk of the pass, after `id`: the structure's bars are read later, and
// only for a track whose verdict needs them.
const rowsSql = (structures: boolean) => `SELECT t.id AS id, t.bpm AS bpm, ${GRID_HEAD_SQL} AS head, (t.stems_at IS NOT NULL) AS stems, t.file_size AS bytes,
    (${CURRENT_GRID_SQL}) AS current, g.status AS status, g.revision, g.grid_json AS gridJson, g.grid_blob AS gridBlob,
    g.encoding_version AS encodingVersion, g.source_bytes AS sourceBytes,
    ${structures ? 's.stamp AS s_stamp, s.status AS s_status, s.reason AS s_reason' : 'NULL AS s_stamp, NULL AS s_status, NULL AS s_reason'}
  FROM tracks t
  LEFT JOIN whole_track_beat_grids g ON g.track_id = t.id
  LEFT JOIN track_grid h ON h.track_id = t.id
  ${structures ? 'LEFT JOIN track_bar_structures s ON s.track_id = t.id' : ''}
  WHERE t.id > ? ORDER BY t.id LIMIT ?`;

// Track id -> the key its verdict was reached on. Replaced whole by each pass,
// so a removed track leaves with it.
let verdicts = new Map<string, { key: string; value: Readiness }>();

function judge(r: Row): Readiness {
  const head = hotMixHeadBpm(r.head);
  const evidence = hotMixGridsEnabled() && r.revision ? gridEvidenceOf(r.id, r) : null;
  if (!evidence) {
    const grid = hotMixGridsEnabled() && r.current && r.status === 'sparse' ? 'sparse' : 'none';
    return readinessOf({ headBpm: head, grid, fit: null, structure: () => ({ state: 'none' }) });
  }
  const fit = fitStoredGrid(evidence.grid);
  const revision = r.revision!;
  return readinessOf({
    headBpm: head, grid: 'ready', fit,
    structure: (): ReadinessStructure => {
      if (r.s_stamp == null) return { state: 'none' };
      const side = hotMixSideOf(fit, head);
      if (trustedBarLine(revision, side)?.stamp !== r.s_stamp) return { state: 'other-line' };
      if (r.s_status === 'unmeasurable') return { state: 'unmeasurable', reason: r.s_reason };
      const read = r.s_status === 'ok' ? readBarStructure(r.id, revision, side) : null;
      return read?.ok ? { state: 'ok', bars: read.bars } : { state: 'failed' };
    },
  });
}

function verdictOf(r: Row, next: typeof verdicts): Readiness {
  const key = createHash('sha256').update(JSON.stringify([
    hotMixGridsEnabled(), r.revision, r.current, r.status, r.bytes, r.sourceBytes, r.head, r.s_stamp, r.s_status, r.s_reason, storedBytes(r),
  ])).digest('base64');
  const known = verdicts.get(r.id);
  const value = known?.key === key ? known.value : judge(r);
  next.set(r.id, { key, value });
  return value;
}

interface HotMixShowRef { id: string; name: string; hm: NonNullable<ReturnType<typeof hotMixOf>> }

function hotMixShows(): HotMixShowRef[] {
  const out: HotMixShowRef[] = [];
  for (const show of (settings.get().shows ?? []) as Array<{ id?: unknown; name?: unknown; hotMix?: unknown }>) {
    const hm = hotMixOf(show);
    if (!hm) continue;
    const id = typeof show.id === 'string' && show.id ? show.id : String(show.name ?? '');
    out.push({ id, name: typeof show.name === 'string' && show.name ? show.name : id, hm });
  }
  return out;
}

const showsKeyOf = (shows: HotMixShowRef[]) => JSON.stringify(shows.map((s) => [s.id, s.name, s.hm]));

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

let passes = 0;

/** The whole count, yielding between chunks. */
export async function countTransitionReadiness(now = Date.now()): Promise<TransitionReadiness> {
  passes++;
  const started = performance.now();
  const shows = hotMixShows();
  const showTallies: ShowTally[] = shows.map((s) => ({ ...s, tiers: emptyShowTiers(), outByStoredTempo: 0 }));
  const tally = new ReadinessTally(showTallies);
  const stmt = db.requireDb().prepare(rowsSql(barStructuresReady()));
  const next: typeof verdicts = new Map();
  const pause = backgroundYielder();
  let after = '';
  for (;;) {
    const rows = stmt.all(after, CHUNK) as Row[];
    for (const r of rows) {
      tally.add(verdictOf(r, next), { stems: r.stems === 1, storedBpm: r.bpm });
      if (pause.due()) await pause.now();
    }
    if (rows.length < CHUNK) break;
    after = rows[rows.length - 1].id;
    if (pause.due()) await pause.now();
  }
  verdicts = next;
  const durationMs = Math.round(performance.now() - started);
  return {
    library: tally.library,
    tiers: tally.result(),
    shows: showTallies.map((s) => ({
      id: s.id,
      name: s.name,
      maxStepPct: s.hm.maxStepPct,
      curve: s.hm.curve.length
        ? { lo: Math.min(...s.hm.curve.map((p) => p.bpm)), hi: Math.max(...s.hm.curve.map((p) => p.bpm)) }
        : null,
      phraseMix: s.hm.phraseMix,
      tiers: s.tiers,
      outByStoredTempo: s.outByStoredTempo,
    })),
    computedAt: new Date(now).toISOString(),
    durationMs,
  };
}

// One value for a table's rows, read a page at a time: no covering index names
// what moves in a stored grid (a drop or kicks keep its revision), and one
// aggregate over rows of 5 KB would hold the event loop for the whole table.
const KEY_PAGE = 500;
async function rowsKey(table: string, columns: string): Promise<string> {
  const stmt = db.requireDb().prepare(`SELECT rowid AS pos, ${columns} AS v FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${KEY_PAGE}`);
  const hash = createHash('sha256');
  const pause = backgroundYielder();
  for (let after = 0; ;) {
    const rows = stmt.all(after) as Array<{ pos: number; v: string }>;
    for (const r of rows) hash.update(`${r.pos} ${r.v}\n`);
    if (rows.length < KEY_PAGE) return hash.digest('base64');
    after = rows[rows.length - 1].pos;
    if (pause.due()) await pause.now();
  }
}

// What the count reads, cheaply: a recount runs only when this moved.
async function inputsKey(showsKey: string): Promise<string> {
  const one = (sql: string) => JSON.stringify(Object.values(db.requireDb().prepare(sql).get() as object));
  return [
    one('SELECT COUNT(*), MAX(rowid), TOTAL(bpm), SUM(stems_at IS NOT NULL) FROM tracks'),
    await rowsKey('whole_track_beat_grids', "revision || ' ' || COALESCE(length(grid_blob), length(grid_json)) || ' ' || COALESCE(status, '')"),
    barStructuresReady() ? await rowsKey('track_bar_structures', "stamp || ' ' || status") : 'no structures',
    showsKey,
    String(hotMixGridsEnabled()),
  ].join('|');
}

interface Snapshot { value: TransitionReadiness; key: string; showsKey: string; token: string; at: number }
let snap: Snapshot | null = null;
let inflight: Promise<void> | null = null;

async function refresh(): Promise<void> {
  // Never in the asking request's turn.
  await yieldTurn();
  const now = Date.now();
  const token = db.changeToken();
  const showsKey = showsKeyOf(hotMixShows());
  const key = await inputsKey(showsKey);
  if (snap && snap.key === key && now - Date.parse(snap.value.computedAt) < SLOW_TTL_MS) {
    snap = { ...snap, token, at: now };
    return;
  }
  const value = await countTransitionReadiness(now);
  console.log(`[transition-readiness] counted ${value.library} tracks in ${value.durationMs} ms`);
  snap = { value, key, showsKey, token, at: now };
}

/** Start (or join) a background refresh. */
export function refreshTransitionReadiness(): Promise<void> {
  if (!db.getDb()) return Promise.resolve();
  if (!inflight) {
    inflight = refresh()
      .catch((err) => { console.warn(`[transition-readiness] refresh failed: ${(err as Error)?.message || err}`); })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/**
 * The last snapshot, at once; null before the first lands. Asks for a
 * background refresh when it may be stale (header); never counts here.
 */
export function getTransitionReadiness(now = Date.now()): TransitionReadiness | null {
  if (!db.getDb()) return snap?.value ?? null;
  try {
    const stale = !snap
      || (snap.token !== db.changeToken() && now - snap.at >= MIN_RECOUNT_MS)
      || now - snap.at >= SLOW_TTL_MS
      || snap.showsKey !== showsKeyOf(hotMixShows());
    if (stale) void refreshTransitionReadiness();
  } catch (err) {
    console.warn(`[transition-readiness] ${(err as Error)?.message || err}`);
  }
  return snap?.value ?? null;
}

/** Test hooks. */
export function _settled(): Promise<void> {
  return inflight ?? Promise.resolve();
}
export function _passes(): number {
  return passes;
}
export function _reset(): void {
  snap = null;
  passes = 0;
  verdicts = new Map();
}
