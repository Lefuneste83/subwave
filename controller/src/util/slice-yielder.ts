// Long synchronous work in slices: between items, ask `due()`, and when the
// slice is used up, `await now()` lets the event loop run. By elapsed time, not
// by count, so an item that costs a hundred times another does not matter.
//
// Whatever was read before an await may be old after it: the caller checks
// again what must still be true.

import { setImmediate as turn, setTimeout as rest } from 'node:timers/promises';

// Well under the 25 ms a hold may last: a garbage collection of ~20 ms can land
// in the same turn.
export const SLICE_MS = 5;

export interface SliceYielder { due(): boolean; now(): Promise<void> }

export function sliceYielder(sliceMs = SLICE_MS): SliceYielder {
  let from = performance.now();
  return {
    due: () => performance.now() - from >= sliceMs,
    now: async () => {
      await turn();
      from = performance.now();
    },
  };
}

// The counts over the whole library take a minute or more the first time, on
// the one thread the picks also need: a slice each in turn made a pick's tool
// calls half as long again. So while the DJ is picking they rest after every
// slice. A rest, never a wait for the pick to end: whatever waits for a count
// still gets it. `queue.ts` says when a pick runs.
export const PICK_REST_MS = 50;
let picking: () => boolean = () => false;
export function setPickProbe(probe: () => boolean): void { picking = probe; }

export function backgroundYielder(sliceMs = SLICE_MS): SliceYielder {
  let from = performance.now();
  return {
    due: () => performance.now() - from >= sliceMs,
    now: async () => {
      if (picking()) await rest(PICK_REST_MS);
      else await turn();
      from = performance.now();
    },
  };
}
