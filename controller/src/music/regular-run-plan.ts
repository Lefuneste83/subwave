// What a regular run (the tagger, Analyze audio: no --facets) measures, decided
// from the facet table like the CLI planner, so a GUI run converges to the same
// end state as `npm run analyze -- --facets … --where needs` (B24). Pure; the
// caller loads the state. Pinned by scripts/regular-run-plan.test.ts, and end to end in tail-placement.test.ts.
//
// Two lanes, in this order (analyze.ts runPlannedRegularPass):
//  1. the whole-file ffmpeg lane (loudness v2 + edges, `wholeFileBackfillPlan`)
//     for the tracks lane 2 is about to read with head or tail due
//     (`leadIds`): their tail is then placed from fresh edges on its one read;
//  2. the model lane, this plan: head, tail, and the opt-in CLAP / vocal,
//     where needs. Loudness and edges never ride it: in the facet
//     protocol `loudness` IS the whole-file measurement, so it belongs to lane 1
//     (wide, no Python models), never to the model pool.
// Then, only while a show has Hot Mix on (track-grid-run-policy.ts), the
// opt-in beat grid and the structure, each its own `where needs` plan over the
// library, the tracks lane 2 just read first: the grid, then the structure
// planned from the state AFTER the grid step wrote, since a structure is
// measured on the grid stored when it is planned (a new track has none
// before). Without Hot Mix neither is planned. Then the rest of lane 1 (the
// library outside lane 2), as before.
//
// Differences from the legacy widenings it replaces (needsAnalysisIds,
// unanalysedAudioIds, needsVocalIds):
//  - an outdated tail (an older version, an end-of-file window, a capped
//    download) is planned again, as the CLI's `needs` does, but only once the
//    edges can place it (`placeTail`); without edges a re-read would give the
//    same window, due again, on every run.
// The grid and structure never ride this plan (regularRunFacets): they are
// planned by analyze.ts's own steps, on the analyzer's positive answer.
// Only used where the whole-file lane is on and the analyzer speaks the facet
// protocol (both fork-side). Every other station keeps the legacy pass,
// byte-identical.

import { planAcoustics, type AcousticsPlan, type FacetPlanCount, type PlanCapabilities, type TrackFacets } from './acoustics-plan.js';
import type { Facet } from './library-db/facets.js';

export interface RegularRunWants {
  clap: boolean;
  vocal: boolean;
}

/** The model lane's facets for this run, dependency order (head before tail). */
export function regularRunFacets(w: RegularRunWants): Facet[] {
  return [
    'head', 'tail',
    ...(w.clap ? (['clap'] as const) : []),
    ...(w.vocal ? (['vocal'] as const) : []),
  ];
}

/**
 * The tracks the model lane will read with head or tail due: lane 1 measures
 * their edges first. Not limited by placeTail (a stored tail lacking edges is
 * exactly what lane 1 is for).
 */
export function leadIds(ids: readonly string[], state: ReadonlyMap<string, TrackFacets>): string[] {
  return planAcoustics({
    ids, facets: ['head', 'tail'], where: { kind: 'needs' }, state,
    capabilities: { clap: null, demucs: null, tailVocal: null },
  }).items.map(i => i.id);
}

export interface RegularRunInput {
  ids: readonly string[];
  state: ReadonlyMap<string, TrackFacets>;
  wants: RegularRunWants;
  capabilities: PlanCapabilities;
  limit?: number;
}

/** The regular run's plan, capped at the run's limit. */
export function planRegularRun(input: RegularRunInput): AcousticsPlan {
  const base = planAcoustics({
    ids: input.ids,
    facets: regularRunFacets(input.wants),
    where: { kind: 'needs' },
    state: input.state,
    capabilities: input.capabilities,
    placeTail: true,
  });
  const limit = input.limit && input.limit > 0 ? Math.floor(input.limit) : Infinity;
  const items = base.items.slice(0, limit);

  // Recount what was actually planned; the rest was left by the limit.
  const byFacet: FacetPlanCount[] = base.byFacet.map(c => ({ ...c, skipped: { ...c.skipped }, planned: 0 }));
  const count = new Map(byFacet.map(c => [c.facet, c] as const));
  for (const i of items) for (const f of i.facets) count.get(f)!.planned += 1;
  for (const i of base.items.slice(items.length)) {
    for (const f of i.facets) {
      const c = count.get(f)!;
      c.skipped.limit = (c.skipped.limit ?? 0) + 1;
    }
  }
  return { ...base, items, byFacet };
}
