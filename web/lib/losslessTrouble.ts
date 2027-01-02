// When FLAC that plays badly gives way to MP3. hooks/usePlayer.ts reports each
// interruption; a mount that fails outright is its own case there.
//
// FLAC needs about 900 kbps without a pause. A connection that can't keep up
// raises no `error`: the audio runs dry, resumes, and runs dry again, or the
// stall watchdog replaces the connection with one that does the same. One gap is
// any network's bad moment, so it takes a few close together.

export const TROUBLE_LIMIT = 3;
export const TROUBLE_WINDOW_MS = 120_000;

/** The interruptions that still count at `now`, this one included. */
export function withTrouble(times: readonly number[], now: number): number[] {
  return [...times.filter(t => now - t < TROUBLE_WINDOW_MS), now];
}

export function losslessGivesWay(times: readonly number[]): boolean {
  return times.length >= TROUBLE_LIMIT;
}
