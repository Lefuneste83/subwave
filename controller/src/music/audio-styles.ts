// The glue between the audio styles' pure policy (audio-styles-policy.ts) and
// the station: the operator's switch and whether Discogs tags are on, read
// from the settings, and the policy applied over the library's rows for a
// planner pass. Every caller that plans or asks for audio styles (the tagging
// run's step, `npm run analyze -- --facets styles`, Retag, the facet counts)
// goes through here, so they all decide the same way.

import * as settings from '../settings.js';
import * as db from './library-db.js';
import { discogsTagsEnabled } from './discogs-tags.js';
import { audioStylesFallback, type AudioStylesContext, type AudioStylesSkip } from './audio-styles-policy.js';

function enrichCfg(): Record<string, unknown> {
  try {
    return ((settings.get() as any)?.embedding?.enrichment ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// The operator's opt-in (embedding.enrichment.audioStyles, off by default):
// a tagging run guesses styles for the tracks the policy selects, and Retag
// does for its track. An explicit `--facets styles` run is the operator's
// own and does not need it.
export function audioStylesOn(): boolean {
  return enrichCfg().audioStyles === true;
}

// What the policy needs from the settings: whether Discogs tags are on with a
// usable token (then a track waits for its album's Discogs answer).
export function audioStylesContext(): AudioStylesContext {
  return { discogsOn: discogsTagsEnabled(enrichCfg()) };
}

// The policy over every track, for a planner pass (acoustics-plan.ts
// `audioStylesSkip`): null = guess this track's styles, else why not.
export function audioStylesSkipFor(ctx: AudioStylesContext = audioStylesContext()): (id: string) => AudioStylesSkip | null {
  const skip = new Map<string, AudioStylesSkip>();
  for (const r of db.audioStylesPolicyRows()) {
    const v = audioStylesFallback(r, ctx);
    if (!v.wanted) skip.set(r.id, v.why);
  }
  return (id) => skip.get(id) ?? null;
}

// The same decision for one track (Retag).
export function audioStylesWantedFor(t: db.TrackRecord, ctx: AudioStylesContext = audioStylesContext()): boolean {
  return audioStylesFallback(t, ctx).wanted;
}
