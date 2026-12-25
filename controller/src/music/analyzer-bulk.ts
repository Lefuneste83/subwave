// Whether the analyzer request in hand is part of a library run (an analysis
// pass, the beat-grid jobs) rather than something the station needs soon: a
// queued song's grid or stems, a sound search. The analyzer may keep some of
// its workers for library runs (ANALYZE_DAILY_WORKERS, docker/analyzer/server.py),
// and lets everything else go ahead of one. Absent is everyday work, and an
// analyzer that predates the field ignores it.

import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<true>();

export function asLibraryRun<T>(fn: () => T): T {
  return store.run(true, fn);
}

/** The field an analyzer request carries, spread into its body. */
export function bulkField(): { bulk?: true } {
  return store.getStore() ? { bulk: true } : {};
}
