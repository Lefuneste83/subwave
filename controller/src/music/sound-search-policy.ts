// When the picker offers searchBySound. One decision, read by the tool's gate.
//
// The tool embeds the model's words through the analyzer's CLAP text tower at
// call time, inside the picker's per-tool deadline (PICKER_TOOL_TIMEOUT_MS,
// 10 s; the embed itself gets 8 s). The analyzer releases CLAP after an idle
// window and a multi-worker sidecar serves requests round-robin, so on a
// station where sound searches are rare most of them reach a worker that must
// reload CLAP first, which takes longer than the deadline (about 14 s on a
// measured heavy sidecar). Such a call answers nothing and spends a discovery
// slot, which is what defs.ts forbids for a tool with no backing data: a tool
// that cannot answer is not offered.
//
// So the tool is offered only when nothing says it will miss:
// - the audio index holds vectors (the stored side of the comparison);
// - the backend can embed text at all (false on a lean analyzer);
// - the sidecar does not report its models released (`analyze_models_resident`
//   false: some worker the next request could reach is cold), unless its text
//   worker is up (`analyze_text_ready`), which answers whatever they released;
// - no sound search missed in the last SOUND_SEARCH_MISS_COOLDOWN_MS. This
//   covers backends that report no residency (local worker, older sidecar):
//   a miss there usually leaves the worker loading, so it is warm by the end
//   of the cooldown, and a miss is never repeated pick after pick.
// Unknown readings keep the tool on, as before: the call degrades cleanly.

import * as analyzer from './analyzer.js';

export const SOUND_SEARCH_MISS_COOLDOWN_MS = 10 * 60_000;

export interface SoundSearchReadiness {
  hasAudioEmbeddings: boolean;
  textCapable: boolean | null;
  modelsResident: boolean | null;
  /** The sidecar's always-loaded text worker; absent or null = it has none. */
  textReady?: boolean | null;
  lastMissAt: number | null;
  now: number;
}

export function soundSearchOffered(r: SoundSearchReadiness): boolean {
  if (!r.hasAudioEmbeddings) return false;
  if (r.textCapable === false) return false;
  if (r.modelsResident === false && r.textReady !== true) return false;
  if (r.lastMissAt !== null && r.now - r.lastMissAt < SOUND_SEARCH_MISS_COOLDOWN_MS) return false;
  return true;
}

let lastMissAt: number | null = null;

// The tool reports each outcome: a call that got no query vector starts the
// cooldown, one that got a vector ends it.
export function noteSoundSearchMiss(now: number = Date.now()): void {
  lastMissAt = now;
}

export function noteSoundSearchAnswered(): void {
  lastMissAt = null;
}

export function soundSearchAvailable(hasAudioEmbeddings: boolean, now: number = Date.now()): boolean {
  if (!hasAudioEmbeddings) return false;
  return soundSearchOffered({
    hasAudioEmbeddings,
    textCapable: analyzer.textEmbeddingAvailable(),
    modelsResident: analyzer.modelsResident(now),
    textReady: analyzer.textEmbedReady(now),
    lastMissAt,
    now,
  });
}

/** Test hook. */
export function _resetSoundSearchForTests(): void {
  lastMissAt = null;
}
