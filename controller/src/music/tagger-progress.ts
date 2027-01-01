// Structured progress channel from the tagger/analyzer children: one sentinel
// line per update on stdout, parsed by broadcast/tagger.ts into `tagger.progress`.
// Dependency-free so both the CLI scripts and the server can import it.
export const PROGRESS_PREFIX = '[progress] ';

export type TaggerPhase =
  | 'walk'
  | 'enrich'
  | 'embed'
  | 'seed'
  | 'propagate'
  | 'learn'
  | 'analyze'
  | 'done';

export interface TaggerProgress {
  phase: TaggerPhase;
  // Authored here so the UI needs no phase->label map.
  label: string;
  done?: number;
  // Absent total = indeterminate (the Navidrome walk reports no count up front).
  total?: number;
  // Active-learning round (phase 'learn' only).
  round?: number;
  // Cumulative failures within the current phase.
  errors?: number;
  // Tagged counts by the model that answered: one per leg in dual-LLM mode,
  // and the backup beside the primary when a one-worker run failed over (#2929).
  llm?: { legs: Record<string, number> };
  // Cumulative wall-clock per phase in ms. Attached to the terminal 'done' event
  // only; absent on in-flight events.
  timings?: Record<string, number>;
  updatedAt: string;
}

// Only for the controller (eventsAreRelayed): from a shell the run log's own
// progress lines say the same, and a JSON line every few tracks buried them.
export function reportProgress(p: Omit<TaggerProgress, 'updatedAt'>): void {
  if (!eventsAreRelayed()) return;
  console.log(PROGRESS_PREFIX + JSON.stringify({ ...p, updatedAt: new Date().toISOString() }));
}

// Second sentinel channel: discrete typed status events, so the panel renders by
// kind instead of regex-scraping log lines (a song title containing "failed" used
// to read as a failure).
export const EVENT_PREFIX = '[event] ';

export type TaggerEventKind = 'info' | 'success' | 'warning' | 'error';

export interface TaggerEvent {
  kind: TaggerEventKind;
  // Operator-facing sentence, composed at the call site.
  text: string;
  at: string;
  // The run held something back for the operator (a mass removal, a mass
  // replaced-file clear). Kept once the run ends (broadcast/tagger.ts `holds`),
  // because such a run still exits 0 and nothing else would say so.
  hold?: boolean;
  // A replaced-file hold's candidates by signal (#2549), so a client can
  // recommend an answer without parsing `text` (broadcast/tagger.ts `replacedHold`).
  replaced?: { bySize: number; byChangeTime: number };
}

export function reportEvent(e: Omit<TaggerEvent, 'at'>): void {
  console.log(EVENT_PREFIX + JSON.stringify({ ...e, at: new Date().toISOString() }));
}

// Adoption is phase 0 of a potentially long run. Tell the controller as soon
// as the recovery map is durable so track blocks/likes/pins follow the new IDs.
// The exit and boot hooks also replay it if this notification is lost.
export const ROTATION_PREFIX = '[rotation] ';

export interface TaggerRotation {
  adopted: number;
  at: string;
}

export function reportRotation(r: Omit<TaggerRotation, 'at'>): void {
  console.log(ROTATION_PREFIX + JSON.stringify({ ...r, at: new Date().toISOString() }));
}

// The first walk after a music-source switch found track blocks it could not
// place on the new library (music/source-switch.ts strandedTrackBlocks). The
// controller puts them in the booth log, where an operator will see them.
export const SWITCH_BLOCKS_PREFIX = '[switch-blocks] ';

export interface SwitchBlocksReport {
  count: number;
  /** The first few, for the log line. */
  tracks: Array<{ name: string | null; artist: string | null }>;
}

export function reportSwitchBlocks(r: SwitchBlocksReport): void {
  console.log(SWITCH_BLOCKS_PREFIX + JSON.stringify(r));
}

// A nonempty authoritative walk has finished adoption AND pruning. Consumers
// may now rebuild without waiting for enrichment/tagging/analysis to finish.
// Separate from [rotation], which can arrive before pruning and is only a
// notification that the journal is durable.
export const CATALOGUE_PREFIX = '[catalogue] ';

export function reportCatalogueReady(walked: number): void {
  if (!eventsAreRelayed()) return; // only the controller reads it
  console.log(CATALOGUE_PREFIX + JSON.stringify({ walked }));
}

// Set on a controller-spawned child's env (broadcast/tagger.ts): the controller
// reads this child's stdout and relays the sentinels. Re-exported by
// tagger-lock.ts, which reads it for the pidfile.
export const MANAGED_ENV = 'SUBWAVE_TAGGER_MANAGED';

// Whether this process's stdout is read by the controller. Each status line is
// then emitted ONCE, as the event sentinel the panel and the run's log file
// render; run from a shell (`npm run tag-library` / `npm run analyze`), once,
// as the plain line the operator reads. Never both: a plain echo before each
// sentinel was the source of every doubled line in the run log, whenever the
// capture side failed to pair the two (any prefix it did not know).
export function eventsAreRelayed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[MANAGED_ENV] === '1';
}

// A run-log line (music/run-log-format.ts) carries its own mark or its own
// indentation: the panel and the log file add no kind prefix to it.
// MIRROR: web/lib/runLogLine.ts `carriesOwnMark`.
const OWN_MARK_RE = /^(?:\s|━━|[▶▷✔⚠✖…■])/;
export function carriesOwnMark(text: string): boolean {
  return OWN_MARK_RE.test(text);
}

// Slowest-first, zero-duration phases dropped: the 'done' event's `timings`,
// which the admin panel's "time per phase" reads.
export function sortedPhaseTimings(timings: Record<string, number>): Array<[string, number]> {
  return Object.entries(timings)
    .filter(([, ms]) => ms > 0)
    .sort((a, b) => b[1] - a[1]);
}
