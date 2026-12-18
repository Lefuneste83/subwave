import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { probeListenerCount } from '../broadcast/listeners.js';
import { logEvent } from '../observability/events.js';
import * as settings from '../settings.js';
import { quietAfterMinutes, quietGateDecision, quietOnlyEnabled, type QuietState } from './analyze-quiet-pure.js';
import { isHeld, servedFilter } from './held-rows.js';
import { getDb, getDbNonce } from './library-db.js';
import { CURRENT_GRID_SQL, GRID_LIBRARY_ROWS_SQL, beatGridCounts, requestBeatGridCoverageRefresh } from './beat-grid-coverage.js';
import { onAirBeatGridPreparing, prepareWholeBeatGrid, wholeBeatGridEnabled, wholeBeatGridPrepareEnabled, wholeBeatGridShadow } from './whole-beat-grid.js';
import { config } from '../config.js';
import { refreshCapabilities, sidecarConcurrency } from './analyzer.js';
import { analyzerJobActive } from './analyzer-job-slot.js';
import { backfillLanes, bulkLaneMayStart } from './beat-grid-backfill-policy.js';
import { DAMAGE_HOLDS_SQL } from './beat-grid-damage-policy.js';
import { hasGridDamageTable } from './beat-grid-damage.js';
import { RunLog, type RunLogPage } from '../broadcast/tagger-run-log.js';
import type { TaggerEventKind } from './tagger-progress.js';
import { backfillLine, waitLine, type BackfillLineResult } from './beat-grid-backfill-log.js';

// The run's pacing: how long it sleeps while it waits (paused, not quiet, a
// maintenance run, a busy grid or stems), and the pause after each track that
// gives the now-playing watcher a chance to claim the slot. Tests shorten both.
const WAIT_MS = 1500;
const YIELD_MS = 1600;
let waitMs = WAIT_MS;
let yieldMs = YIELD_MS;

export function _setBackfillPacingForTests(ms: { waitMs: number; yieldMs: number } | null): void {
  waitMs = ms?.waitMs ?? WAIT_MS;
  yieldMs = ms?.yieldMs ?? YIELD_MS;
}

const currentGrid = CURRENT_GRID_SQL;
const libraryRows = GRID_LIBRARY_ROWS_SQL;

type Backfill = {
  status: 'running' | 'cancelling' | 'cancelled' | 'complete' | 'failed';
  total: number;
  ready: number;
  sparse: number;
  skipped: number;
  failed: number;
  waiting: boolean;
  paused: boolean;
  device: 'cpu' | 'gpu' | null;
  fallbackReason: string | null;
  error: string | null;
  // Fork: the run's live log (GET /library/beat-grids/log), shown on the
  // Library page as the scan goes. In memory only, the newest 5000 lines.
  logId: string | null;
};
let job: Backfill | null = null;
let log: RunLog | null = null;

export function beatGridLogSince(after: number, runId?: string | null): RunLogPage | null {
  if (!log) return null;
  return log.since(runId && runId !== log.runId ? 0 : after);
}

function say(kind: TaggerEventKind, text: string): void {
  log?.event({ kind, text, at: new Date().toISOString() }, () => false);
}

// A pure read: the counts are the stored figure (beat-grid-coverage.ts),
// never counted here.
export function beatGridStatus() {
  return {
    enabled: wholeBeatGridEnabled(), shadow: wholeBeatGridShadow(), paused: settings.get().audio.beatGridBackgroundPaused,
    pickTimeDevice: settings.get().audio.beatGridPickTimeDevice,
    counts: beatGridCounts(), job,
  };
}

export function pauseBeatGridBackfill(paused: boolean) {
  if (job?.status !== 'running') return false;
  job.paused = paused;
  return true;
}

export function stopBeatGridBackfill() {
  if (job?.status !== 'running') return false;
  job.status = 'cancelling';
  return true;
}

