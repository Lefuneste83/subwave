// Which beat starts the bar, read from where the kick comes back (bars study
// P2 + P4, with the P6 safety check; behind `audio.barsFromKicks`, off by
// default). Pure: it reads a measured structure's kicks and answers; the grid
// policy (grid-policy.ts, the kick case) and `npm run grid-apply` act on it.
//
// The yardstick. Take every place the kick comes back after a break: at least
// ENTRY_SIDE_BARS bars with at most one kick, a transition bar, then at least
// ENTRY_SIDE_BARS bars of four kicks. On the right bar line the transition bar
// holds four kicks (a clean entry). On a line two beats off it holds exactly
// two (a straddle); one beat off, three. A transition bar of 0 or 1 is the same
// clean entry seen one bar early, so only 2, 3 and 4 are counted. Exits mirror
// this but are noisy (producers drop the kick for the last two beats of a
// phrase), so only entries are read. On the stored structures of trusted
// tracks this flags 0.8 % of the best lines (agreement >= 0.95) and rises with
// every step down in confidence; it matched all 28 bar lines the operator
// judged by ear (docs/internals/music.md, Bars from the kicks).
//
// A phase is a bar line moved by k beats (0..3) from the line the structure
// was measured on. Its score is its clean entries, straddles and one-beat
// entries. Bar counts alone cannot tell the right line from one a beat LATE:
// on the late line the kick's first beat is the last beat of the bar before,
// which then counts one kick (still "quiet"), and the transition bar four.
// With the per-beat masks that case is told apart: a transition bar of four
// whose previous bar ends on a kick is a one-beat entry, not a clean one. The structure's `beatKicks` (per bar, a 4-bit mask of the beats
// carrying a < 150 Hz hit, beat 0 = bit 0) let every phase be scored from one
// measurement: the bars of phase k are the beats regrouped from beat k of each
// run (the last bar of a run is left out, it has no next bar in the run to
// borrow from). A structure measured before the worker sent the masks has only
// the per-bar counts: then phase 0 scores from them and phase 2's clean entries
// are phase 0's straddles (and its straddles phase 0's clean ones), which is
// exactly the calibrated yardstick; a one-beat move cannot be told from the
// counts (a line one beat late reads clean on them), so a four-phase question
// is not answered without the masks.
//
// The rule. A phase wins when it has >= MIN_CLEAN clean entries, at least
// MARGIN times every other competing phase's clean entries, and at least
// MARGIN times its own straddles plus one-beat entries. Otherwise nothing is
// decided (held). Who competes:
//   - 'halfbar' (G3: the model's downbeats split between beat 1 and beat 3,
//     no clear drop to place the line): the line as stored and two beats on;
//   - 'phase' (G2: downbeat agreement under the gate, no trusted half-bar):
//     all four;
//   - 'two-beat' (P6: a trusted grid read with 2-beat bars, whose structure
//     counts four-beat bars from an arbitrary one of its downbeats): the line
//     as stored and two beats on, asked only to HOLD the bars when two beats
//     on wins; it never moves a line.
//
// A one-beat move is never trusted (TRUSTED_SHIFTS). The kicks may still pick
// a line one beat from the stored one, but that verdict holds the bars rather
// than moving them: in the operator's blind test the two-beat moves were heard
// right 10/10 and the one-beat moves only 8/10, with a third the audio check
// caught one beat off (8 Dec 2026), and a phrase mix one beat off is worse than
// the plain beat mix a held track gets. `trustedShift` is the one place this is
// decided: grid-policy reads it too, so a one-beat move stored before the rule
// is refused at once, before grid-apply rewrites its verdict.

import type { StructureBars, StructureRun } from './library-db/structure.js';

export const BAR_PHASE_RULE = {
  entrySideBars: 4,  // quiet bars before, full bars after the transition bar
  quietMaxKicks: 1,
  fullKicks: 4,
  minClean: 2,
  margin: 2,
} as const;

// The moves a kick verdict may make: confirm the line, or move it two beats.
export const TRUSTED_SHIFTS: readonly number[] = [0, 2];
export const trustedShift = (shift: number | null | undefined): boolean =>
  shift != null && TRUSTED_SHIFTS.includes(shift);

export type KickGroup = 'halfbar' | 'phase' | 'two-beat';

// The phases each group lets compete (header).
export const COMPETING: Record<KickGroup, readonly number[]> = {
  halfbar: [0, 2],
  phase: [0, 1, 2, 3],
  'two-beat': [0, 2],
};

export interface PhaseScore {
  phase: number;
  clean: number;      // transition bar of 4
  straddle: number;   // of 2: the line two beats off
  oneBeat: number;    // of 3: one beat off
}

export interface BarPhaseVerdict {
  // The winning phase (beats to move the line by), or null: held.
  shift: number | null;
  scores: PhaseScore[];
  // Whether the scores came from the per-beat masks or the per-bar counts.
  source: 'beats' | 'bars' | null;
  why: string;
}

// The kick counts of every transition bar (2, 3 or 4) of the entries in a
// per-bar kick list (header, the yardstick). With the bars' masks, a
// transition bar of four whose previous bar ends on a kick (bit 3) is the line
// a beat late: LATE_ENTRY.
export const LATE_ENTRY = -1;
export function entryTransitions(kicks: readonly number[], masks?: readonly number[]): number[] {
  const { entrySideBars: n, quietMaxKicks, fullKicks } = BAR_PHASE_RULE;
  const out: number[] = [];
  const all = (a: number, b: number, ok: (v: number) => boolean) => {
    for (let j = a; j <= b; j++) if (j < 0 || j >= kicks.length || !ok(kicks[j])) return false;
    return true;
  };
  for (let i = n; i < kicks.length - n; i++) {
    if (all(i - n, i - 1, (v) => v <= quietMaxKicks) && all(i + 1, i + n, (v) => v >= fullKicks)) {
      const t = Math.min(fullKicks, kicks[i]);
      if (t === fullKicks && masks && (masks[i - 1] & 8)) out.push(LATE_ENTRY);
      else if (t >= 2) out.push(t);
    }
  }
  return out;
}

