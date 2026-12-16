// The grid policy's operator switches as this process holds them
// (grid-policy.ts GridPolicyOptions: `audio.barsOnMainSegment`,
// `audio.barsFromKicks` and `audio.beatThisTempo`).
// grid-policy.ts stays pure and takes them as an argument; this is where its
// callers read them. settings.ts publishes them on every load and update
// (onCacheChange), so a POST /settings flip reaches the live controller at
// once, and a CLI that loads the settings (grid-apply, analyze) runs with the
// station's own. A process that never loads them runs with every switch off,
// the decision before the switches existed: the safe direction.
//
// A leaf module on purpose: library-db reads it, and must not import the
// settings barrel.

import type { GridPolicyOptions } from './grid-policy.js';

const OFF: Required<GridPolicyOptions> = Object.freeze({ barsOnMainSegment: false, barsFromKicks: false, beatThisTempo: false });
let current: Required<GridPolicyOptions> = OFF;

export function gridPolicyOptions(): Required<GridPolicyOptions> {
  return current;
}

export function setGridPolicyOptions(next: GridPolicyOptions | null | undefined): void {
  current = Object.freeze({
    barsOnMainSegment: next?.barsOnMainSegment === true, barsFromKicks: next?.barsFromKicks === true,
    beatThisTempo: next?.beatThisTempo === true,
  });
}

// A cache key for anything counted under the switches (transition readiness).
export function gridPolicyKey(): string {
  return (current.barsOnMainSegment ? 'bars-main-segment' : 'bars-coverage') + (current.barsFromKicks ? '+kicks' : '') +
    (current.beatThisTempo ? '+bt-tempo' : '');
}