export function startBeatGridBackfill(limit: number, refresh: boolean, maintenanceRunning: () => boolean) {
  if (job?.status === 'running' || job?.status === 'cancelling' || maintenanceRunning()) return false;
  const db = getDb();
  if (!db) return false;
  const nonce = getDbNonce();
  const eligible = refresh ? 'g.track_id IS NOT NULL' :
    `NOT coalesce((${currentGrid}) AND g.status IN ('ready', 'sparse'), 0)`;
  // Fork (B47): a file the analyzer judged too damaged is left out until it
  // changes (beat-grid-damage-policy.ts); a refresh re-measures stored grids
  // only, which such a file never has.
  const damageHeld = !refresh && hasGridDamageTable(db) ? DAMAGE_HOLDS_SQL : '0';
  const logId = `beat-grids-${Date.now().toString(36)}`;
  const run: Backfill = {
    status: 'running', total: 0, ready: 0, sparse: 0, skipped: 0, failed: 0,
    waiting: false, paused: false, device: null, fallbackReason: null, error: null, logId,
  };
  job = run;
  log?.close();
  log = new RunLog({ runId: logId, holdMs: 0 });
  say('info', refresh ? 'Re-measuring beat grids: finding tracks…' : 'Preparing beat grids: finding eligible tracks…');
  const label = (id: string) => {
    try {
      const row = db.prepare('SELECT artist, title FROM tracks WHERE id = ?').get(id) as { artist: string | null; title: string | null } | undefined;
      return row ? `${row.artist || 'Unknown artist'} – ${row.title || id}` : id;
    } catch {
      return id;
    }
  };
  // Say a wait once when it starts and once when it ends, never per poll.
  let waitSaid: string | null = null;
  const sayWait = (reason: string | null) => {
    if (reason === waitSaid) return;
    if (reason) say('info', waitLine(reason));
    else if (waitSaid) say('info', 'Resumed.');
    waitSaid = reason;
  };
  const report = (id: string, result: BackfillLineResult, elapsedMs: number) => {
    const line = backfillLine(label(id), result, elapsedMs);
    say(line.kind, line.text);
    if (line.fallback) say('warning', line.fallback);
  };
  void (async () => {
    let quiet: QuietState = { quietSince: null };
    try {
      const window = db.prepare(`SELECT t.rowid, t.id, (${eligible}) AS eligible, (${damageHeld}) AS held
        ${libraryRows} WHERE t.rowid > ? ORDER BY t.rowid LIMIT 64`);
      const served = servedFilter();
      const ids: string[] = [];
      let damaged = 0;
      let from = 0;
      while (run.status === 'running' && (limit === 0 || ids.length < limit)) {
        await yieldTurn();
        if (db !== getDb() || nonce !== getDbNonce()) throw new Error('The library changed.');
        const rows = window.all(from) as { rowid: number; id: string; eligible: number | null; held: number | null }[];
        if (!rows.length) break;
        from = rows[rows.length - 1].rowid;
        for (const row of rows) {
          if (!row.eligible || (served && !served(row.id))) continue;
          if (row.held) damaged++;
          else ids.push(row.id);
        }
      }
      if (limit > 0) ids.length = Math.min(ids.length, limit);
      run.total = ids.length;
      // Fork: one lane per configured analyzer worker (beat-grid-backfill-policy.ts).
      await refreshCapabilities().catch(() => {});
      const lanes = backfillLanes(config.analyzer.concurrency, sidecarConcurrency());
      logEvent('beatGrid.backfillStarted', { total: ids.length, lanes, refresh, ...(damaged ? { damagedHeld: damaged } : {}) });
      say('info', `${ids.length.toLocaleString('en')} track${ids.length === 1 ? '' : 's'} to ${refresh ? 're-measure' : 'measure'}, ${lanes} at a time.`);
      if (damaged) {
        say('info', `${damaged.toLocaleString('en')} track${damaged === 1 ? '' : 's'} left out: too damaged to measure, file unchanged since (Damaged files report).`);
      }
      // Gates every lane reads before it starts a track: pause, quiet times,
      // a running maintenance job, and (bulk lanes) on-air analyzer work.
      const gate = async (bulk: boolean): Promise<boolean> => {
        if (db !== getDb() || nonce !== getDbNonce() || !wholeBeatGridPrepareEnabled()) {
          throw new Error('The library or Beat This configuration changed.');
        }
        const audio = settings.get().audio;
        const enabled = quietOnlyEnabled(process.env.ANALYZE_QUIET_ONLY, audio);
        const count = enabled ? await probeListenerCount() : null;
        const decision = quietGateDecision(quiet, { enabled, count, now: Date.now(), quietAfterMs: quietAfterMinutes(audio) * 60_000 });
        quiet = decision.state;
        const onAir = bulk && !bulkLaneMayStart({
          onAirGridPreparing: onAirBeatGridPreparing(), pickTimeStemsRunning: analyzerJobActive('pick-time-stems'),
        });
        const busy = maintenanceRunning();
        run.waiting = run.paused || !decision.proceed || busy || onAir;
        sayWait(run.paused ? 'paused' : !decision.proceed ? 'quiet' : busy ? 'maintenance' : onAir ? 'on-air' : null);
        return !run.waiting;
      };
      // One track: 'again' when it has to wait and retry, 'done' otherwise.
      const measure = async (id: string, bulk: boolean): Promise<'again' | 'done'> => {
        if (isHeld(id)) { run.skipped++; say('info', `Skipped · ${label(id)} · held back by a library walk`); return 'done'; }
        const started = performance.now();
        const result = await prepareWholeBeatGrid(id, 'gpu', refresh, { bulk })
          .catch(() => ({ outcome: 'failed' as const, reason: 'Analysis request failed.' }));
        if (result.outcome === 'conflict' && (result.code === 'grid-busy' || result.code === 'stems-busy')) {
          if (result.code === 'stems-busy') run.waiting = true;
          await delay(waitMs);
          return 'again';
        }
        if (result.outcome === 'unavailable') throw new Error(result.reason);
        if (result.outcome === 'measured') {
          if (result.grid.status === 'ready') run.ready++;
          else run.sparse++;
          run.device = result.device ?? null;
          run.fallbackReason = result.fallbackReason ?? null;
        } else if (result.outcome === 'reused' || result.outcome === 'missing') run.skipped++;
        else run.failed++;
        logEvent('beatGrid.backfillTrack', {
          trackId: id, elapsedMs: Math.round(performance.now() - started), outcome: result.outcome,
          device: 'device' in result ? result.device : null,
          fallbackReason: 'fallbackReason' in result ? result.fallbackReason : null,
          reason: 'reason' in result ? result.reason : null,
          decodeError: 'decodeError' in result ? result.decodeError ?? null : null,
          ...(lanes > 1 ? { lanes } : {}),
        });
        report(id, result, performance.now() - started);
        return 'done';
      };
      if (lanes > 1) {
        let next = 0;
        // The first lane to fail stops them all, and the run fails with its error.
        let failure: unknown = null;
        const going = () => run.status === 'running' && failure === null;
        const lane = async () => {
          try {
            while (going()) {
              if (!(await gate(true))) { await delay(waitMs); continue; }
              if (!going() || next >= ids.length) return;
              const id = ids[next++];
              while (going() && (await measure(id, true)) === 'again') {
                while (going() && !(await gate(true))) await delay(waitMs);
              }
            }
          } catch (error) {
            failure ??= error;
          }
        };
        await Promise.all(Array.from({ length: lanes }, lane));
        if (failure !== null) throw failure;
      } else {
        for (const id of ids) {
          while (run.status === 'running') {
            if (db !== getDb() || nonce !== getDbNonce() || !wholeBeatGridPrepareEnabled()) {
              throw new Error('The library or Beat This configuration changed.');
            }
            const audio = settings.get().audio;
            const enabled = quietOnlyEnabled(process.env.ANALYZE_QUIET_ONLY, audio);
            const count = enabled ? await probeListenerCount() : null;
            const decision = quietGateDecision(quiet, { enabled, count, now: Date.now(), quietAfterMs: quietAfterMinutes(audio) * 60_000 });
            quiet = decision.state;
            const busy = maintenanceRunning();
            run.waiting = run.paused || !decision.proceed || busy;
            sayWait(run.paused ? 'paused' : !decision.proceed ? 'quiet' : busy ? 'maintenance' : null);
            if (run.waiting) { await delay(waitMs); continue; }
            if (run.status !== 'running') break;
            if (isHeld(id)) { run.skipped++; say('info', `Skipped · ${label(id)} · held back by a library walk`); break; }
            const started = performance.now();
            const result = await prepareWholeBeatGrid(id, 'gpu', refresh).catch(() => ({ outcome: 'failed' as const, reason: 'Analysis request failed.' }));
            if (result.outcome === 'conflict' && result.code === 'grid-busy') {
              await delay(waitMs);
              continue;
            }
            if (result.outcome === 'conflict' && result.code === 'stems-busy') {
              run.waiting = true;
              await delay(waitMs);
              continue;
            }
            if (result.outcome === 'unavailable') throw new Error(result.reason);
            if (result.outcome === 'measured') {
              if (result.grid.status === 'ready') run.ready++;
              else run.sparse++;
              run.device = result.device ?? null;
              run.fallbackReason = result.fallbackReason ?? null;
            } else if (result.outcome === 'reused' || result.outcome === 'missing') run.skipped++;
            else run.failed++;
            logEvent('beatGrid.backfillTrack', {
              trackId: id, elapsedMs: Math.round(performance.now() - started), outcome: result.outcome,
              device: 'device' in result ? result.device : null,
              fallbackReason: 'fallbackReason' in result ? result.fallbackReason : null,
              reason: 'reason' in result ? result.reason : null,
              decodeError: 'decodeError' in result ? result.decodeError ?? null : null,
            });
            report(id, result, performance.now() - started);
            // Give the now-playing watcher a chance to claim the slot.
            if (run.status === 'running') await delay(yieldMs);
            break;
          }
          if (run.status !== 'running') break;
        }
      }
      const cancelled = run.status === 'cancelling';
      run.status = cancelled ? 'cancelled' : 'complete';
      say(cancelled ? 'warning' : 'success', `${cancelled ? 'Cancelled' : 'Done'}: ${run.ready} ready, ${run.sparse} no usable grid, ${run.skipped} skipped, ${run.failed} failed.`);
    } catch (error) {
      run.status = 'failed';
      run.error = error instanceof Error ? error.message : 'Beat grid backfill failed.';
      say('error', `Stopped: ${run.error}`);
    } finally {
      log?.close();
      run.waiting = false;
      requestBeatGridCoverageRefresh({ now: true });
    }
  })();
  return true;
}
