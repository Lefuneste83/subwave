// Acoustic-analysis pass — fills bpm / musical_key / intro_ms for tracks that
// lack them, resumably. Shared by the `npm run tag` phase and `npm run analyze`.
// The DSP lives in music/analyzer.ts; with no backend this is a clean no-op.

import { randomUUID } from 'node:crypto';
import { claimStemCacheGate } from './stem-cache-gate.js';
import { readFile, rm } from 'node:fs/promises';
import * as db from './library-db.js';
import * as analyzer from './analyzer.js';
import * as subsonic from './subsonic.js';
import * as settings from '../settings.js';
import { config } from '../config.js';
import { wholeFileWanted } from './whole-file-switch.js';
import { deriveVocalFromLyrics, clipRangesToTail, type LyricVocalResult } from './lyric-vocal.js';
import { runAudioMoodPass } from './audio-moods.js';
import { runAudioDescriptorPass } from './audio-descriptor-pass.js';
import { audioEnergyOptions, runAudioEnergyPass } from './propagated-energy.js';
import { reportProgress } from './tagger-progress.js';
import * as runlog from './run-log.js';
import * as F from './run-log-format.js';
import { LOCAL_WHERE, analysisBackendWhere, analyzerWhere } from './run-log-where.js';
import { quietAfterMinutes, quietGateDecision, quietOnlyEnabled, type QuietState } from './analyze-quiet-pure.js';
import { dispatchAnalysis, type DispatchOutcome } from './analyze-dispatch.js';
import {
  analysisModeForTrack,
  backfillDecision,
  failureCountsAgainstTrack,
  SYSTEMIC_FAILURE_RUN,
  tailVocalBackfillAvailable,
} from './analyze-capability.js';
import { probeListenerCount } from '../broadcast/listeners.js';
import {
  planAcoustics, planStateFacets, placeableTailIds, TAIL_RETAKE_FACETS, type AcousticsPlan, type PlanInput, type WorkRequest,
} from './acoustics-plan.js';
import { hotMixStretchWanted } from './hot-mix-policy.js';
import { beatGridRunDecision, newTracksFirst } from './track-grid-run-policy.js';
import { stageKeep, stageKey, type StageStep } from './stage-policy.js';
import { asLibraryRun } from './analyzer-bulk.js';
import { decodeWholeBeatGrid } from './beat-grid-codec.js';
import { servedFilter } from './held-rows.js';

// An opt-in facet (the beat grid, the structure) failed and nothing else was
// asked of the track: a failure for the pass's systemic guard like any other,
// stamped on that facet's own row alone (each carries its reason, and the
// structure the grid it was asked on).
type OptInFailures = { grid?: string; structure?: { reason: string; gridAt: string } };
class OptInFailure extends Error {
  constructor(readonly failed: OptInFailures) {
    super([
      ...(failed.grid != null ? [failed.grid] : []),
      ...(failed.structure ? [failed.structure.reason] : []),
    ].join('; '));
  }
}
import { leadIds, planRegularRun, regularRunFacets, type RegularRunWants } from './regular-run-plan.js';

// The run log's analysis steps (run-log.ts). A tag run and a CLI analyze run
// plan them in their banners (analysisStepDefs); each pass below opens its
// own step, and a step a pass never reaches is listed as skipped.
export const ANALYSIS_STEP = {
  lead: 'analysis.lead',
  models: 'analysis.models',
  score: 'analysis.score',
  grid: 'analysis.grid',
  structure: 'analysis.structure',
  backlog: 'analysis.backlog',
} as const;
type AnalysisStepId = typeof ANALYSIS_STEP[keyof typeof ANALYSIS_STEP];

// What a regular run will ask for, by the operator's switches (no probe): the
// model lane's products name its step.
function laneWants(opts: { audioBackfill?: boolean; vocalBackfill?: boolean }): { clap: boolean; vocal: boolean } {
  return { clap: opts.audioBackfill ?? audioBackfillDefault(), vocal: opts.vocalBackfill ?? vocalBackfillDefault() };
}

// The analysis steps a regular run plans, in the order it runs them.
export function analysisStepDefs(opts: { audioBackfill?: boolean; vocalBackfill?: boolean; wholeFileBackfill?: boolean } = {}): runlog.StepDef[] {
  const wants = laneWants(opts);
  const wholeFile = opts.wholeFileBackfill ?? wholeFileWanted();
  return [
    ...(wholeFile ? [{ id: ANALYSIS_STEP.lead, title: F.STEP_TITLE.lead }] : []),
    { id: ANALYSIS_STEP.models, title: F.modelLaneTitle(wants) },
    ...(wants.clap ? [{ id: ANALYSIS_STEP.score, title: F.STEP_TITLE.score }] : []),
    ...(beatGridWanted()
      ? [{ id: ANALYSIS_STEP.grid, title: F.STEP_TITLE.grid }, { id: ANALYSIS_STEP.structure, title: F.STEP_TITLE.structure }]
      : []),
    ...(wholeFile ? [{ id: ANALYSIS_STEP.backlog, title: F.STEP_TITLE.backlog }] : []),
  ];
}

const STEP_DEFAULT_TITLE: Record<AnalysisStepId, string> = {
  [ANALYSIS_STEP.lead]: F.STEP_TITLE.lead,
  [ANALYSIS_STEP.models]: 'Analyse the audio',
  [ANALYSIS_STEP.score]: F.STEP_TITLE.score,
  [ANALYSIS_STEP.grid]: F.STEP_TITLE.grid,
  [ANALYSIS_STEP.structure]: F.STEP_TITLE.structure,
  [ANALYSIS_STEP.backlog]: F.STEP_TITLE.backlog,
};

function analysisStep(id: AnalysisStepId): runlog.Step {
  return runlog.step(id, STEP_DEFAULT_TITLE[id]);
}

// Said once per process: the analyzer did not answer.
let unreachableSaid = false;
function skipUnreachable(step: runlog.Step): void {
  if (!unreachableSaid) {
    unreachableSaid = true;
    runlog.problem('warning', F.analyzerUnreachableProblem(F.hostOf(analyzer.answeringBase() || config.analyzer.urls[0])));
  }
  step.skip('the analyzer did not answer');
}

// Said once per process: tracks left out after repeated failures.
let excludedSaid = false;

export interface AnalyzeOptions {
  limit?: number;        // cap tracks this run (default: all that need it)
  reAnalyze?: boolean;   // drop existing analysis first, redo everything
  // Re-scan: --re-analyze redoes ONLY the already-analysed population (captured
  // before the clear), never the remainder. Off for the standalone entry point.
  rescan?: boolean;
  // Widen to tracks with bpm/key but no CLAP vector; defaults from
  // ANALYZE_AUDIO_EMBEDDING.
  audioBackfill?: boolean;
  // Widen to tracks with vocal_ranges_json NULL. Demucs is expensive and opt-in;
  // defaults from ANALYZE_VOCAL_ACTIVITY / settings.audio.vocalActivity.
  vocalBackfill?: boolean;
  // Widen with the whole-file facets (loudness v2 + edges) over every track
  // that needs them; defaults from music/whole-file-switch.ts (the env when set,
  // else the Library toggle, on by default). The
  // first analysis after setup asks for it even when the env turns it off
  // (setup/first-analysis.ts).
  wholeFileBackfill?: boolean;
  // A facet plan (music/acoustics-plan.ts) REPLACES the scope: exactly its
  // tracks, each with its own worker flags. reAnalyze and the four widenings
  // are ignored. Absent = today's pass, unchanged.
  plan?: AcousticsPlan;
  // False: skip the closing zero-shot scoring (audio moods, descriptors, the
  // library-wide audio-energy check). For a step that writes no CLAP vector
  // (the beat grid, the structure), where it would only repeat the model
  // lane's own pass over the same vectors.
  scoreAudio?: boolean;
  // A planned regular run's whole-file steps: the run's copy of each track on
  // the sidecar (stage-policy.ts), so a track is streamed once per run. Set
  // by runPlannedRegularPass only.
  stage?: StageRun;
  // The run-log step this pass reports as (run-log.ts); default the model lane.
  step?: AnalysisStepId;
  // Problems found before the pass (a model that failed to load), said
  // under its step's header.
  notices?: Array<[F.ProblemKind, string]>;
}

interface StageRun {
  token: string;
  step: StageStep;
  // The lead tracks whose grid this run will measure.
  gridDue: ReadonlySet<string>;
  structureCapable: boolean;
}

// Env wins ON, never off; else the admin toggle (settings.audio.embeddings).
// A scope query, less the rows the music source does not serve now: held by a
// walk, or not yet carried across a pending switch (held-rows.ts). Analysing
// one is a guaranteed 404, and a run of them trips the pass's "backend
// unreachable" guard. The cap applies after the filter, so those rows never
// use up a limited pass.
function servedScope(cap: number | undefined, query: (cap: number | undefined) => string[]): string[] {
  const isServed = servedFilter();
  if (!isServed) return query(cap);
  const served = query(undefined).filter(isServed);
  return cap ? served.slice(0, cap) : served;
}

function audioBackfillDefault(): boolean {
  const v = (process.env.ANALYZE_AUDIO_EMBEDDING || '').toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes') return true;
  try {
    return settings.get()?.audio?.embeddings === true;
  } catch {
    return false;
  }
}

// Same precedence as audio: env wins on, else settings.audio.vocalActivity.
function vocalBackfillDefault(): boolean {
  const v = (process.env.ANALYZE_VOCAL_ACTIVITY || '').toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes') return true;
  try {
    return settings.get()?.audio?.vocalActivity === true;
  } catch {
    return false;
  }
}

// Read by /library/coverage to decide whether to show the vocal row (#646).
export function vocalActivityWanted(): boolean {
  return vocalBackfillDefault();
}

