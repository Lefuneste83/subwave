// The facts behind a Hot Mix pick's phrase-ready preference
// (music/phrase-ready-policy.ts decides): each candidate's structure row, its
// beat grid's state and its silence trim, read for a whole candidate list at
// once. The verdict is remembered per (track, structure, grid, phraseBars,
// cue-in), so a pick re-reads only the narrow row state, and bars are parsed
// only for a row that could be phrase-ready and was not judged before.
//
// Fails toward the old order: with no library database every candidate reads
// as tier 2, and a list of one tier keeps the order it came in.

import { barsRevokedFor, kickLinesFor, phraseReadyRows, structureBarsFor } from './library-db.js';
import { resolveSilenceTrim } from './silence-trim.js';
import { phraseReadyVerdict, preferPhraseReady, type PhraseReadyTier } from './phrase-ready-policy.js';

const VERDICT_CACHE_MAX = 4096;
const verdicts = new Map<string, PhraseReadyTier>();

function remember(key: string, tier: PhraseReadyTier): void {
  if (verdicts.size >= VERDICT_CACHE_MAX) {
    const oldest = verdicts.keys().next().value;
    if (oldest !== undefined) verdicts.delete(oldest);
  }
  verdicts.set(key, tier);
}

export function clearPhraseReadyCache(): void {
  verdicts.clear();
}

// What this reads of a candidate, whichever shape it came in (a Subsonic
// child, a library row, the tools' slim projection).
type CandidateLike = { id?: unknown; duration?: unknown; duration_sec?: unknown; durationSec?: unknown } | null | undefined;

const idOf = (t: unknown): string | null => {
  const id = (t as CandidateLike)?.id;
  return typeof id === 'string' && id ? id : null;
};

// The cue-in the queue will plan the seam with: the silence trim of the track
// as a pick is queued (enqueue.ts trackFields: its id and length).
function cueInOf(t: unknown): number {
  const c = t as CandidateLike;
  const duration = c?.duration ?? c?.duration_sec ?? c?.durationSec ?? null;
  return resolveSilenceTrim({ id: idOf(t), duration: duration as number | string | null }).cueInSec ?? 0;
}

// Each candidate's tier by id (a track without an id is absent: tier 2).
export function phraseReadyTiers(tracks: readonly unknown[], bars: number): Map<string, PhraseReadyTier> {
  const out = new Map<string, PhraseReadyTier>();
  const byId = new Map<string, unknown>();
  for (const t of tracks) {
    const id = idOf(t);
    if (id && !byId.has(id)) byId.set(id, t);
  }
  if (!byId.size) return out;
  try {
    const rows = phraseReadyRows([...byId.keys()]);
    // The bar line a structure must have been measured on to be read: the
    // grid's measured_at, or under the kick case (`audio.barsFromKicks`) the
    // kick-trusted line's key, or none (grid-policy.ts structureLineOf; a
    // provisional structure never matches). Empty with the switch off.
    const kickLines = kickLinesFor([...byId.keys()]);
    const lineOf = (id: string, row: NonNullable<ReturnType<typeof rows.get>>) =>
      (kickLines.has(id) ? kickLines.get(id)! : row.gridMeasuredAt);
    const fitsId = (id: string) => {
      const row = rows.get(id);
      return row?.status === 'ok' && row.gridStatus === 'ok' && !!row.gridMeasuredAt && row.gridAt === lineOf(id, row);
    };
    // A structure on bars only the main-segment case trusted, with its switch
    // now off, is not read (grid-policy.ts barsRevoked): tier 2. Asked before
    // the remembered verdicts, so a flip of the switch is never cached over.
    const revoked = barsRevokedFor([...byId.keys()].filter(fitsId));
    const pending: Array<{ id: string; key: string; cueInSec: number }> = [];
    for (const [id, t] of byId) {
      const row = rows.get(id);
      if (revoked.has(id)) {
        out.set(id, 2);
        continue;
      }
      const couldFit = fitsId(id);
      if (!row || !couldFit) {
        // No bars needed: the policy refuses on the state alone.
        out.set(id, row
          ? phraseReadyVerdict({ gridStatus: row.gridStatus, gridMeasuredAt: lineOf(id, row), structure: { status: row.status, gridAt: row.gridAt, bars: null }, cueInSec: 0 }, bars).tier
          : 2);
        continue;
      }
      const cueInSec = cueInOf(t);
      const key = `${id}|${row.measuredAt}|${lineOf(id, row)}|${bars}|${cueInSec}`;
      const known = verdicts.get(key);
      if (known !== undefined) out.set(id, known);
      else pending.push({ id, key, cueInSec });
    }
    if (pending.length) {
      const bodies = structureBarsFor(pending.map((p) => p.id));
      for (const p of pending) {
        const row = rows.get(p.id)!;
        const tier = phraseReadyVerdict({
          gridStatus: row.gridStatus, gridMeasuredAt: lineOf(p.id, row),
          structure: { status: row.status, gridAt: row.gridAt, bars: bodies.get(p.id) ?? null }, cueInSec: p.cueInSec,
        }, bars).tier;
        remember(p.key, tier);
        out.set(p.id, tier);
      }
    }
  } catch {
    return new Map();
  }
  return out;
}

// One candidate's tier (2 when unknown).
export function phraseReadyTierOf(track: unknown, bars: number): PhraseReadyTier {
  const id = idOf(track);
  return id ? phraseReadyTiers([track], bars).get(id) ?? 2 : 2;
}

// The list in tier order, with the tiers it was ordered on. A fresh array.
export function orderPhraseReady<T>(tracks: readonly T[], bars: number): { tracks: T[]; tiers: Map<string, PhraseReadyTier> } {
  const tiers = phraseReadyTiers(tracks, bars);
  const tierOf = (t: T): PhraseReadyTier => {
    const id = idOf(t);
    return id ? tiers.get(id) ?? 2 : 2;
  };
  return { tracks: preferPhraseReady(tracks, tierOf), tiers };
}
