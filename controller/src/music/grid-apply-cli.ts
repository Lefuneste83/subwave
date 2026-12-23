// `npm run grid-apply`: write every measured beat grid that passes
// music/grid-policy.ts over the head analysis's tempo and bar lines
// (tracks.applyGridToTrack), operator-reverted rows included. A grid answer
// already applies itself as it lands; this is for grids measured before the
// write existed, for a gate that changed since (the refinement: a grid held
// only by its coverage writes its tempo when it is within 10 % of the head's,
// grid-policy.ts), and for undoing a revert.
//
// `npm run grid-apply -- --revert`: the head's own values back on every track
// a grid was written over, and those rows marked reverted, so no later
// analysis re-applies them until `npm run grid-apply` is run again.
//
// `npm run grid-apply -- --reembed-moved`: marks for re-embedding the tracks a
// grid moved the tempo word of whose vectors don't record their words (built
// before the station stored them); the next tagging run rebuilds them.
//
// `--dry-run` counts what any of these would do and writes nothing. Tracks whose
// tempo word moved are marked for re-embedding; the next tagging run (the
// scheduled one, or Library → Tag) rebuilds their vectors.
//
// The sample mode, for checking a gate on a few tracks before the whole
// library:
//   `--ids <file>`: only the tracks listed (one id per line; blank lines and
//     `#` comments skipped), in any mode. An id with no measured grid is
//     reported as `no grid` and left alone.
//   `--report <csv>`: (apply mode) one row per track run: the stored BPM
//     before and after, the head's and the grid's tempo and their ratio, the
//     tempo another version of the song vouches for (`tempo_ref`, empty with
//     none: tempo-reference-policy.ts holds a grid a factor of two off the
//     head when that version sides with the head), the
//     grid's coverage and steady share, applied before/after, the outcome,
//     which rule passed the tempo (`coverage`, or `refine` under the coverage
//     gate), what stayed held, and the Sound: tempo word before/after. With
//     `--dry-run` it says what WOULD change and the library is not written.
//
// The grid policy's switches are the station's own (state/settings.json, read
// before the run: grid-policy-options.ts). With `audio.barsOnMainSegment` on,
// a run writes the grid's beats and bars for the tracks the main-segment case
// rescues; switched off again, a run puts the head's beats and bars back on
// them (their tempo stays the grid's: the refinement passed it). Either way the
// run re-derives each track's facet rows, so the structure facet's no-bars
// reading follows (and `npm run analyze -- --facets structure` plans them, or
// stops planning them). The report's `bars_rule` says which rule passed the
// bars (`coverage`, `main-segment`, or `kicks`).
//
// With `audio.barsFromKicks` on (grid-policy.ts, the kick case), the run first
// reads the kicks of each grid held only for its downbeat phase, and of each
// trusted 2-beat-bar grid (structure-bar-phase-policy.ts), from the structure stored for
// it, and stores the verdict on the grid row (kick_shift / kick_verdict /
// kick_at, the only writer):
//   - a provisional structure (measured on the model's line): the phase the
//     kick entries choose is `accepted` (its shift in beats; the bars are then
//     written from the moved downbeat, and the structure facet wants the moved
//     line measured unless the shift is 0), or `held`;
//   - a structure re-measured on the moved line: kept `accepted` when its own
//     kicks confirm the line (shift 0 on it), else `unconfirmed` (held, never
//     measured provisionally again on this grid measurement);
//   - a trusted 2-beat-bar grid's own structure: `two-beats-off` (its bars are
//     then held) or `kept`;
//   - no structure on the line yet: nothing stored (`awaiting structure`).
// The report gains the verdict per track (kick_group, kick_verdict,
// kick_shift, kick_entries: each competing phase's clean / straddle / one-beat
// entries, kick_why) and the summary a `bars from kicks` line. Switched off, no
// verdict is read or written, and the run writes today's bars back.
// Paths are plain files: in the production container the state dir is
// /var/sub-wave, so `docker exec subwave-controller npm run grid-apply --
// --dry-run --ids /var/sub-wave/sample.txt --report /var/sub-wave/sample.csv`.

