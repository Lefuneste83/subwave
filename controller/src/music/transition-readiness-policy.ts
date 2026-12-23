// Transition readiness (Settings → Beat grids → Hot Mix transitions): which Hot
// Mix transition each track can take at best, overall and per Hot Mix show.
// Pure: one track's Hot Mix side and bar structure in, its tier (and why it is
// not in a better one) out; the pass that reads every track is
// music/transition-readiness.ts.
//
// The operator asked for it because a phrase-analysis percentage said nothing
// about what airs. So the tiers are what the seam planner and the picker do
// with a track, asked of the modules that decide it, never restated here:
//   phrase  the seam can sit on its phrases: trusted tempo and bars, and a
//           structure measured on that very bar line (bar-structure.ts) with a
//           full section it can leave or enter on a phrase at best
//           (phrase-mix-policy.ts canExitOnPhrase, canEnterOnPhrase: the
//           window's own guards). Only a show with its phrase mix on uses it.
//   beat    synced on the bar, not phrase-placed: trusted tempo and bars, and
//           at least one segment the seam planner trusts (hot-mix-seam.ts
//           trustedSegments).
//   safe    a Hot Mix tempo, but the planner refuses every seam with it (bars
//           held, or no trusted segment) and the safe transition airs.
//   out     no Hot Mix tempo (hot-mix-side.ts): never picked by a Hot Mix
//           show; it airs only in other shows.
// A seam needs both sides: a phrase mix takes two phrase tracks, so a tier is
// the best case for the track, not a promise for each of its seams.

import { withinCurveReach } from './hot-mix-policy.js';
import type { HotMixConfig } from '../schemas/show.js';
import { trustedSegments } from './hot-mix-seam.js';
import { canEnterOnPhrase, canExitOnPhrase } from './phrase-mix-policy.js';
import { rawFullBars, structurePoints } from './structure-policy.js';
import { FITTED_GRID_TRUST, halfbarTrusted } from './fitted-grid-policy.js';
import { MIN_BEATS_PER_BAR, hotMixSideOf } from './hot-mix-side.js';
import type { FittedGridResult } from './fitted-grid.js';
import type { BarStructure } from '../schemas/beat-grid.js';
import type { TransitionPartId, TransitionTierId } from '../schemas/transition-readiness.js';

export const TRANSITION_TIERS: readonly TransitionTierId[] = ['phrase', 'beat', 'safe', 'out'];

// The structure stored for a track, judged against the line its side stands on.
export type ReadinessStructure =
  | { state: 'none' }
  | { state: 'other-line' }
  | { state: 'failed' }
  | { state: 'unmeasurable'; reason: string | null }
  | { state: 'ok'; bars: BarStructure };

export interface ReadinessFacts {
  headBpm: number | null;             // tracks.bpm
  // Whether a whole-track grid of this recording is stored: absent, or stored
  // and settled as without a usable beat ('sparse').
  grid: 'none' | 'sparse' | 'ready';
  fit: FittedGridResult | null;       // its fit, for a ready one
  // Read only for a track with trusted bars.
  structure: () => ReadinessStructure;
}

export interface Readiness {
  tier: TransitionTierId;
  part: TransitionPartId;
  // The analyzer's own word for an unmeasurable structure.
  reason?: string | null;
  // The tempo a Hot Mix show judges it on (null in `out`).
  mixBpm: number | null;
}

