// `npm run perc-phase`: measure and store each phrase-ready track's percussion
// phase (music/percussion-phase-policy.ts: the head and tail windows a Hot Mix
// seam plays it through), which a seam reads only with
// `audio.percussionPhaseStored` on. CPU only (ffmpeg, the controller's own),
// no analyzer and no GPU: two high-band decodes a track (its opening, and the
// 32 bars around its last hard kick), ~1-2 s of CPU a track on a local file,
// the file's download over Subsonic on top. A row measured while the `end`
// window existed stays current (its other windows read the same; the policy
// ignores the extra key), so nothing needs re-measuring.
//
// Scope: the phrase-ready set (transition-readiness-policy.ts readinessOf
// tier `phrase`, with the station's grid switches, the Transitions count's
// own rule), or `--ids <file>` (one id per line; blank lines and `#` comments
// skipped; an id outside the set is reported as such and left alone). A track
// whose stored phase is current (measured on the structure and grid line the
// planner reads now) is skipped unless `--force`.
//
//   --dry-run        count what a run would measure; no audio, nothing written
//   --report <csv>   one row per track: outcome, each window's value or why not
//   --jobs <n>       tracks measured at once (default 2)
//   --limit <n>      at most n tracks measured
//
// Paths are plain files: in the production container the state dir is
// /var/sub-wave, so `docker exec subwave-controller npm run perc-phase --
// --ids /var/sub-wave/perc-sample.txt --report /var/sub-wave/perc-sample.csv`.
// Rolling back is the switch off; the columns are read by nothing else.

import { writeFileSync } from 'node:fs';
import * as db from './library-db.js';
import * as embeddings from './embeddings.js';
import * as settings from '../settings.js';
import * as subsonic from './subsonic.js';
import { loadSecretsIntoEnv } from '../setup/secrets.js';
import { loadNavidromeConfig } from '../setup/config.js';
import { readIdsFile } from './grid-apply-cli.js';
import { structureLineOf } from './grid-policy.js';
import { gridPolicyOptions } from './grid-policy-options.js';
import { phraseStructureOf } from './phrase-mix-policy.js';
import { readinessOf } from './transition-readiness-policy.js';
import { TRANSITION_ROWS_SQL, factsOf } from './transition-readiness.js';
import {
  HEAD_WINDOWS, TAIL_WINDOWS, WINDOW_NAMES, storedPhaseOf, type StoredPhase, type StoredWindow, type WindowName,
} from './percussion-phase-policy.js';
import { measureStoredPhase } from './percussion-phase-measure.js';

export interface PercPhaseOptions {
  dryRun: boolean;
  force: boolean;
  idsFile?: string;
  reportPath?: string;
  jobs: number;
  limit: number | null;
  // Where a track's audio is read from (tests); the Subsonic raw stream else.
  sourceOf?: (id: string) => string | null;
}