import { readFileSync, writeFileSync } from 'node:fs';
import * as db from './library-db.js';
import * as embeddings from './embeddings.js';
import * as settings from '../settings.js';
import { gridDecision, headRatio, headTempoOf, kickLineKey, type GridDecision, type KickVerdict } from './grid-policy.js';
import { formatScores, resolveBarPhase, trustedShift } from './structure-bar-phase-policy.js';
import { gridPolicyOptions } from './grid-policy-options.js';
import { soundWords } from './sound-line.js';
import type { TrackGrid } from './library-db/grid.js';

export interface GridApplyOptions {
  revert: boolean;
  reembedMoved: boolean;
  dryRun: boolean;
  idsFile?: string;
  reportPath?: string;
}

export function parseGridApplyArgs(args: readonly string[]): GridApplyOptions {
  const value = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a file path`);
    return v;
  };
  const opts: GridApplyOptions = {
    revert: args.includes('--revert'),
    reembedMoved: args.includes('--reembed-moved'),
    dryRun: args.includes('--dry-run'),
  };
  const ids = value('--ids');
  const report = value('--report');
  if (ids) opts.idsFile = ids;
  if (report) {
    if (opts.revert || opts.reembedMoved) throw new Error('--report goes with the apply mode only (not --revert or --reembed-moved)');
    opts.reportPath = report;
  }
  return opts;
}

// One track id per line; blank lines and `#` comments skipped; first
// occurrence kept.
export function readIdsFile(path: string): string[] {
  const seen = new Set<string>();
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const id = line.trim();
    if (id && !id.startsWith('#')) seen.add(id);
  }
  return [...seen];
}

export const REPORT_COLUMNS = [
  'id', 'artist', 'title', 'bpm_before', 'bpm_after', 'head_bpm', 'grid_bpm', 'grid_vs_head', 'tempo_ref', 'coverage', 'steady_share',
  'applied_before', 'applied_after', 'outcome', 'tempo_rule', 'held', 'tempo_word_before', 'tempo_word_after', 'bars_rule',
  'kick_group', 'kick_verdict', 'kick_shift', 'kick_entries', 'kick_why',
] as const;
type ReportRow = Record<(typeof REPORT_COLUMNS)[number], string | number | null>;