export function readinessOf(f: ReadinessFacts): Readiness {
  if (f.grid !== 'ready' || !f.fit) return { tier: 'out', part: f.grid === 'sparse' ? 'grid-unmeasurable' : 'no-grid', mixBpm: null };
  if (!f.fit.ok) return { tier: 'out', part: f.fit.reason === 'unreadable' ? 'grid-failed' : 'grid-unmeasurable', mixBpm: null };
  const side = hotMixSideOf(f.fit, f.headBpm);
  if (!side.ok) return { tier: 'out', part: 'grid-held', mixBpm: null };
  const g = f.fit.grid;
  const mixBpm = side.side.bpm ?? null;
  if (!side.bars) {
    const half = g.downbeatHalfbar;
    const part: TransitionPartId = g.beatsPerBar != null && g.beatsPerBar < MIN_BEATS_PER_BAR ? 'bars-not-four'
      : half != null && half >= FITTED_GRID_TRUST.minHalfbar && !halfbarTrusted(g) ? 'bars-half-bar' : 'bars-held';
    return { tier: 'safe', part, mixBpm };
  }
  if (!trustedSegments(side.side).length) return { tier: 'safe', part: 'no-trusted-bars', mixBpm };
  const st = f.structure();
  if (st.state === 'none') return { tier: 'beat', part: 'structure-not-measured', mixBpm };
  if (st.state === 'other-line') return { tier: 'beat', part: 'structure-older-grid', mixBpm };
  if (st.state === 'failed') return { tier: 'beat', part: 'structure-failed', mixBpm };
  if (st.state === 'unmeasurable') return { tier: 'beat', part: 'structure-unmeasurable', reason: st.reason, mixBpm };
  const points = structurePoints(st.bars);
  if (points.lastHardKick == null || points.fullSectionStart == null) return { tier: 'beat', part: 'no-full-section', mixBpm };
  const exits = canExitOnPhrase(points, st.bars.runs, rawFullBars(st.bars));
  const enters = canEnterOnPhrase(points, st.bars.runs);
  if (exits) return { tier: 'phrase', part: enters ? 'phrase-both' : 'phrase-out-only', mixBpm };
  if (enters) return { tier: 'phrase', part: 'phrase-in-only', mixBpm };
  return { tier: 'beat', part: 'no-phrase-side', mixBpm };
}

// ── Show columns ────────────────────────────────────────────────────────────

// Whether a Hot Mix tempo can ever be picked by this show: inside the step
// around its curve's lowest-to-highest tempo, octave-safe (the show editor's
// own count, hot-mix-policy.ts withinCurveReach). A show without a curve
// anchors each pick on the track before it, so every known tempo can be
// reached.
export function inShowReach(bpm: number | null, hm: HotMixConfig): boolean {
  if (bpm == null) return false;
  return hm.curve.length ? withinCurveReach(bpm, hm) : true;
}

// ── Tallies ─────────────────────────────────────────────────────────────────

export interface PartTally { part: TransitionPartId; reason: string | null; tracks: number }
export interface TierTally { tier: TransitionTierId; tracks: number; stems: number; parts: PartTally[] }

export interface ShowTally {
  id: string;
  name: string;
  hm: HotMixConfig;
  tiers: Record<Exclude<TransitionTierId, 'out'>, number>;
  // `out` tracks whose STORED tempo (untrusted) falls in reach: what a grid
  // run might bring in, never what the show can pick today.
  outByStoredTempo: number;
}

export function emptyShowTiers(): ShowTally['tiers'] {
  return { phrase: 0, beat: 0, safe: 0 };
}

export class ReadinessTally {
  library = 0;
  private tiers = new Map<TransitionTierId, { tracks: number; stems: number; parts: Map<string, PartTally> }>();
  constructor(readonly shows: ShowTally[]) {
    for (const t of TRANSITION_TIERS) this.tiers.set(t, { tracks: 0, stems: 0, parts: new Map() });
  }

  add(r: Readiness, o: { stems: boolean; storedBpm: number | null }): void {
    this.library++;
    const t = this.tiers.get(r.tier)!;
    t.tracks++;
    if (o.stems) t.stems++;
    const key = `${r.part}\u0000${r.reason ?? ''}`;
    const p = t.parts.get(key) ?? { part: r.part, reason: r.reason ?? null, tracks: 0 };
    p.tracks++;
    t.parts.set(key, p);
    for (const s of this.shows) {
      if (r.tier === 'out') {
        if (inShowReach(o.storedBpm != null && o.storedBpm > 0 ? o.storedBpm : null, s.hm)) s.outByStoredTempo++;
      } else if (inShowReach(r.mixBpm, s.hm)) {
        s.tiers[r.tier]++;
      }
    }
  }

  result(): TierTally[] {
    return TRANSITION_TIERS.map((tier) => {
      const t = this.tiers.get(tier)!;
      const parts = [...t.parts.values()].sort((a, b) => b.tracks - a.tracks || a.part.localeCompare(b.part)
        || (a.reason ?? '').localeCompare(b.reason ?? ''));
      return { tier, tracks: t.tracks, stems: t.stems, parts };
    });
  }
}
