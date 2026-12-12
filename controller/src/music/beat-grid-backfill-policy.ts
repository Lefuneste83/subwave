// How wide the library beat-grid backfill runs (beat-grid-backfill.ts).
//
// The backfill is bulk catch-up work, like the regular analysis pass, so it
// runs as wide as the station's analyzer is configured to: one lane per
// analysis worker, the smaller of the controller's ANALYZE_CONCURRENCY and
// the pool size the sidecar advertises on /health. A sidecar that does not
// advertise its pool (an older image, or the local stdio worker, which cannot
// multiplex) gets one lane, which is the original one-at-a-time backfill.
//
// On-air work keeps the analyzer first. The single preparation slot
// (whole-beat-grid.ts `preparing`, analyzer-job-slot.ts) still serialises the
// grid prepared for an upcoming pick against pick-time stem separation; a
// bulk lane takes neither and starts no new track while either is running.
export function backfillLanes(controllerConcurrency: number, sidecarConcurrency: number | null): number {
  if (sidecarConcurrency == null || !Number.isInteger(sidecarConcurrency) || sidecarConcurrency < 1) return 1;
  const own = Number.isInteger(controllerConcurrency) && controllerConcurrency >= 1 ? controllerConcurrency : 1;
  return Math.min(own, sidecarConcurrency);
}

// Whether a bulk lane may start its next track now: never while on-air grid
// preparation or pick-time stem separation holds the analyzer.
export function bulkLaneMayStart(a: { onAirGridPreparing: boolean; pickTimeStemsRunning: boolean }): boolean {
  return !a.onAirGridPreparing && !a.pickTimeStemsRunning;
}