// The audio twin of vocalActivityWanted(), so the panel doesn't re-derive it.
export function audioEmbeddingWanted(): boolean {
  return audioBackfillDefault();
}

// A show has Hot Mix on, so a regular run measures the beat grid and the
// structure (track-grid-run-policy.ts). Read by /library/coverage too, so the
// panel shows those rows on the same rule. Unreadable settings read as off.
export function beatGridWanted(): boolean {
  try {
    return hotMixStretchWanted(settings.get());
  } catch {
    return false;
  }
}

// Quiet-times gate (#1099) — same env-wins-on precedence as the toggles above,
// but re-read from DISK on every check so a mid-scan flip takes effect in both
// directions (#1102). Any parse failure falls back to the cached settings.
interface QuietConfig {
  enabled: boolean;
  minutes: number;
}

// The settings as saved now, for a run in its own process. The shows live in
// schedule.json and win over any left in settings.json, as settings.load() reads
// them; settings.json alone never says that a show has Hot Mix on.
export async function savedSettings(): Promise<any> {
  const read = async (name: string) => JSON.parse(await readFile(`${config.stateDir}/${name}`, 'utf8'));
  try {
    const saved = await read('settings.json');
    const schedule = await read('schedule.json').catch(() => null);
    return schedule && typeof schedule === 'object' ? { ...saved, shows: schedule.shows } : saved;
  } catch {
    try {
      return settings.get();
    } catch {
      return null;
    }
  }
}

async function readQuietConfig(): Promise<QuietConfig> {
  const audio = (await savedSettings())?.audio ?? null;
  const enabled = quietOnlyEnabled(process.env.ANALYZE_QUIET_ONLY, audio);
  return { enabled, minutes: quietAfterMinutes(audio) };
}

// How often the paused pass re-checks Icecast (one status fetch, no history).
const QUIET_POLL_MS = 30_000;

interface QuietGate {
  state: QuietState;
  paused: boolean; // for one-per-transition logging, not decision logic
}

// Block until the gate allows the next track. Sits BETWEEN tracks, so only the
// next compute waits. Unbounded by design (Stop button / admin toggle).
async function waitForQuiet(gate: QuietGate, progress: { done: number; total: number }, label = 'Analysing audio'): Promise<void> {
  for (;;) {
    const quiet = await readQuietConfig();
    // Skip the probe while off; the pure helper still resets the quiet clock.
    const count = quiet.enabled ? await probeListenerCount() : null;
    const d = quietGateDecision(gate.state, {
      enabled: quiet.enabled,
      count,
      now: Date.now(),
      quietAfterMs: quiet.minutes * 60_000,
    });
    gate.state = d.state;
    if (d.proceed) {
      if (gate.paused) {
        gate.paused = false;
        runlog.note('The stream is quiet again: analysis resumes.');
        // The per-track reporter only fires every 25 tracks, so restore now.
        reportProgress({ phase: 'analyze', label, done: progress.done, total: progress.total });
      }
      return;
    }
    // An unknown count never reaches here: the gate fails open.
    const why = count && count > 0 ? `${count} listening` : 'waiting out the quiet window';
    if (!gate.paused) {
      gate.paused = true;
      runlog.note(`Analysis paused (${why}): it resumes after ${quiet.minutes} min with no listeners.`);
    }
    reportProgress({
      phase: 'analyze',
      label: `Waiting for quiet (${why})`,
      done: progress.done,
      total: progress.total,
    });
    await new Promise((r) => setTimeout(r, QUIET_POLL_MS));
  }
}

// The same gate for another per-track step of a run (beat-grid-run.ts).
export function createQuietWait(label: string): (progress: { done: number; total: number }) => Promise<void> {
  const gate: QuietGate = { state: { quietSince: null }, paused: false };
  return (progress) => waitForQuiet(gate, progress, label);
}

export interface AnalyzeStats {
  available: boolean;
  backend: string;
  analyzed: number;
  failed: number;
  scope: number;
  // 0 when the backend has no CLAP model loaded.
  audioEmbedded: number;
  // Includes instrumentals (stored as []). 0 when off or demucs is absent.
  vocalAnalyzed: number;
  // The whole-file backfill that followed the pass (absent when it
  // did not run).
  wholeFile?: { analyzed: number; failed: number; scope: number };
  // The beat grid and structure steps of a planned regular run while a show
  // has Hot Mix on, both steps summed (absent when neither measured a track).
  beatGrid?: { analyzed: number; failed: number; scope: number };
  // The automatic tail retake that followed (absent when it planned nothing).
  tailRetake?: { analyzed: number; failed: number; scope: number };
}

// Provenance label stamped into audio_embedding_meta; the worker owns the model.
const AUDIO_MODEL_LABEL = process.env.CLAP_MODEL || 'laion-clap';

// The scoring step: zero-shot audio moods and sound descriptors over the
// stored sounds-like vectors, then the library-wide energy check over the
// cosines. Best-effort: a mood or descriptor failure must never fail the pass;
// the next one retries.
async function scoreAudioMoods(): Promise<void> {
  const vectors = db.audioVectorCount();
  // A run that did not plan the step (sounds-like off) and has no vectors says
  // nothing, unless the energy check below finds work.
  const planned = runlog.runLog.planned(ANALYSIS_STEP.score);
  let st: runlog.Step | null = planned || vectors > 0 ? analysisStep(ANALYSIS_STEP.score) : null;
  const step = (): runlog.Step => (st ??= analysisStep(ANALYSIS_STEP.score));
  if (st && vectors > 0) {
    st.start({
      runsOn: `${analyzerWhere(analyzer.answeringBase())} (CLAP text model) · energies on this controller`,
      scope: F.scoreScope({ vectors, moods: db.idsNeedingAudioMoods().length, descriptors: db.idsNeedingAudioDescriptors().length }),
    });
  }
  const failed = (what: string, err: any): F.ScoreStats => {
    step().start();
    runlog.problem('warning', `${what} failed (the next run retries): ${F.shortenAnalyzerMessage(String(err?.message || err))}`);
    return { scored: 0, skipped: 'failed' };
  };
  let moods: F.ScoreStats;
  let descriptors: F.ScoreStats;
  try {
    moods = await runAudioMoodPass();
  } catch (err: any) {
    moods = failed('Scoring audio moods', err);
  }
  try {
    descriptors = await runAudioDescriptorPass();
  } catch (err: any) {
    descriptors = failed('Scoring sound descriptors', err);
  }
  // Must run AFTER the mood pass, which writes the cosines it calibrates
  // against. Separately wrapped so a failure here doesn't cost the mood labels.
  // The result says how many energies changed; the figures follow on their
  // own line under it.
  let energy: string | null = null;
  let energyDetail: string | null = null;
  try {
    const stats = runAudioEnergyPass(audioEnergyOptions(settings.get()));
    energyDetail = F.energyDetail(stats);
    energy = energyDetail ? F.energyChanged(stats) : null;
  } catch (err: any) {
    failed('The energy check', err);
  }
  if (!st?.started && energy == null) {
    st?.skip('no sounds-like fingerprints to score yet');
    return;
  }
  for (const [what, s] of [['mood', moods], ['descriptor', descriptors]] as const) {
    if (s.relabelled) runlog.debug(`${what} labels re-derived from stored scores: ${s.relabelled}`);
  }
  // No fingerprint to score: the step is the energy check alone.
  if (!step().started) step().start({ runsOn: `${LOCAL_WHERE} (energies only: no sounds-like fingerprints to score)` });
  step().done({ summary: F.scoreSummary({ moods, descriptors, energy }) });
  if (energyDetail) step().note(energyDetail);
}

async function lyricVocalFor(id: string, wanted: boolean): Promise<LyricVocalResult | null> {
  if (!wanted) return null;
  try {
    return deriveVocalFromLyrics(await subsonic.getStructuredLyrics(id));
  } catch {
    return null;
  }
}

function lyricTailRanges(id: string, outro: Pick<analyzer.OutroInfo, 'startMs'>, lyricVocal: LyricVocalResult) {
  const durMs = (Number(db.getTrack(id)?.durationSec) || 0) * 1000;
  const windowStartMs = durMs > 0 ? Math.min(outro.startMs, durMs - 20_000) : outro.startMs;
  return clipRangesToTail(lyricVocal.vocalRanges, windowStartMs, durMs > 0 ? durMs : null);
}

// A facet plan a regular run makes by itself (the whole-file slices, the tail
// retake): 'needs' over the rows the music source serves now. A row held by a
// walk or not yet carried across a pending switch is left out, as from every
// other automatic scope (servedScope): each would be a guaranteed 404, and a
// run of them trips the pass's "backend unreachable" guard. An explicit
// `--facets` run plans what it is told.
function automaticPlan(input: Omit<PlanInput, 'where'>): AcousticsPlan {
  const isServed = servedFilter();
  return planAcoustics({ ...input, ids: isServed ? input.ids.filter(isServed) : input.ids, where: { kind: 'needs' } });
}

// The whole-file backfill (whole-file-switch.ts, on by default, or `on` for one run): a
// facet plan for loudness v2 + edges over every track that needs either (or
// over `ids`), exactly what `--facets loudness,edges` would plan. null when the
// switch is off; an analyzer known to lack the facets gets nothing planned
// (skipped, counted).
export async function wholeFileBackfillPlan(
  limit?: number,
  ids?: readonly string[],
  on: boolean = wholeFileWanted(),
): Promise<AcousticsPlan | null> {
  if (!on) return null;
  const facets = [...db.WHOLE_FILE_FACETS];
  const available = await analyzer.isAvailable().catch(() => false);
  // An unknown answer can be a probe that reached the sidecar while its pool
  // was still starting (remembered until restart): ask once more first.
  if (available && analyzer.wholeFileAvailable() == null) await analyzer.refreshCapabilities().catch(() => {});
  // An automatic widening needs POSITIVE support, like the tail-vocal one: an
  // analyzer that predates the facets never says so, and sending them anyway
  // fails every request. An explicit `--facets` run still plans on unknown.
  const capable = available && analyzer.wholeFileAvailable() === true;
  return automaticPlan({
    ids: ids ? [...ids] : db.allTrackIdsOrdered(),
    facets,
    state: db.loadFacetState(facets),
    capabilities: { clap: null, demucs: null, tailVocal: null, wholeFile: capable, loudnessCurve: analyzer.loudnessCurveAvailable(), fineLevels: analyzer.fineLevelsAvailable() },
    limit,
  });
}