const popcount4 = (m: number) => ((m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1));

// The per-bar masks of phase k (header): the beats regrouped from beat k of
// each run, concatenated over the runs.
export function phaseBarMasks(beatKicks: readonly number[], runs: readonly StructureRun[], k: number): number[] {
  const out: number[] = [];
  let at = 0;
  for (const [, , count] of runs) {
    const masks = beatKicks.slice(at, at + count);
    at += count;
    if (k === 0) {
      out.push(...masks);
      continue;
    }
    for (let j = 0; j + 1 < masks.length; j++) {
      // Beats k..3 of bar j, then beats 0..k-1 of bar j+1.
      out.push((masks[j] >> k) | ((masks[j + 1] & ((1 << k) - 1)) << (4 - k)));
    }
  }
  return out;
}

// Their kick counts.
export function phaseBarKicks(beatKicks: readonly number[], runs: readonly StructureRun[], k: number): number[] {
  return phaseBarMasks(beatKicks, runs, k).map(popcount4);
}

function scoreOf(phase: number, transitions: readonly number[]): PhaseScore {
  let clean = 0;
  let straddle = 0;
  let oneBeat = 0;
  for (const t of transitions) {
    if (t === 4) clean += 1;
    else if (t === 3 || t === LATE_ENTRY) oneBeat += 1;
    else if (t === 2) straddle += 1;
  }
  return { phase, clean, straddle, oneBeat };
}

// Usable per-beat masks: one per bar, each 0..15.
function masksOf(bars: Pick<StructureBars, 'kicks'> & { beatKicks?: readonly number[] | null }): readonly number[] | null {
  const m = bars.beatKicks;
  if (!Array.isArray(m) || m.length !== bars.kicks.length) return null;
  return m.every((v) => Number.isInteger(v) && v >= 0 && v <= 15) ? m : null;
}

// Every competing phase's score, from the masks when the structure has them,
// else from the per-bar counts (phases 0 and 2 only; null for a group that
// needs the others).
export function scorePhases(
  bars: Pick<StructureBars, 'kicks' | 'runs'> & { beatKicks?: readonly number[] | null },
  group: KickGroup,
): { scores: PhaseScore[]; source: 'beats' | 'bars' } | null {
  const phases = COMPETING[group];
  const masks = masksOf(bars);
  if (masks) {
    return {
      scores: phases.map((k) => {
        const m = phaseBarMasks(masks, bars.runs, k);
        return scoreOf(k, entryTransitions(m.map(popcount4), m));
      }),
      source: 'beats',
    };
  }
  if (phases.some((k) => k !== 0 && k !== 2)) return null;
  const s0 = scoreOf(0, entryTransitions(bars.kicks));
  const s2: PhaseScore = { phase: 2, clean: s0.straddle, straddle: s0.clean, oneBeat: s0.oneBeat };
  return { scores: phases.map((k) => (k === 0 ? s0 : s2)), source: 'bars' };
}

// The winning phase of a set of scores (header, the rule), or null.
export function winningPhase(scores: readonly PhaseScore[]): number | null {
  const { minClean, margin } = BAR_PHASE_RULE;
  for (const s of scores) {
    if (s.clean < minClean) continue;
    if (s.clean < margin * (s.straddle + s.oneBeat)) continue;
    if (scores.some((o) => o.phase !== s.phase && s.clean < margin * o.clean)) continue;
    return s.phase;
  }
  return null;
}

// The bar line the kicks choose for a structure measured on a grid of `group`
// (header). `shift` is relative to the line the structure was measured on.
export function resolveBarPhase(
  bars: (Pick<StructureBars, 'kicks' | 'runs'> & { beatKicks?: readonly number[] | null }) | null | undefined,
  group: KickGroup,
): BarPhaseVerdict {
  if (!bars || !bars.kicks.length) return { shift: null, scores: [], source: null, why: 'no structure' };
  const scored = scorePhases(bars, group);
  if (!scored) return { shift: null, scores: [], source: null, why: 'no per-beat kicks (structure measured before the worker sent them)' };
  const won = winningPhase(scored.scores);
  const total = scored.scores.reduce((n, s) => n + s.clean + s.straddle + s.oneBeat, 0);
  if (won != null && !trustedShift(won)) {
    return { shift: null, scores: scored.scores, source: scored.source,
      why: `the kicks put the line one beat ${won === 1 ? 'later' : 'earlier'}: a one-beat move is not trusted` };
  }
  const why = won != null
    ? (won === 0 ? 'the kicks confirm the line' : `the kicks put the line ${won} beats later`)
    : total === 0 ? 'no kick entry' : 'the kick entries do not agree on one line';
  return { shift: won, scores: scored.scores, source: scored.source, why };
}

// The scores as one short report cell: `+0 c3 s0 o1 | +2 c0 s3 o1`.
export function formatScores(scores: readonly PhaseScore[]): string {
  return scores.map((s) => `+${s.phase} c${s.clean} s${s.straddle} o${s.oneBeat}`).join(' | ');
}