export function parsePercPhaseArgs(args: readonly string[]): PercPhaseOptions {
  const value = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  const int = (name: string): number | null => {
    const v = value(name);
    if (v == null) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${name} needs a positive whole number`);
    return n;
  };
  const opts: PercPhaseOptions = {
    dryRun: args.includes('--dry-run'), force: args.includes('--force'),
    jobs: int('--jobs') ?? 2, limit: int('--limit'),
  };
  const ids = value('--ids');
  const report = value('--report');
  if (ids) opts.idsFile = ids;
  if (report) opts.reportPath = report;
  return opts;
}

// The phrase-ready set, by id (the Transitions count's pass, keyset-paged).
export function phraseReadyIds(): string[] {
  const opts = gridPolicyOptions();
  const stmt = db.requireDb().prepare(TRANSITION_ROWS_SQL);
  const out: string[] = [];
  let after = '';
  for (;;) {
    const rows = stmt.all(after, 2000) as Array<{ id: string }>;
    for (const r of rows) if (readinessOf(factsOf(r as never), opts).tier === 'phrase') out.push(r.id);
    if (rows.length < 2000) break;
    after = rows[rows.length - 1].id;
  }
  return out;
}

export interface MeasurePlan {
  id: string; gridAt: string; structureAt: string;
  segments: NonNullable<ReturnType<typeof db.getGrid>>['segments'];
  points: Extract<ReturnType<typeof phraseStructureOf>, { ok: true }>['points'];
  runs: Array<[number, number, number]>;
}
type Plan = (MeasurePlan & { kind: 'due' | 'current' }) | { kind: 'out'; id: string; why: string };

// What a run does with one track: its structure as the planner reads it.
export function planOne(id: string, force: boolean): Plan {
  const grid = db.getGrid(id);
  if (grid?.status !== 'ok') return { kind: 'out', id, why: 'no grid' };
  const st = db.getStructure(id);
  const line = structureLineOf(grid, db.gridHeadTempo(id), gridPolicyOptions());
  if (line == null) return { kind: 'out', id, why: 'bars not trusted' };
  const s = phraseStructureOf(st, line);
  if (!s.ok || !st) return { kind: 'out', id, why: s.ok ? 'no structure' : s.why === 'older-grid' ? 'structure on an older grid' : 'no structure' };
  const base = { id, gridAt: line, structureAt: st.measuredAt, segments: grid.segments, points: s.points, runs: s.runs as Array<[number, number, number]> };
  const current = storedPhaseOf(db.getStoredPhaseRow(id), { line, gridAt: st.gridAt, measuredAt: st.measuredAt });
  return { ...base, kind: current && !force ? 'current' : 'due' };
}

export const REPORT_COLUMNS = [
  'id', 'artist', 'title', 'outcome',
  ...WINDOW_NAMES.flatMap((k) => [`${k}_ms`, `${k}_spread_ms`, `${k}_kept`, `${k}_subs`, `${k}_why`]),
  'seconds',
] as const;

const cell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const winCells = (w: StoredWindow | null | undefined) => (!w ? ['', '', '', '', 'no window']
  : 'offsetMs' in w ? [w.offsetMs, w.spreadMs, w.kept, w.subs, ''] : ['', '', '', w.subs, w.why]);

export async function runPercPhase(opts: PercPhaseOptions, log: (s: string) => void = console.log):
  Promise<{ counts: Record<string, number>; summary: string }> {
  const ids = opts.idsFile ? readIdsFile(opts.idsFile) : phraseReadyIds();
  const counts: Record<string, number> = {};
  const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
  const rows: string[] = [REPORT_COLUMNS.join(',')];
  const facts = (id: string) => db.gridApplyTrackFacts(id) ?? { artist: '', title: '' };
  const due: MeasurePlan[] = [];
  for (const id of ids) {
    const p = planOne(id, opts.force);
    if (p.kind === 'due') {
      due.push(p);
      continue;
    }
    const outcome = p.kind === 'out' ? `out: ${p.why}` : 'current';
    bump(outcome);
    if (opts.reportPath) rows.push([id, facts(id).artist, facts(id).title, outcome].map(cell).join(','));
  }
  const todo = opts.limit != null ? due.slice(0, opts.limit) : due;
  log(`[perc-phase] scope: ${ids.length} ${opts.idsFile ? 'listed ids' : 'phrase-ready tracks'}, ${due.length} to measure${opts.limit != null ? ` (limit ${opts.limit})` : ''}`);
  if (opts.dryRun) {
    counts['would measure'] = todo.length;
    for (const p of todo) if (opts.reportPath) rows.push([p.id, facts(p.id).artist, facts(p.id).title, 'would measure'].map(cell).join(','));
  } else {
    let next = 0;
    let done = 0;
    const started = Date.now();
    const worker = async () => {
      for (;;) {
        const p = todo[next++];
        if (!p) return;
        const t0 = Date.now();
        let outcome: string;
        let phase: StoredPhase | null = null;
        let source: string | null = null;
        try { source = opts.sourceOf ? opts.sourceOf(p.id) : subsonic.getRawStreamUrl(p.id); } catch { source = null; }
        if (!source) outcome = 'failed: no source';
        else {
          const m = await measureStoredPhase({ source, segments: p.segments, points: p.points, runs: p.runs });
          phase = m.phase;
          if (!phase) outcome = `failed: ${m.reason}`;
          else {
            const n = (ks: readonly WindowName[]) => ks.some((k) => { const w = phase![k]; return !!w && 'offsetMs' in w; });
            const head = n(HEAD_WINDOWS);
            const tail = n(TAIL_WINDOWS);
            outcome = db.writeStoredPhase(p.id, JSON.stringify(phase), p.gridAt, p.structureAt)
              ? (head && tail ? 'measured head and tail' : head ? 'measured head only' : tail ? 'measured tail only' : 'measured, no clear percussion')
              : 'skipped: structure changed during the run';
          }
        }
        bump(outcome.startsWith('failed') ? 'failed' : outcome);
        if (opts.reportPath) {
          rows.push([p.id, facts(p.id).artist, facts(p.id).title, outcome, ...WINDOW_NAMES.flatMap((k) => winCells(phase?.[k])),
            ((Date.now() - t0) / 1000).toFixed(1)].map(cell).join(','));
        }
        done++;
        if (done % 25 === 0 || done === todo.length) {
          const rate = done / Math.max(1, (Date.now() - started) / 60000);
          log(`[perc-phase] … ${done}/${todo.length} done (${rate.toFixed(1)}/min)`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.jobs, 8)) }, worker));
  }
  if (opts.reportPath) writeFileSync(opts.reportPath, rows.join('\n') + '\n');
  const tally = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing to do';
  return { counts, summary: `[perc-phase]${opts.dryRun ? ' (dry run, nothing measured or written)' : ''}: ${tally}` };
}

async function main() {
  const opts = parsePercPhaseArgs(process.argv.slice(2));
  await loadSecretsIntoEnv();
  await settings.load();
  await loadNavidromeConfig();
  console.log(`[perc-phase] stored phase at the seam: ${settings.get()?.audio?.percussionPhaseStored === true ? 'on' : 'off'} (audio.percussionPhaseStored)`);
  await db.open({ embeddingDim: embeddings.resolveEmbeddingDim(), adoptStoredDim: true });
  try {
    const { summary } = await runPercPhase(opts);
    console.log(summary);
    if (opts.reportPath) console.log(`[perc-phase] report: ${opts.reportPath}`);
  } finally {
    db.close();
  }
}

if (process.argv[1]?.endsWith('percussion-phase-cli.ts')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