// A tail measurement is stored (outro or trailing silence), whichever window
// it came from.
function hasMeasuredTail(t: { outro?: unknown; tailSilenceMs?: number | null } | null): boolean {
  return !!t && (t.outro != null || t.tailSilenceMs != null);
}

// Why the backfill planned nothing for tracks that need it. Only an
// analyzer that SAYS it cannot run the facets is known to lack them; one that
// has not said is either an image that predates them or one whose workers had
// not started when it was asked, and is asked again next run. The lane is on by
// default (#2585), so an operator who never chose it is told how to turn it off.
export function wholeFileSkipNotice(capability: boolean | null): string {
  return capability === false
    ? 'the analyzer reports it cannot measure it (no ffmpeg in its image); rebuild the analyzer, ' +
      'or turn it off (the Library page’s tagging panel, or ANALYZE_WHOLE_FILE=0)'
    : 'the analyzer has not said whether it can measure it: an image that predates it ' +
      '(rebuild the analyzer, or turn it off: the Library page’s tagging panel, or ANALYZE_WHOLE_FILE=0), ' +
      'or one whose workers were still starting; asked again next run';
}

interface StoredGridRow { grid_json: string; grid_blob: Buffer | null; encoding_version: number }

// The recording a stored whole-track grid was measured from.
function storedGridSource(row: StoredGridRow): { sha256: string; bytes: number } | null {
  try {
    const grid = decodeWholeBeatGrid(row.grid_json, row.grid_blob, row.encoding_version) as {
      source?: { sha256: string; bytes: number };
    } | null;
    return grid?.source ?? null;
  } catch { return null; }
}

// The automatic tail retake (#2482): `tail` ('needs') over every stored tail
// whose edges can place the window (acoustics-plan placeableTailIds), the same
// planning `--facets tail` does, over the rows the source serves now. A tail
// read before its edges existed, or from a capped download, is stored one
// version below and was left for the command line; the Library promised the
// next run would take it. At most `ANALYZE_TAIL_RETAKE_PER_RUN` a run (or the
// run's own limit, when lower), so the backlog an upgrade finds is spread over
// runs. null when there is nothing to take or no analyzer that can
// (analyzer.tailRetakeSupport). A placed tail held only for its curve is
// planned on a positive curve answer alone (`no-curve`), as on the command
// line.
export async function tailRetakePlan(limit?: number): Promise<AcousticsPlan | null> {
  const state = db.loadFacetState(TAIL_RETAKE_FACETS);
  const ids = placeableTailIds(db.allTrackIdsOrdered(), state);
  const cap = Math.min(limit && limit > 0 ? limit : Infinity, config.analyzer.tailRetakePerRun);
  if (!ids.length) return null;
  // A placed tail can be current by version and still refer to an older file.
  // A grid the library already knows is of an older file proves nothing, so
  // that row is left to grid maintenance.
  const mismatches = new Set<string>();
  const rows = db.requireDb().prepare(`SELECT t.id, t.outro_json, g.grid_json, g.grid_blob, g.encoding_version
    FROM whole_track_beat_grids g JOIN tracks t ON t.id=g.track_id
    WHERE g.status='ready' AND (t.file_size IS NULL OR g.source_bytes IS NULL OR t.file_size = g.source_bytes)
      AND CASE WHEN json_valid(t.outro_json) THEN json_extract(t.outro_json, '$.gridProvenance.source.complete') END = 1`)
    .iterate() as Iterable<{ id: string; outro_json: string } & StoredGridRow>;
  const placeable = new Set(ids);
  const served = servedFilter();
  for (const row of rows) {
    if (!placeable.has(row.id)) continue;
    const cell = state.get(row.id)?.get('tail');
    if (!cell || cell.attempts >= db.FACET_MAX_ATTEMPTS) continue;
    const grid = storedGridSource(row);
    if (!grid) continue; // Unreadable evidence is left to normal grid maintenance.
    const outro = JSON.parse(row.outro_json);
    // Asked already against this grid, and the answer was another recording:
    // asking again would only hold a place under the cap.
    if (outro.retakeTriedFor === grid.sha256) continue;
    const old = outro.gridProvenance.source;
    if (old.sha256 !== grid.sha256 || old.bytes !== grid.bytes) mismatches.add(row.id);
  }
  const plan = (tailLoudnessCurve: boolean | null) => {
    const capabilities = { clap: null, demucs: null, tailVocal: null, tailLoudnessCurve };
    const result = automaticPlan({ ids, facets: ['tail'], state, capabilities, limit: cap });
    const extra = planAcoustics({
      ids: ids.filter(id => mismatches.has(id) && !result.items.some(item => item.id === id)
        && (!served || served(id))),
      facets: ['tail'], state, capabilities, where: { kind: 'all' },
    });
    const room = Math.max(0, cap - result.items.length);
    result.items.push(...extra.items.slice(0, room));
    result.preserveTailTempoIds = new Set(result.items.filter(item => mismatches.has(item.id)).map(item => item.id));
    return result;
  };
  // Asked first with the curve answer already known, else as if the analyzer
  // could add it, so a library with nothing due never wakes the local worker
  // to find out.
  if (plan(analyzer.tailLoudnessCurveAvailable() ?? true).items.length === 0) return null;
  if (!(await analyzer.isAvailable().catch(() => false))) return null;
  await analyzer.facetsAvailable().catch(() => null);
  if (analyzer.tailRetakeSupport() !== true) return null;
  const real = plan(analyzer.tailLoudnessCurveAvailable());
  return real.items.length ? real : null;
}