function csv(rows: readonly ReportRow[]): string {
  const cell = (v: unknown) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [REPORT_COLUMNS.join(','), ...rows.map((r) => REPORT_COLUMNS.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}

const r2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const tempoWord = (bpm: number | null) => soundWords({ bpm }).measured.find((w) => w.endsWith(' tempo')) ?? '';

// The outcome label: the same names dry and written, `would ` before a dry one.
function outcomeOf(decision: GridDecision, wasApplied: boolean, dryRun: boolean, written?: db.GridApplyOutcome): string {
  if (written === 'tempo') return 'applied tempo only';
  if (written && written !== 'applied') return written;
  const label = decision.bpm
    ? (decision.bars ? 'apply bpm + bars' : 'apply bpm')
    : decision.tempoOnly ? 'apply tempo only' : (wasApplied ? 'restore' : 'hold');
  if (dryRun) return `would ${label}`;
  return label === 'apply bpm + bars' ? 'applied bpm + bars' : 'applied bpm';
}

type TrackFacts = NonNullable<ReturnType<typeof db.gridApplyTrackFacts>>;
const trackFacts = db.gridApplyTrackFacts;

// The kick case's verdict for one grid (header): what to store, and the
// report's reading. `label` is the summary's tally key (null: outside the
// case).
export interface KickOutcome {
  label: string | null;
  stored: { shift: number | null; verdict: KickVerdict; at: string } | null;
  group: string;
  entries: string;
  why: string;
}

export function kickOutcomeOf(id: string, g: TrackGrid, head: number | null): KickOutcome {
  const none: KickOutcome = { label: null, stored: null, group: '', entries: '', why: '' };
  const k = gridDecision(g, head, gridPolicyOptions()).kick;
  if (!k) return none;
  const at = g.measuredAt;
  const keep = (label: string, why: string): KickOutcome => ({
    label, group: k.group, entries: '', why,
    stored: k.verdict ? { shift: k.shift, verdict: k.verdict, at } : null,
  });
  let st: ReturnType<typeof db.getStructure> = null;
  try { st = db.getStructure(id); } catch { st = null; }
  const ok = st?.status === 'ok' && !!st.bars;
  if (k.group === 'two-beat') {
    if (!ok || st!.gridAt !== at) return keep('2-beat awaiting structure', 'no structure on the trusted line');
    const v = resolveBarPhase(st!.bars, 'two-beat');
    const off = v.shift === 2;
    return {
      label: off ? '2-beat two-beats-off' : '2-beat kept', group: k.group, entries: formatScores(v.scores), why: v.why,
      stored: { shift: null, verdict: off ? 'two-beats-off' : 'kept', at },
    };
  }
  if (k.verdict === 'unconfirmed') return keep('unconfirmed', 'the moved line was not confirmed');
  // A move the policy no longer trusts (a one-beat move stored before
  // structure-bar-phase-policy held them): held on this measurement, like any other.
  if (k.verdict === 'accepted' && k.shift == null && g.kickShift != null && !trustedShift(g.kickShift)) {
    return {
      label: 'held', group: k.group, entries: '', why: `a one-beat move (+${g.kickShift}) is not trusted`,
      stored: { shift: null, verdict: 'held', at },
    };
  }
  if (ok && st!.gridAt === kickLineKey(at, 0)) {
    const v = resolveBarPhase(st!.bars, k.group);
    return {
      label: v.shift == null ? 'held' : v.shift === 0 ? 'confirmed' : `moved +${v.shift}`,
      group: k.group, entries: formatScores(v.scores), why: v.why,
      stored: v.shift == null ? { shift: null, verdict: 'held', at } : { shift: v.shift, verdict: 'accepted', at },
    };
  }
  if (ok && k.verdict === 'accepted' && k.shift && st!.gridAt === kickLineKey(at, k.shift)) {
    // The second pass: the structure re-measured on the moved line.
    const v = resolveBarPhase(st!.bars, k.group);
    const confirmed = v.shift === 0;
    return {
      label: confirmed ? `moved +${k.shift}, confirmed` : 'unconfirmed',
      group: k.group, entries: formatScores(v.scores),
      why: confirmed ? 'the kicks confirm the moved line' : `on the moved line: ${v.why}`,
      stored: confirmed ? { shift: k.shift, verdict: 'accepted', at } : { shift: null, verdict: 'unconfirmed', at },
    };
  }
  if (k.verdict === 'accepted' && k.shift) return keep(`moved +${k.shift}, awaiting structure`, 'the moved line is not measured yet');
  return keep('awaiting structure', 'no provisional structure yet');
}

const sameStored = (g: TrackGrid, s: KickOutcome['stored']) =>
  s != null && g.kickShift === s.shift && g.kickVerdict === s.verdict && g.kickAt === s.at;

function applyOne(id: string, dryRun: boolean, wantRow: boolean, tempoRefs: db.TempoReferenceIndex): {
  outcome: string; refined: boolean; mainSegment: boolean; kick: string | null; row: ReportRow | null;
} {
  let g: TrackGrid | null = db.getGrid(id);
  const before = trackFacts(id);
  if (!g || g.status !== 'ok') {
    const outcome = 'no grid';
    return { outcome, refined: false, mainSegment: false, kick: null, row: wantRow ? emptyRow(id, before, outcome) : null };
  }
  const head = headTempoOf(g, before?.bpm ?? null);
  // The kick case first (header): its verdict decides the bars written below.
  const kick = kickOutcomeOf(id, g, head);
  if (kick.stored && !sameStored(g, kick.stored)) {
    if (dryRun) g = { ...g, kickShift: kick.stored.shift, kickVerdict: kick.stored.verdict, kickAt: kick.stored.at };
    else {
      db.setGridKick(db.requireDb(), id, kick.stored);
      g = db.getGrid(id)!;
    }
  }
  // Another version of the song (tempo-reference-policy.ts), as the write
  // below gathers it: in memory for the decision and the report, stored by
  // applyGridToTrack when written.
  const tempoRef = db.tempoReferenceFor(db.requireDb(), id, tempoRefs);
  g = { ...g, tempoRefBpm: tempoRef, tempoRefAt: tempoRef == null ? null : g.measuredAt };
  const decision = gridDecision(g, head, gridPolicyOptions());
  const wasApplied = db.headKept(g.applied);
  let outcome: string;
  let after: { bpm: number | null; applied: number };
  if (dryRun) {
    outcome = outcomeOf(decision, wasApplied, true);
    after = decision.bpm
      ? { bpm: g.bpm, applied: 1 }
      : decision.tempoOnly
        ? { bpm: g.bpm, applied: 2 }
        : { bpm: wasApplied ? g.headBpm : before?.bpm ?? null, applied: 0 };
  } else {
    const written = db.applyGridToTrack(id, { force: true, tempoRefs });
    // The structure facet's no-bars reading follows the switches: re-derived.
    db.syncTrackFacets(id);
    outcome = outcomeOf(decision, wasApplied, false, written);
    after = { bpm: trackFacts(id)?.bpm ?? null, applied: db.getGrid(id)?.applied ?? 0 };
  }
  const row: ReportRow | null = wantRow ? {
    id,
    artist: before?.artist ?? '',
    title: before?.title ?? '',
    bpm_before: before?.bpm ?? null,
    bpm_after: after.bpm,
    head_bpm: head,
    grid_bpm: g.bpm,
    grid_vs_head: g.bpm != null ? r2(headRatio(g.bpm, head)) : null,
    tempo_ref: tempoRef,
    coverage: g.coverage,
    steady_share: r2(decision.steadyShare),
    applied_before: g.applied,
    applied_after: after.applied,
    outcome,
    tempo_rule: decision.bpm ? (decision.refined ? 'refine' : 'coverage') : decision.tempoOnly ? 'beat this tempo only' : '',
    held: decision.held.join('; '),
    tempo_word_before: tempoWord(before?.bpm ?? null),
    tempo_word_after: tempoWord(after.bpm),
    bars_rule: decision.bars ? (decision.kick?.shift != null ? 'kicks' : decision.mainSegment ? 'main-segment' : 'coverage') : '',
    kick_group: kick.group,
    kick_verdict: kick.stored?.verdict ?? '',
    kick_shift: kick.stored?.shift ?? null,
    kick_entries: kick.entries,
    kick_why: kick.why,
  } : null;
  return { outcome, refined: decision.bpm && decision.refined, mainSegment: decision.mainSegment, kick: kick.label, row };
}

function emptyRow(id: string, t: TrackFacts | null, outcome: string): ReportRow {
  const row = Object.fromEntries(REPORT_COLUMNS.map((c) => [c, null])) as ReportRow;
  return {
    ...row, id, artist: t?.artist ?? '', title: t?.title ?? '', bpm_before: t?.bpm ?? null, bpm_after: t?.bpm ?? null,
    outcome, tempo_word_before: tempoWord(t?.bpm ?? null), tempo_word_after: tempoWord(t?.bpm ?? null),
  };
}

// The run itself, on an open library. Returns the counts and the summary
// line (also printed by the CLI).
export function runGridApply(opts: GridApplyOptions): { counts: Record<string, number>; summary: string; marked: number | null } {
  const only = opts.idsFile ? readIdsFile(opts.idsFile) : null;
  const inScope = (ids: string[]) => (only ? ids.filter((id) => only.includes(id)) : ids);
  const dirtyBefore = db.textVectorDirtyIds().length;
  const counts: Record<string, number> = {};
  const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
  let refined = 0;
  let mainSegment = 0;
  const kicks: Record<string, number> = {};
  const rows: ReportRow[] = [];
  // Every row the head's values are kept for: whole grids and tempo only.
  const headKeptIds = () => inScope([...db.gridIdsApplied(1), ...db.gridIdsApplied(2)]);
  if (opts.reembedMoved) {
    for (const id of headKeptIds()) {
      if (db.markGridMovedVectorIfUnknown(id, opts.dryRun)) bump(opts.dryRun ? 'would mark' : 'marked');
    }
  } else if (opts.revert) {
    for (const id of headKeptIds()) {
      if (opts.dryRun) bump('would restore');
      else {
        bump(db.revertGridOnTrack(id) ? 'restored' : 'unchanged');
        db.syncTrackFacets(id);
      }
    }
  } else {
    // A sample runs every listed id (an unmeasured one reported as such);
    // the whole run, every measured grid.
    // The versions' references, gathered once for the run (the library as it
    // stood when the run started).
    const tempoRefs = db.tempoReferenceIndex(db.requireDb());
    for (const id of only ?? db.measuredGridIds()) {
      const r = applyOne(id, opts.dryRun, !!opts.reportPath, tempoRefs);
      bump(r.outcome);
      if (r.refined) refined += 1;
      if (r.mainSegment) mainSegment += 1;
      if (r.kick) kicks[r.kick] = (kicks[r.kick] ?? 0) + 1;
      if (r.row) rows.push(r.row);
    }
  }
  if (opts.reportPath) writeFileSync(opts.reportPath, csv(rows));
  const mode = opts.reembedMoved ? 'reembed-moved' : opts.revert ? 'revert' : 'apply';
  const tally = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing to do';
  const summary = `[grid-apply] ${mode}${only ? ` (${only.length} listed ids)` : ''}${opts.dryRun ? ' (dry run, nothing written)' : ''}: ${tally}` +
    (mode === 'apply' ? `; tempo passed by the 10 % refinement ${refined}` : '') +
    (mode === 'apply' && gridPolicyOptions().barsOnMainSegment ? `; bars on the main segment ${mainSegment}` : '') +
    (mode === 'apply' && gridPolicyOptions().barsFromKicks ? `; bars from kicks: ${kickTally(kicks)}` : '');
  const marked = opts.dryRun ? null : db.textVectorDirtyIds().length - dirtyBefore;
  return { counts, summary, marked };
}

// The kick case's tally, in a fixed order, moves summed.
export function kickTally(k: Record<string, number>): string {
  const n = (re: RegExp) => Object.entries(k).filter(([key]) => re.test(key)).reduce((s, [, v]) => s + v, 0);
  const parts = [
    `confirmed ${n(/^confirmed$/)}`,
    `moved ${n(/^moved \+\d$/)}`,
    `moved and confirmed ${n(/^moved \+\d, confirmed$/)}`,
    `moved awaiting re-measure ${n(/^moved \+\d, awaiting/)}`,
    `held ${n(/^held$/)}`,
    `unconfirmed ${n(/^unconfirmed$/)}`,
    `awaiting structure ${n(/^awaiting structure$/)}`,
    `2-beat bars held ${n(/^2-beat two-beats-off$/)} of ${n(/^2-beat (two-beats-off|kept)$/)} checked`,
  ];
  return parts.join(', ');
}

async function main() {
  const opts = parseGridApplyArgs(process.argv.slice(2));
  // The station's grid policy switches (grid-policy-options.ts).
  await settings.load();
  console.log(`[grid-apply] bars on the main segment: ${gridPolicyOptions().barsOnMainSegment ? 'on' : 'off'} (audio.barsOnMainSegment)`);
  console.log(`[grid-apply] bars from kicks: ${gridPolicyOptions().barsFromKicks ? 'on' : 'off'} (audio.barsFromKicks)`);
  console.log(`[grid-apply] Beat This tempo for held grids: ${gridPolicyOptions().beatThisTempo ? 'on' : 'off'} (audio.beatThisTempo)`);
  await db.open({ embeddingDim: embeddings.resolveEmbeddingDim(), adoptStoredDim: true });
  try {
    const { summary, marked } = runGridApply(opts);
    console.log(summary);
    if (opts.reportPath) console.log(`[grid-apply] report: ${opts.reportPath}`);
    if (marked != null) {
      console.log(`[grid-apply] text vectors newly marked for re-embedding: ${marked} (the next tagging run rebuilds them)`);
    }
  } finally {
    db.close();
  }
}

if (process.argv[1]?.endsWith('grid-apply-cli.ts')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