async function runTailRetake(limit: number | undefined): Promise<AnalyzeStats['tailRetake'] | null> {
  try {
    const plan = await tailRetakePlan(limit);
    if (!plan) return null;
    const later = plan.byFacet.reduce((n, c) => n + (c.skipped.limit ?? 0), 0);
    // Fork: said through the run log (run-log.ts), which replaced the event logger here.
    runlog.note(`Tail re-measure now the edges can place it: ${plan.items.length.toLocaleString('en-GB')} tracks` +
      (later ? ` (${later.toLocaleString('en-GB')} more on later runs)` : ''));
    const res = await runAnalysisPassOnce({ plan });
    return { analyzed: res.analyzed, failed: res.failed, scope: res.scope };
  } catch (err) {
    runlog.problem('warning', `Tail re-measure failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export async function runAnalysisPass(opts: AnalyzeOptions = {}): Promise<AnalyzeStats> {
  const release = claimStemCacheGate();
  if (!release) throw new Error('Stem cache cleanup is running. Retry analysis after it finishes.');
  try {
    return await asLibraryRun(() => runAnalysisPassWithGate(opts));
  } finally {
    release();
  }
}

async function runAnalysisPassWithGate(opts: AnalyzeOptions): Promise<AnalyzeStats> {
  if (opts.plan) return runAnalysisPassOnce(opts);
  // One scope engine (B24): where the whole-file lane is on and the analyzer
  // speaks the facet protocol, a regular run plans from the facet table like
  // the CLI (regular-run-plan.ts), so a GUI run converges to the same state;
  // while a show has Hot Mix on it also measures the beat grid and the
  // structure (runBeatGridSteps). A forced redo (--re-analyze) and every other
  // station keep the legacy pass, which never measures those two.
  // The lane's switch (whole-file-switch.ts), or the caller's one-run answer
  // (the first analysis after setup).
  const wholeFile = opts.wholeFileBackfill ?? wholeFileWanted();
  if (!opts.reAnalyze && (await plannedRegularRunAvailable(wholeFile))) return runPlannedRegularPass(opts);
  // The whole-file facets ride a regular run only when the operator is on (the default),
  // as facet plans (same quiet gate, same failure rules). The regular pass
  // places each track's tail window from its stored edges
  // (analyzer.tailWindowFor), so the tracks it is about to analyse get theirs
  // FIRST: measured after it, a new track's edges arrive too late, its tail is
  // read off the end of the file and stored one version below, for the tail
  // retake at the end of the run to read a second time. Only those tracks go
  // first: the rest of the backfill (library-wide when the lane is first
  // switched on, or after a loudness version bump) still runs after the
  // regular pass, so it never holds a new track's bpm/key back for hours. A failing slice costs its own figures,
  // never the regular pass.
  const lead = await runWholeFileBackfill({
    on: wholeFile, limit: opts.limit, ids: servedScope(opts.limit, (n) => db.needsAnalysisIds(n)), step: ANALYSIS_STEP.lead, noticeSkip: false,
  });
  const stats = await runAnalysisPassOnce(opts);
  // The rest of the library (ids: every track that needs the facets); the one
  // slice that says when the analyzer cannot measure them.
  const rest = stats.available
    ? await runWholeFileBackfill({ on: wholeFile, limit: opts.limit, ids: undefined, step: ANALYSIS_STEP.backlog, noticeSkip: true })
    : null;
  runlog.runLog.skipOpen([ANALYSIS_STEP.grid, ANALYSIS_STEP.structure],
    stats.available ? 'needs whole-file analysis on and an analyzer that measures each product on request' : 'the analyzer did not answer');
  if (!stats.available) runlog.runLog.skipOpen([ANALYSIS_STEP.backlog, ANALYSIS_STEP.score], 'the analyzer did not answer');
  // Last, so it sees the edges both slices just measured. Not gated on the
  // whole-file switch: it reads only edges already stored, whichever run
  // measured them (#2482).
  const tailRetake = stats.available ? await runTailRetake(opts.limit) : null;
  const out: AnalyzeStats = { ...stats };
  if (lead || rest) {
    out.wholeFile = {
      analyzed: (lead?.analyzed ?? 0) + (rest?.analyzed ?? 0),
      failed: (lead?.failed ?? 0) + (rest?.failed ?? 0),
      scope: (lead?.scope ?? 0) + (rest?.scope ?? 0),
    };
  }
  if (tailRetake) out.tailRetake = tailRetake;
  return out;
}

async function plannedRegularRunAvailable(wholeFile: boolean): Promise<boolean> {
  if (!wholeFile) return false;
  if (!(await analyzer.isAvailable().catch(() => false))) return false;
  return (await analyzer.facetsAvailable().catch(() => null)) === true && analyzer.wholeFileAvailable() === true;
}

// The regular run as a facet plan (regular-run-plan.ts has the order and why):
// the whole-file lane first for the tracks about to be read with head or tail
// due, then the model lane's plan, then (while a show has Hot Mix on) the beat
// grid and the structure measured on it, then the rest of the whole-file lane.
// The widening decisions are the legacy pass's own; their problems (a model
// that failed to load, a lean image) are said under the model lane's header.
async function runPlannedRegularPass(opts: AnalyzeOptions): Promise<AnalyzeStats> {
  const backend = analyzer.backendLabel();
  const audio = backfillDecision({
    dimension: 'audio', wanted: opts.audioBackfill ?? audioBackfillDefault(),
    capable: analyzer.audioEmbeddingAvailable(), error: analyzer.audioEmbeddingError(), backend,
  });
  const vocal = backfillDecision({
    dimension: 'vocal', wanted: opts.vocalBackfill ?? vocalBackfillDefault(),
    capable: analyzer.vocalActivityAvailable(), error: analyzer.vocalActivityError(), backend,
  });
  const notices: Array<[F.ProblemKind, string]> = [];
  if (!audio.widen && audio.notice) notices.push([analyzer.audioEmbeddingError() ? 'error' : 'warning', audio.notice]);
  if (!vocal.widen && vocal.notice) notices.push([analyzer.vocalActivityError() ? 'error' : 'warning', vocal.notice]);
  const wants = { clap: audio.widen, vocal: vocal.widen };

  const ids = db.allTrackIdsOrdered();
  const leading = leadIds(ids, db.loadFacetState(['head', 'tail']));
  // The run's copies on the sidecar (stage-policy.ts): a lead track whose
  // grid is due keeps its loudness + edges read for the grid and structure
  // after the model lane. Released after the structure step, and again here
  // whatever happens (a release is idempotent).
  const stage = stageRunFor(leading);
  try {
    return await plannedRegularSteps(opts, ids, leading, stage, wants, notices);
  } finally {
    if (stage) await analyzer.releaseStage(stage.token);
  }
}

// The run's copies, when there is a later whole-file read to serve: the
// analyzer keeps copies and the run measures grids (Hot Mix on, analyzer
// able). `gridDue` is the lead tracks' grid plan, read before the lead slice,
// so the loudness + edges read of a track whose grid is due keeps its copy.
// null otherwise: every whole-file read streams, as before.
function stageRunFor(leading: readonly string[]): StageRun | null {
  if (analyzer.stageAvailable() !== true || !beatGridWanted() || analyzer.gridAvailable() !== true) return null;
  const due = leading.length === 0 ? [] : planAcoustics({
    ids: leading,
    facets: ['grid'],
    where: { kind: 'needs' },
    state: db.loadFacetState(planStateFacets(['grid'])),
    capabilities: { clap: null, demucs: null, tailVocal: null, grid: true },
  }).items.map(i => i.id);
  return { token: randomUUID(), step: 'lead', gridDue: new Set(due), structureCapable: analyzer.structureAvailable() === true };
}

async function plannedRegularSteps(
  opts: AnalyzeOptions,
  ids: readonly string[],
  leading: readonly string[],
  stage: StageRun | null,
  wants: RegularRunWants,
  notices: Array<[F.ProblemKind, string]>,
): Promise<AnalyzeStats> {
  // Entered only while the lane is on (plannedRegularRunAvailable).
  const lead = await runWholeFileBackfill({
    on: true, limit: opts.limit, ids: leading, step: ANALYSIS_STEP.lead, noticeSkip: false,
    stage: stage ?? undefined,
  });

  // Read after lane 1: the tails it just made placeable are planned now.
  const state = db.loadFacetState([...regularRunFacets(wants), 'edges']);
  const capabilities = {
    clap: analyzer.audioEmbeddingAvailable(),
    demucs: analyzer.vocalActivityAvailable(),
    tailVocal: analyzer.tailVocalAvailable(),
    wholeFile: true,
  };
  const plan = planRegularRun({ ids, state, wants, capabilities, limit: opts.limit });
  logRegularPlan(plan);
  analysisStep(ANALYSIS_STEP.models).retitle(F.modelLaneTitle(wants));
  const stats = await runAnalysisPassOnce({ ...opts, plan, step: ANALYSIS_STEP.models, notices });
  // Before the rest of lane 1: the tracks just analysed already have their
  // whole-file figures (the lead slice), and what is left there is the
  // library's backlog (hours when the lane is first switched on), which must
  // not hold back the grid a Hot Mix show plays new tracks on.
  const beatGrid = stats.available ? await runBeatGridSteps(opts.limit, ids, plan.items.map(i => i.id), stage) : null;
  // The grid and structure were the copies' last readers: free them before
  // the backlog, which only streams.
  if (stage) await analyzer.releaseStage(stage.token);
  const rest = stats.available
    ? await runWholeFileBackfill({ on: true, limit: opts.limit, ids: undefined, step: ANALYSIS_STEP.backlog, noticeSkip: true })
    : null;
  if (!stats.available) {
    runlog.runLog.skipOpen([ANALYSIS_STEP.score, ANALYSIS_STEP.grid, ANALYSIS_STEP.structure, ANALYSIS_STEP.backlog], 'the analyzer did not answer');
  }
  const wholeFile = lead || rest
    ? {
        analyzed: (lead?.analyzed ?? 0) + (rest?.analyzed ?? 0),
        failed: (lead?.failed ?? 0) + (rest?.failed ?? 0),
        scope: (lead?.scope ?? 0) + (rest?.scope ?? 0),
      }
    : null;
  return { ...stats, ...(wholeFile ? { wholeFile } : {}), ...(beatGrid ? { beatGrid } : {}) };
}

// The plan's per-product counts, for --verbose (the step's scope line says
// what the operator needs).
function logRegularPlan(plan: AcousticsPlan): void {
  for (const c of plan.byFacet) {
    if (c.matched === 0) continue;
    const skipped = Object.entries(c.skipped).map(([k, v]) => `${k} ${v}`).join(', ');
    runlog.debug(`plan: ${c.facet} ${c.planned} planned of ${c.matched} due${skipped ? ` (skipped: ${skipped})` : ''}`);
  }
}

// The opt-in beat grid, then the structure, for every track that needs them
// (`--where needs`, the tracks this run just analysed first), while a show
// has Hot Mix on (track-grid-run-policy.ts decides, and gives each skipped
// step its reason). The structure is measured on the grid stored when it is
// planned, so its plan is made only once the grid step has written: planned
// together, a new track has no grid yet (`no-grid`) and would wait a whole run
// for its structure. Each step is non-fatal, like a whole-file slice. null
// when neither measured a track, so a run without Hot Mix returns the stats
// it always did.
async function runBeatGridSteps(
  limit: number | undefined,
  ids: readonly string[],
  analysed: readonly string[],
  stage: StageRun | null = null,
): Promise<AnalyzeStats['beatGrid'] | null> {
  if (!beatGridWanted()) return null;
  // An unknown answer can be a probe that reached the sidecar while its pool
  // was still starting: ask once more first, as the whole-file lane does.
  if (analyzer.gridAvailable() == null || analyzer.structureAvailable() == null) {
    await analyzer.refreshCapabilities().catch(() => {});
  }
  const decision = beatGridRunDecision({
    hotMix: true, gridCapable: analyzer.gridAvailable(), structureCapable: analyzer.structureAvailable(),
  });
  const order = newTracksFirst(ids, analysed);
  const total = { analyzed: 0, failed: 0, scope: 0 };
  let ran = false;
  for (const facet of ['grid', 'structure'] as const) {
    const id = facet === 'grid' ? ANALYSIS_STEP.grid : ANALYSIS_STEP.structure;
    const st = analysisStep(id);
    if (!decision[facet]) {
      const loadError = facet === 'grid' ? analyzer.gridError() : null;
      if (loadError) {
        st.skip('Beat This failed to load on the analyzer');
        runlog.problem('error', F.modelProblem({ product: 'Beat grid', model: 'Beat This', error: loadError, backend: analyzer.backendLabel() }));
      } else {
        st.skip(decision.reasons[facet] ?? 'not measured this run');
      }
      continue;
    }
    try {
      const plan = planAcoustics({
        ids: order,
        facets: [facet],
        where: { kind: 'needs' },
        // Read now: the structure step sees the grids the grid step just wrote.
        state: db.loadFacetState(planStateFacets([facet])),
        capabilities: { clap: null, demucs: null, tailVocal: null, grid: facet === 'grid', structure: facet === 'structure' },
        limit,
      });
      logRegularPlan(plan);
      if (plan.items.length === 0) {
        st.skip('nothing missing');
        continue;
      }
      // No vector written: the model lane already scored this run's. The
      // grid may keep the run's copy for the structure; the structure reuses.
      const s = await runAnalysisPassOnce({ plan, scoreAudio: false, step: id, ...(stage ? { stage: { ...stage, step: facet } } : {}) });
      total.analyzed += s.analyzed;
      total.failed += s.failed;
      total.scope += s.scope;
      ran = true;
    } catch (err) {
      runlog.problem('warning', `${st.title} stopped (the next run retries): ${F.failureReason(err instanceof Error ? err.message : String(err))}`);
      st.skip('stopped by an error');
    }
  }
  return ran ? total : null;
}

// One slice of the whole-file backfill. `ids` limits it to those tracks
// (undefined: every track that needs the facets); `on` is the lane's switch
// for this run; `step` is the run-log step
// it reports as; `noticeSkip` says the analyzer-cannot-measure reason (the
// slice after the regular pass; the lead slice just skips).
async function runWholeFileBackfill({ on, limit, ids, step, noticeSkip, stage }: {
  on: boolean;
  limit: number | undefined;
  ids: readonly string[] | undefined;
  step: AnalysisStepId;
  noticeSkip: boolean;
  stage?: StageRun;
}): Promise<AnalyzeStats['wholeFile'] | null> {
  if (!on) return null;
  const st = analysisStep(step);
  if (ids && ids.length === 0) {
    st.skip('no new tracks to analyse');
    return null;
  }
  try {
    if (!(await analyzer.isAvailable().catch(() => false))) {
      skipUnreachable(st);
      return null;
    }
    const plan = await wholeFileBackfillPlan(limit, ids, on);
    if (!plan) return null;
    const skipped = plan.byFacet.reduce((n, c) => n + (c.skipped['no-whole-file'] ?? 0), 0);
    if (skipped > 0 && plan.items.length === 0) {
      st.skip(noticeSkip ? wholeFileSkipNotice(analyzer.wholeFileAvailable()) : 'the analyzer has not confirmed it can measure it');
      return null;
    }
    if (plan.items.length === 0) {
      st.skip('nothing missing');
      return null;
    }
    // No closing scoring: a whole-file slice writes no CLAP vector and no
    // mood score, so the zero-shot passes and the library-wide energy check
    // would rerun over inputs it left exactly as they were. They run once,
    // after the model lane (the step that writes vectors), as before; the
    // energy check, idempotent over unchanged inputs, ran here before the
    // model lane and again after the rest of the library for nothing.
    const whole = await runAnalysisPassOnce({ plan, scoreAudio: false, step, ...(stage ? { stage } : {}) });
    return { analyzed: whole.analyzed, failed: whole.failed, scope: whole.scope };
  } catch (err) {
    runlog.problem('warning', `${st.title} stopped (the next run retries): ${F.failureReason(err instanceof Error ? err.message : String(err))}`);
    st.skip('stopped by an error');
    return null;
  }
}

async function runAnalysisPassOnce(opts: AnalyzeOptions = {}): Promise<AnalyzeStats> {
  const st = analysisStep(opts.step ?? ANALYSIS_STEP.models);
  if (!(await analyzer.isAvailable())) {
    // Neither an ANALYZE_URL sidecar nor an ANALYZE_PYTHON venv answered.
    skipUnreachable(st);
    return { available: false, backend: 'none', analyzed: 0, failed: 0, scope: 0, audioEmbedded: 0, vocalAnalyzed: 0 };
  }
  const backend = analyzer.backendLabel();
  // Said under the step's header once it is printed (its scope and lane are
  // settled below): problems, then plain notes.
  const pending: Array<[F.ProblemKind, string]> = [...(opts.notices ?? [])];
  const pendingNotes: string[] = [];

  // Resolved up front so a --re-analyze not redoing vocal preserves existing
  // vocal_ranges rather than wiping what it won't rebuild.
  const vocalWanted = opts.vocalBackfill ?? vocalBackfillDefault();
  const vocalDecision = backfillDecision({
    dimension: 'vocal',
    wanted: vocalWanted,
    capable: analyzer.vocalActivityAvailable(),
    error: analyzer.vocalActivityError(),
    backend,
  });
  const vocalBackfill = vocalDecision.widen;

  // Snapshot the already-analysed ids BEFORE the clear wipes the bpm marker.
  // A raw --re-analyze leaves the scope null and redoes the whole library.
  let reAnalyzeScope: string[] | null = null;
  const plan = opts.plan;
  if (plan && opts.reAnalyze) runlog.debug('facet plan given: --re-analyze ignored');
  if (opts.reAnalyze && !plan) {
    if (opts.rescan) reAnalyzeScope = db.analysedIds();
    db.clearAnalysis({ keepVocal: !vocalBackfill, preserveBpm: opts.rescan === true });
    pendingNotes.push(
      `Redo requested: the stored analysis was cleared${vocalBackfill ? '' : ' (vocal ranges kept)'}` +
        (reAnalyzeScope ? `, and only the ${F.fmtCount(reAnalyzeScope.length)} tracks analysed before are redone` : ''),
    );
  }

  const cap = opts.limit && opts.limit > 0 ? opts.limit : undefined;
  // A facet plan brings its own scope: skip the legacy scope queries entirely.
  const bpmIds = plan
    ? []
    : reAnalyzeScope
      ? (cap ? reAnalyzeScope.slice(0, cap) : reAnalyzeScope)
      : servedScope(cap, (n) => db.needsAnalysisIds(n));
  let ids = bpmIds;

  // Audio backfill: also target analysed tracks lacking a CLAP vector, so
  // embeddings fill in without a full --re-analyze. Two gates: never under a
  // fixed re-scan scope, and only when the backend can emit CLAP vectors
  // (`null`, meaning unknown, still widens).
  const audioWanted = opts.audioBackfill ?? audioBackfillDefault();
  const audioDecision = backfillDecision({
    dimension: 'audio',
    wanted: audioWanted,
    capable: analyzer.audioEmbeddingAvailable(),
    error: analyzer.audioEmbeddingError(),
    backend,
  });
  const audioBackfill = audioDecision.widen;
  if (audioBackfill && !reAnalyzeScope && !plan) {
    const seen = new Set(bpmIds);
    const audioIds = servedScope(cap, (n) => db.unanalysedAudioIds(n)).filter(id => !seen.has(id));
    ids = cap ? [...bpmIds, ...audioIds].slice(0, cap) : [...bpmIds, ...audioIds];
  } else if (audioDecision.notice && !reAnalyzeScope && !plan) {
    // An error for a broken model (operator-clearable), a warning when it was never built.
    pending.push([analyzer.audioEmbeddingError() ? 'error' : 'warning', audioDecision.notice]);
  }
  const audioAdded = ids.length - bpmIds.length;

  // Vocal backfill: same idea, same two gates, for tracks missing vocal-activity
  // ranges. Tail widening also re-targets tracks whose outro predates tail vocal
  // detection, only on an explicit `=== true` — old sidecars never report the
  // flag and a stale image must keep the head-only scope.
  const includeTailMissing = tailVocalBackfillAvailable(analyzer.tailVocalAvailable());
  let vocalAdded = 0;
  if (vocalBackfill && !reAnalyzeScope && !plan) {
    const seen = new Set(ids);
    const vocalIds = servedScope(cap, (n) => db.needsVocalIds(n, includeTailMissing)).filter(id => !seen.has(id));
    const before = ids.length;
    ids = cap ? [...ids, ...vocalIds].slice(0, cap) : [...ids, ...vocalIds];
    vocalAdded = ids.length - before;
  } else if (vocalDecision.notice && !reAnalyzeScope && !plan) {
    // Only when widening was actually attempted.
    pending.push([analyzer.vocalActivityError() ? 'error' : 'warning', vocalDecision.notice]);
  }

  // Only ids pulled in solely by the CLAP widening may take the fast path;
  // vocal work applies to every id, so those runs stay full.
  const headIds = new Set(bpmIds);
  const fullAnalysisIds = new Set(headIds);
  if (vocalBackfill) {
    for (const id of ids) fullAnalysisIds.add(id);
  }

  // A facet plan replaces everything the widenings above decided: the plan's
  // tracks, in the plan's order, each with its own request flags.
  const planned = new Map<string, WorkRequest>();
  const plannedFacets = new Map<string, db.AnalysisFacet[]>();
  if (plan) {
    for (const item of plan.items) {
      planned.set(item.id, item.request);
      // The year facet is not the analyzer's (analyze-library runs it apart).
      plannedFacets.set(item.id, item.facets.filter(db.isAnalysisFacet));
    }
    ids = plan.items.map(i => i.id);
    runlog.debug(`facet plan: ${plan.facets.join(', ')} where ${plan.where.kind}${plan.where.reason ? ':' + plan.where.reason : ''}, ${ids.length} tracks`);
  }
  // A facet plan on a backend that speaks the facet protocol asks for exactly
  // the planned facets; an older backend gets the flat request (flags above).
  const useFacets = !!plan && (await analyzer.facetsAvailable()) === true;
  if (plan && !useFacets) pendingNotes.push('This analyzer predates per-product requests: each planned track gets a full analysis');
  if (plan && useFacets) runlog.debug('facet protocol');

  // What the end of the pass reports on (the Demucs warning).
  const passVocal = plan ? plan.items.some(i => i.request.vocal) : vocalBackfill;

  // Say what the scope leaves out: "all tracks current" is also true of a
  // library whose files can never be analysed.
  // Said once a run: the tracks left out of every scope after repeated failures.
  const excludedFailures = db.analysisFailedCount();
  if (excludedFailures > 0 && !excludedSaid) {
    excludedSaid = true;
    pending.push([
      'warning',
      `${F.fmtCount(excludedFailures)} track${excludedFailures === 1 ? ' is' : 's are'} left out after ` +
        `${db.MAX_ANALYSIS_FAILURES} failed attempts each; Library → analysis failures lists the reasons`,
    ]);
  }
  const sayPending = (notes = true) => {
    for (const [kind, text] of pending) runlog.problem(kind, text);
    if (notes) for (const text of pendingNotes) st.note(text);
  };

  if (ids.length === 0) {
    st.skip('nothing missing');
    sayPending(false);
    // Zero-shot scoring can still have work (older vectors, changed vocabulary).
    if (opts.scoreAudio !== false) await scoreAudioMoods();
    return { available: true, backend, analyzed: 0, failed: 0, scope: 0, audioEmbedded: 0, vocalAnalyzed: 0 };
  }
  reportProgress({ phase: 'analyze', label: 'Analysing audio', done: 0, total: ids.length });

  let analyzed = 0;
  let failed = 0;
  let orderedDone = 0;
  let lastProgressAt = 0;
  // Failures since the last success in THIS pass: bad file vs bad pass.
  let consecutiveFailures = 0;
  // Failure stamps held back until the pass proves it may hand them out: a
  // success flushes the buffer, the systemic guard tripping discards it.
  let pendingFailureStamps: Array<{ id: string; reason: string; optIn?: OptInFailures }> = [];
  const flushFailureStamps = () => {
    for (const f of pendingFailureStamps) {
      try {
        if (f.optIn) {
          if (f.optIn.grid != null) db.writeGridResult(f.id, { failed: f.optIn.grid });
          if (f.optIn.structure) db.writeStructureResult(f.id, { failed: f.optIn.structure.reason }, f.optIn.structure.gridAt);
        } else db.recordAnalysisFailure(f.id, f.reason);
      } catch (stampErr: any) {
        // Never let bookkeeping end the pass.
        runlog.debug(`${f.id}: failure stamp failed: ${stampErr?.message || stampErr}`);
      }
    }
    pendingFailureStamps = [];
  };
  // Failures by their plain reason, and tracks nothing could be asked of, for
  // the step's result.
  const failureReasons = new Map<string, number>();
  let skippedTracks = 0;
  let audioEmbedded = 0;
  let vocalAnalyzed = 0;
  // Only the quiet-clock state lives here, so it carries across tracks.
  const quietGate: QuietGate = { state: { quietSince: null }, paused: false };
  {
    const quiet = await readQuietConfig();
    if (quiet.enabled) {
      pendingNotes.push(`Quiet times on: analysis runs only once the stream has had no listeners for ${quiet.minutes} min`);
    }
  }
  // Stamp the provenance row once, on the first vector written this run.
  let audioMetaStamped = false;
  const audioModelLabel = AUDIO_MODEL_LABEL;

  // Concurrent sidecar jobs stage only AFTER admission, so a quiet-time pause
  // never keeps downloading work that has not started.
  type Prefetch = Promise<{ path: string; complete: boolean } | { err: any } | { unstaged: true }>;
  // A track planned for the whole-file facets alone is never staged: the
  // analyzer streams the whole file itself, and the capped copy (up to
  // ANALYZE_MAX_BYTES) would be read for nothing.
  // The structure decodes the whole file in the same lane (no model).
  const wholeFileOnly = (songId: string) => {
    const f = useFacets ? plannedFacets.get(songId) : undefined;
    return !!f && f.length > 0 && f.every((x) => db.WHOLE_FILE_LANE_FACETS.includes(x));
  };
  // The beat grid streams the whole file too, but holds a model: never the
  // whole-file lane, and never a staged copy either.
  const streamsWholeOnly = (songId: string) => {
    const f = useFacets ? plannedFacets.get(songId) : undefined;
    return !!f && f.length > 0 && f.every((x) => db.WHOLE_FILE_LANE_FACETS.includes(x) || x === 'grid');
  };
  const prefetch = (songId: string): Prefetch =>
    streamsWholeOnly(songId)
      ? Promise.resolve({ unstaged: true as const })
      : analyzer.downloadCapped(songId).then((r) => r, (err) => ({ err }));

  type TrackWorkResult = { kind: 'skipped' } | {
    kind: 'analyzed';
    audioEmbedded: boolean;
    vocalAnalyzed: boolean;
  };

  // One planned track over the facet protocol: ask for exactly its facets,
  // write each answer to its own columns + facet row (writeFacetResults).
  // Only refresh BPM when measuring Head, never on an embedding,
  // loudness, vocal or Tail-only maintenance pass.
  let bpmPass: Promise<ReturnType<typeof import('./bpm-review.js').libraryBpmPass>> | undefined;
  const writeWithTempo = async (id: string, write: () => void, path?: string, window?: analyzer.TailWindow | null) => {
    bpmPass ??= import('./bpm-review.js').then(m => m.libraryBpmPass());
    await (await bpmPass)(id, write, path, window);
  };

  const runFacetTrack = async (
    id: string,
    localPath: string | null,
    localComplete: boolean | undefined,
  ): Promise<TrackWorkResult> => {
    const facets = plannedFacets.get(id)!;
    // A tail measured on its own also brings the outro's vocal ranges when the
    // station uses vocal activity — otherwise the vocal facet turns head-only
    // and the regular vocal backfill would chase these tracks forever.
    const wantsVocal = facets.includes('vocal');
    const preserveTailTempo = !!plan?.preserveTailTempoIds?.has(id);
    const tailVocals = facets.includes('tail') && !wantsVocal && vocalBackfill && !preserveTailTempo;
    const lyricVocal = await lyricVocalFor(id, wantsVocal || tailVocals);
    // The tail window ends where the music stops, when the edges are known
    // (also for the Demucs tail pass behind vocal: TAIL_WINDOW_FACETS).
    const tailWindow = analyzer.usesTailWindow(facets) ? analyzer.tailWindowFor(db.getTrack(id)) : null;
    // The structure is measured on the track's trusted-bars grid, read now and
    // sent with the request; a grid that lost its bars since the plan was made
    // is not asked about (its row reads no-bars already).
    const structureGrid = facets.includes('structure') ? db.structureGridOf(db.getGrid(id), db.gridHeadTempo(id)) : null;
    const requestedFacets = facets.filter(f =>
      !(f === 'vocal' && lyricVocal) && !(f === 'structure' && !structureGrid));
    // The run's copy of a track read whole (stage-policy.ts): only a request
    // that streams the whole file and nothing else names one.
    const stage = opts.stage && streamsWholeOnly(id)
      ? {
          key: stageKey(opts.stage.token, id),
          keep: stageKeep(opts.stage.step, { gridDue: opts.stage.gridDue.has(id), structureCapable: opts.stage.structureCapable }),
        }
      : null;
    const res = requestedFacets.length ? await analyzer.analyzeFacets(
      id,
      {
        facets: requestedFacets, skipTrackBpm: requestedFacets.includes('head'), tailVocals: tailVocals && !lyricVocal, complete: localComplete,
        tailWindow, structureGrid, stage,
      },
      localPath ?? undefined,
    ) : null;
    const source: db.FacetSource =
      res?.source.kind === 'capped-download' ? (res.source.complete === false ? 'capped' : 'url')
        // Whole-file facets alone: the analyzer streamed the URL itself.
        : res?.source.kind === 'whole-file' ? 'url'
        : localComplete === true ? 'full' : localComplete === false ? 'capped' : 'unknown';

    const w: db.FacetWrite = { source, preserveTailTempo, tailUnplaced: facets.includes('tail') && !tailWindow };
    const failures: string[] = [];
    // Facets whose answer counts as a failure although the backend said
    // 'unmeasurable' (see below): not "answered".
    const missed = new Set<db.Facet>();
    let wroteClap = false;
    // The grid's answer is written on its own (writeGridResult): its failure
    // is never the track's analysis failure (library-db/grid.ts).
    let gridResult: db.GridResult | null = null;
    // The structure's the same way (writeStructureResult).
    let structureResult: db.StructureResult | null = null;
    for (const f of requestedFacets) {
      const a = res?.facets[f];
      if (!a) continue;
      if (f === 'structure') {
        if (a.status === 'unavailable') continue;
        if (a.status === 'failed') structureResult = { failed: a.reason ?? 'failed' };
        else if (a.status === 'unmeasurable') structureResult = { unmeasurable: a.reason ?? 'not-measured', version: db.STRUCTURE_FACET_VERSION };
        else structureResult = a.structure ? { structure: a.structure } : { failed: 'malformed structure answer' };
        continue;
      }
      if (f === 'grid') {
        if (a.status === 'unavailable') continue;
        if (a.status === 'failed') gridResult = { failed: a.reason ?? 'failed' };
        else if (a.status === 'unmeasurable') gridResult = { unmeasurable: a.reason ?? 'not-measured', version: db.GRID_FACET_VERSION };
        else gridResult = a.grid ? { grid: a.grid } : { failed: 'malformed grid answer' };
        continue;
      }
      if (a.status === 'failed') { failures.push(db.facetFailure(f, a.reason)); continue; }
      if (a.status === 'unavailable') continue;
      // A placed window the backend could not read, over a tail already
      // measured: the stored tail outranks 'unmeasurable', so recording it
      // would change nothing and the track would stay due, counted ok, on
      // every pass. It is a failure of this track instead: named in
      // analyze_error, and bounded by MAX_ANALYSIS_FAILURES.
      if (a.status === 'unmeasurable' && f === 'tail' && tailWindow && hasMeasuredTail(db.getTrack(id))) {
        failures.push(db.facetFailure(f, `placed window ${a.reason ?? 'not measured'}`));
        missed.add(f);
        continue;
      }
      if (a.status === 'unmeasurable') {
        (w.unmeasurable ??= {})[f] = a.reason ?? 'not-measured';
        continue;
      }
      const r = a.result;
      if (f === 'head') {
        w.head = {
          bpm: r.bpm, trackBpm: r.trackBpm, musicalKey: r.musicalKey, introMs: r.introMs, confidence: r.confidence,
          sections: r.sections, pace: r.paceCurve, beats: r.beats, bars: r.bars, gridProvenance: r.gridProvenance, keyRanges: r.keyRanges,
          leadSilenceMs: r.leadSilenceMs,
        };
      } else if (f === 'loudness') {
        // A whole-file answer is one measurement: integrated loudness, true
        // peak, sample peak and LRA are stored together or not at all.
        if (db.isWholeFileLoudnessVersion(r.loudnessVersion) &&
          [r.loudnessLufs, r.peakDb, r.samplePeakDb, r.loudnessRangeLu].some((v) => v == null)) {
          failures.push(db.facetFailure(f, 'incomplete whole-file loudness answer'));
          continue;
        }
        w.loudness = {
          loudnessLufs: r.loudnessLufs, peakDb: r.peakDb,
          samplePeakDb: r.samplePeakDb ?? null, loudnessRangeLu: r.loudnessRangeLu ?? null,
          version: r.loudnessVersion ?? null, curve: r.wholeLoudnessCurve ?? null,
          curveUnavailable: r.loudnessCurveUnavailable ?? null,
          fineLevels: r.fineLevels ?? null, fineLevelsUnavailable: r.fineLevelsUnavailable ?? null,
        };
      } else if (f === 'edges') {
        if (r.edgeLeadMs == null || r.edgeTailMs == null || r.decodedDurationMs == null) {
          failures.push(db.facetFailure(f, 'incomplete edges answer'));
          continue;
        }
        w.edges = { leadMs: r.edgeLeadMs, tailMs: r.edgeTailMs, durationMs: r.decodedDurationMs };
      } else if (f === 'tail') {
        w.tail = { outro: r.outro, tailSilenceMs: r.tailSilenceMs, tailStartMs: r.tailStartMs,
          version: r.tailPlaced ? db.placedTailVersion(r.outro, r.tailCurveUnavailable) : null };
      } else if (f === 'clap' && r.audioEmbedding?.length === db.AUDIO_EMBEDDING_DIM) {
        w.clap = r.audioEmbedding;
        wroteClap = true;
      } else if (f === 'vocal') {
        // Where the tail vocals were measured: the analyzer says "edges" when it
        // separated the placed window (tail_window), else the file's end.
        w.vocal = { vocalRanges: r.vocalRanges ?? [], tailVocalRanges: a.tailVocalRanges,
          tailWindow: r.tailPlaced ? 'placed' : 'end' };
      }
    }
    if (lyricVocal) {
      if (w.head && lyricVocal.introMs != null) w.head.introMs = lyricVocal.introMs;
      const tail = w.tail && !('unmeasurable' in w.tail) ? w.tail : null;
      const outro = tail?.outro ?? db.getTrack(id)?.outro;
      if (wantsVocal) {
        // Read off the very outro they are merged into.
        w.vocal = { vocalRanges: lyricVocal.vocalRanges,
          tailVocalRanges: outro ? lyricTailRanges(id, outro, lyricVocal) : null, tailWindow: 'stored' };
      } else if (tail?.outro) {
        tail.outro = { ...tail.outro, vocalRanges: lyricTailRanges(id, tail.outro, lyricVocal) };
      }
    }
    const answered = facets.filter((f) => {
      if (f === 'grid' || f === 'structure') return false;
      if (f === 'vocal' && lyricVocal) return true;
      if (missed.has(f)) return false;
      const a = res?.facets[f];
      return a && a.status !== 'failed' && a.status !== 'unavailable';
    });
    const gridAnswered = gridResult != null && !('failed' in gridResult);
    const structureAnswered = structureResult != null && !('failed' in structureResult);
    const writeStructure = (r: db.StructureResult) => db.writeStructureResult(id, r, structureGrid!.gridAt, source);
    // Nothing usable came back: fail the track like a flat analysis would, so
    // the pass's systemic-failure guard sees it. An opt-in facet (grid,
    // structure) that failed alone is an OptInFailure: it counts for that
    // guard, and is stamped on its own row only (flushFailureStamps), never on
    // the track's analysis failures.
    if (failures.length > 0 && answered.length === 0) {
      // An opt-in facet that did answer is kept; the other facets' failure
      // still goes through the guard as the track's own.
      if (gridAnswered) db.writeGridResult(id, gridResult!, source);
      if (structureAnswered) writeStructure(structureResult!);
      throw new Error([
        ...failures,
        ...(gridResult && 'failed' in gridResult ? [db.facetFailure('grid', gridResult.failed)] : []),
        ...(structureResult && 'failed' in structureResult ? [db.facetFailure('structure', structureResult.failed)] : []),
      ].join('; '));
    }
    if (answered.length === 0 && !gridAnswered && !structureAnswered) {
      const optIn: OptInFailures = {
        ...(gridResult && 'failed' in gridResult ? { grid: gridResult.failed } : {}),
        ...(structureResult && 'failed' in structureResult ? { structure: { reason: structureResult.failed, gridAt: structureGrid!.gridAt } } : {}),
      };
      if (optIn.grid != null || optIn.structure) throw new OptInFailure(optIn);
      return { kind: 'skipped' };
    }
    if (gridResult) db.writeGridResult(id, gridResult, source);
    if (structureResult) writeStructure(structureResult);
    if (answered.length === 0) return { kind: 'analyzed', audioEmbedded: false, vocalAnalyzed: false };
    if (failures.length > 0) w.failed = failures.join('; ');
    if (wroteClap && !audioMetaStamped) {
      db.setAudioEmbeddingMeta(audioModelLabel, db.AUDIO_EMBEDDING_DIM);
      audioMetaStamped = true;
    }
    if (preserveTailTempo && w.tail) {
      // A retake must describe the same recording as the saved grid.
      const source = !('unmeasurable' in w.tail) && w.tail.outro?.gridProvenance?.source;
      const row = db.requireDb().prepare('SELECT grid_json, grid_blob, encoding_version FROM whole_track_beat_grids WHERE track_id=?')
        .get(id) as StoredGridRow | undefined;
      const gridSource = row && storedGridSource(row);
      if (!source || !gridSource || source.sha256 !== gridSource.sha256 || source.bytes !== gridSource.bytes) {
        // Leave the previous tail intact. Not a failed attempt: those count
        // per track, and three would stop every other measurement of it.
        if (gridSource) db.markTailRetakeTried(id, gridSource.sha256);
        return { kind: 'skipped' };
      }
    }
    if (w.head) await writeWithTempo(id, () => db.writeFacetResults(id, w), localComplete ? localPath ?? undefined : undefined,
      w.edges ? analyzer.tailWindowFor({ edgeTailMs: Math.max(0, Math.round(w.edges.tailMs)),
        decodedDurationMs: Math.max(0, Math.round(w.edges.durationMs)) }) : undefined);
    else db.writeFacetResults(id, w);
    return { kind: 'analyzed', audioEmbedded: wroteClap, vocalAnalyzed: !!w.vocal };
  };

  const runTrack = async (
    id: string,
    downloadPromise?: Prefetch,
  ): Promise<TrackWorkResult> => {
    const want = planned.get(id);
    const embeddingOnly = want
      ? want.embeddingOnly
      : analysisModeForTrack(id, fullAnalysisIds, audioBackfill) === 'embedding-only';
    let localPath: string | null = null;
    let localComplete: boolean | undefined;

    try {
      const settled = await (downloadPromise ?? prefetch(id));
      if ('err' in settled) {
        const err: any = settled.err;
        // A non-audio response (stale library entry) is not retryable by url.
        if (err instanceof analyzer.NonAudioResponseError) throw err;
        // Otherwise a transient fetch failure — fall back to the url path.
        runlog.debug(`${id}: prefetch failed (${err?.message || err}); using the url path`);
      } else if ('path' in settled) {
        localPath = settled.path;
        localComplete = settled.complete;
      }
      if (useFacets && plannedFacets.has(id)) {
        return await runFacetTrack(id, localPath, localComplete);
      }
      // embed:true lazy-loads CLAP on the backend; omitted when audio is off so
      // it keeps its env-driven default.
      // A planned track says CLAP on or off explicitly (false = no CLAP for it).
      const embed = want ? want.clap : audioBackfill ? true : undefined;
      const vocalWantedHere = want ? want.vocal : vocalBackfill;
      // Lyric-first vocal ranges (#1125), before spending a Demucs separation.
      const lyricVocal = await lyricVocalFor(id, vocalWantedHere);
      // A lyric-decided track skips Demucs. Planned: vocal off unless asked.
      const vocal = want ? want.vocal && !lyricVocal : vocalBackfill ? !lyricVocal : undefined;
      let viaUrl = !localPath;
      // The tail window ends where the music stops, when the edges are known.
      const placement = embeddingOnly ? {} : analyzer.flatTailOpts(id, analyzer.tailWindowFor(db.getTrack(id)));
      const a = localPath
        ? await analyzer.analyzePathWithUrlFallback(id, localPath, {
            embed,
            vocal,
            complete: localComplete,
            embedding_only: embeddingOnly || undefined,
            skip_track_bpm: !embeddingOnly || undefined,
            ...placement,
          }, () => { viaUrl = true; })
        : await analyzer.analyze(id, {
            embed,
            vocal,
            embedding_only: embeddingOnly || undefined,
            skip_track_bpm: !embeddingOnly || undefined,
            ...(placement.tail_window ? { tail_window: placement.tail_window } : {}),
          });
      let storedVocal = false;
      if (!embeddingOnly) {
        // Lyrics win over the worker's vocal output: a synced onset beats the
        // energy heuristic the worker returns once Demucs is skipped.
        const vocalRanges = lyricVocal ? lyricVocal.vocalRanges : a.vocalRanges;
        let outro = a.outro;
        if (lyricVocal && outro) {
          outro = { ...outro, vocalRanges: lyricTailRanges(id, outro, lyricVocal) };
        }
        // Flat analyzers return a Head even for Tail maintenance.
        // Only the requested work can refresh the catalogue tempo.
        const measureHead = plan ? plannedFacets.get(id)?.includes('head') : headIds.has(id);
        const writeAnalysis = () => db.upsertTrackAnalysis(id, {
          preserveTempo: !measureHead,
          bpm: a.bpm, trackBpm: a.trackBpm,
          musicalKey: a.musicalKey,
          introMs: lyricVocal?.introMs != null ? lyricVocal.introMs : a.introMs,
          confidence: a.confidence,
          loudnessLufs: a.loudnessLufs,
          peakDb: a.peakDb,
          sections: a.sections,
          pace: a.paceCurve,
          beats: a.beats,
          bars: a.bars,
          gridProvenance: a.gridProvenance,
          keyRanges: a.keyRanges,
          vocalRanges,
          outro,
          // Every pass carries the stored tail ranges forward when its outro
          // came back without them: a vocal-off pass (planned or a plain
          // --re-analyze, #2255) never measured them, and a vocal-on pass
          // whose tail separation failed lost them (#2318). Either way the
          // tail half of the instrumental verdict holds. A tail measured with
          // its vocals (Demucs or lyrics) still replaces them.
          preserveTailVocal: true,
          leadSilenceMs: a.leadSilenceMs,
          tailSilenceMs: a.tailSilenceMs,
          tailStartMs: a.tailStartMs,
          tailVersion: a.tailPlaced ? db.placedTailVersion(outro, a.tailCurveUnavailable) : null,
          // Recorded on the facet rows; 'capped' explains a missing tail.
          source: viaUrl
            ? 'url'
            : (localComplete === true ? 'full' : localComplete === false ? 'capped' : 'unknown'),
        });
        if (measureHead) {
          await writeWithTempo(id, writeAnalysis, localComplete && !viaUrl ? localPath ?? undefined : undefined);
        } else {
          writeAnalysis();
        }
        storedVocal = vocalRanges != null;
        // Surface the tail-vocal stuck case rather than retargeting it forever.
        if (a.outro == null && (lyricVocal != null || (vocal && a.vocalRanges != null))) {
          const prior = db.getTrack(id);
          if (prior?.outro && prior.outro.vocalRanges == null) {
            runlog.debug(`${id}: tail vocals not computable (incomplete download; stored outro predates tail detection), stays due`);
          }
        }
      }
      let storedAudio = false;
      if (a.audioEmbedding && a.audioEmbedding.length === db.AUDIO_EMBEDDING_DIM) {
        try {
          db.upsertTrackAudioVector(id, a.audioEmbedding);
          if (!audioMetaStamped) {
            db.setAudioEmbeddingMeta(audioModelLabel, db.AUDIO_EMBEDDING_DIM);
            audioMetaStamped = true;
          }
          storedAudio = true;
        } catch (err: any) {
          runlog.debug(`${id}: sounds-like vector write failed: ${err?.message || err}`);
        }
      }
      return { kind: 'analyzed', audioEmbedded: storedAudio, vocalAnalyzed: storedVocal };
    } finally {
      // Best-effort, regardless of outcome.
      if (localPath) await rm(localPath, { force: true }).catch(() => {});
    }
  };

  const commitOutcome = async (
    outcome: DispatchOutcome<TrackWorkResult>,
    id: string,
    index: number,
  ): Promise<void> => {
    if (outcome.status === 'fulfilled') {
      if (outcome.value.kind === 'skipped') skippedTracks += 1;
      if (outcome.value.kind === 'analyzed') {
        analyzed += 1;
        if (outcome.value.audioEmbedded) audioEmbedded += 1;
        if (outcome.value.vocalAnalyzed) vocalAnalyzed += 1;
        // A success proves the buffered failures were about their files.
        flushFailureStamps();
        consecutiveFailures = 0;
      }
    } else {
      failed += 1;
      consecutiveFailures += 1;
      const err: any = outcome.reason;
      const reason = String(err?.message || err);
      runlog.debug(`${id} failed: ${reason}`);
      const plain = F.failureReason(reason);
      failureReasons.set(plain, (failureReasons.get(plain) ?? 0) + 1);
      if (failureCountsAgainstTrack(consecutiveFailures)) {
        pendingFailureStamps.push({ id, reason, ...(err instanceof OptInFailure ? { optIn: err.failed } : {}) });
      } else if (consecutiveFailures === SYSTEMIC_FAILURE_RUN + 1) {
        runlog.problem('warning', F.systemicFailureProblem(SYSTEMIC_FAILURE_RUN + 1, reason));
        pendingFailureStamps = [];
      }
    }
    const done = index + 1;
    orderedDone = done;
    // The run log's own cadence (F.progressDue). The panel's bar: slow batches
    // can take minutes to reach 25 tracks, so also every 10 s.
    st.progress(done, ids.length);
    const now = Date.now();
    if (done === 1 || done % 25 === 0 || done === ids.length || now - lastProgressAt >= 10_000) {
      lastProgressAt = now;
      reportProgress({
        phase: 'analyze',
        label: 'Analysing audio',
        done,
        total: ids.length,
        errors: failed || undefined,
      });
    }
  };

  // A plan of whole-file facets alone runs in the sidecar's own lane (no
  // model, one CPU thread per file), so it may go wider than the analyze pool.
  const wholeFileLane = !!plan && useFacets && plan.items.length > 0 && plan.items.every(i => wholeFileOnly(i.id));
  const requestedConcurrency = wholeFileLane
    ? Math.min(config.analyzer.wholeFileConcurrency, analyzer.wholeFileConcurrency() ?? config.analyzer.wholeFileConcurrency)
    : config.analyzer.concurrency;
  const effectiveConcurrency = backend === 'sidecar' ? requestedConcurrency : 1;
  if (backend === 'local' && requestedConcurrency > 1) {
    runlog.debug(`ANALYZE_CONCURRENCY=${requestedConcurrency} applies to HTTP sidecars; local ANALYZE_PYTHON remains single-flight`);
  }

  // The step's header: what runs where, over what scope.
  const needs: Array<[string, number]> = plan
    ? plan.byFacet.filter(c => c.facet !== 'year').map(c => [F.PRODUCT[c.facet] ?? c.facet, c.planned])
    : [
        [`${F.PRODUCT.head}, ${F.PRODUCT.tail}`, bpmIds.length], [F.PRODUCT.clap, audioAdded],
        [F.PRODUCT.vocal, vocalAdded],
      ];
  st.start({
    runsOn: F.runsOnAnalyzer({
      where: analysisBackendWhere(backend, analyzer.answeringBase()),
      lane: wholeFileLane ? 'cpu' : 'models',
      concurrency: effectiveConcurrency,
    }),
    scope: F.scopeProducts({ tracks: ids.length, pool: db.trackCount(), needs, from: runlog.runLog.originsOf(ids) }),
  });
  sayPending();

  if (effectiveConcurrency === 1) {
    // One-ahead prefetch, rejections settled immediately so none floats as an
    // unhandled rejection during the compute window.
    let inflight: Prefetch | null = prefetch(ids[0]);
    for (let i = 0; i < ids.length; i++) {
      await waitForQuiet(quietGate, { done: i, total: ids.length });
      const current = inflight;
      inflight = i + 1 < ids.length ? prefetch(ids[i + 1]) : null;
      let outcome: DispatchOutcome<TrackWorkResult>;
      try {
        outcome = { status: 'fulfilled', value: await runTrack(ids[i], current ?? undefined) };
      } catch (reason) {
        outcome = { status: 'rejected', reason };
      }
      await commitOutcome(outcome, ids[i], i);
    }
  } else {
    await dispatchAnalysis(ids, {
      concurrency: effectiveConcurrency,
      beforeStart: () => waitForQuiet(quietGate, { done: orderedDone, total: ids.length }),
      run: (id) => runTrack(id),
      onOutcome: commitOutcome,
    });
  }

  // A trailing failure run shorter than the systemic threshold never met a
  // success, but nothing proved the pass unhealthy either, so those stamps land.
  flushFailureStamps();

  // Best-effort sweep of the staging dir in case a prefetch left an orphan.
  await rm(`${config.stateRoot}/analyze-tmp`, { recursive: true, force: true }).catch(() => {});

  // The worker degrades silently when Demucs fails to load: every track reads
  // "ok" with vocal_ranges omitted, re-targeting the same tracks forever (#996).
  if (passVocal && analyzed > 0 && vocalAnalyzed === 0) {
    runlog.problem(
      'warning',
      'No vocal ranges were stored: Demucs probably failed to load on the analyzer. ' +
        'Look for "Demucs load failed" in the analyzer log, then restart the analyzer.',
    );
  }

  // The result: counts, the products written, and the failures by reason.
  for (const [reason, n] of [...failureReasons].sort((x, y) => y[1] - x[1]).slice(0, 3)) {
    st.note(`${F.fmtCount(n)} failed: ${reason}`);
  }
  const left = skippedTracks > 0
    ? { count: skippedTracks, why: 'nothing could be asked of them this run' }
    : undefined;
  st.done({
    summary: F.analysisSummary({
      done: analyzed, failed, left,
      products: [[F.PRODUCT.clap, audioEmbedded], [F.PRODUCT.vocal, vocalAnalyzed]],
    }),
    outcome: F.outcomeOf({ done: analyzed, failed, left }),
  });

  // Zero-shot audio moods and sound descriptors over the vectors this and past
  // passes wrote; no-op when there is nothing new or the backend has no text
  // tower. A step that wrote no vector skips it (scoreAudio false).
  if (opts.scoreAudio !== false) await scoreAudioMoods();

  return { available: true, backend, analyzed, failed, scope: ids.length, audioEmbedded, vocalAnalyzed };
}
