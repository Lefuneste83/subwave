// The Discogs album pass of the enrich step (embedding.enrichment.discogsTags,
// opt-in): every album still owed an answer is asked once, and the answer is
// written to every track of it. See ../discogs-tags.ts for the asking and
// ../discogs-tags-policy.ts for what an answer means.
//
// Scope is library-wide, like Last.fm's track tags and the original years, not
// the tagger's untagged set: gating on that would never fill an already-tagged
// library. An album is owed while none of its tracks carries a stamp. A track
// added to an album already answered takes that answer with no request. With
// --re-enrich, the albums of the run's own tracks are asked again. --limit caps
// the albums asked this run.
//
// Rate: every request goes through discogs.ts's one spacing (60 a minute, the
// token's whole budget, shared with the year fallback). The pacer here adds the
// hold after a failure, doubling while failures run on (a 429 starts from a
// minute), and ends the pass after a run of them, so an outage costs a few
// requests, not a walk of the whole library. A failed album writes nothing and
// stays owed; a refused token ends the pass at once (Discogs takes no part
// until the token is changed). The order is new every pass, so an album that
// always fails can never hold the front of the queue.

import * as db from '../library-db.js';
import { lookupDiscogsAlbumTags } from '../discogs-tags.js';
import { albumSearchFor, discogsAlbumKey, type AlbumSearch } from '../discogs-tags-policy.js';
import { createLastfmPacer, type LastfmPacer } from '../lastfm-pacer.js';
import { reportProgress } from '../tagger-progress.js';
import { shuffle } from '../../util/shuffle.js';
import * as runlog from '../run-log.js';
import * as F from '../run-log-format.js';

export interface DiscogsAlbumJob {
  key: string;
  search: AlbumSearch;
  ids: string[];
}

export interface DiscogsTagScope {
  // Albums to ask, in asking order.
  albums: DiscogsAlbumJob[];
  // Tracks of answered albums that have no answer yet: copied, no request.
  copies: Array<{ ids: string[]; tags: string[]; ref: string | null }>;
}

// Who this pass asks about. Pure over the rows, so the scope can be tested and
// counted without a request.
export function discogsTagScope(
  rows: readonly db.DiscogsAlbumRow[],
  opts: { reEnrich: boolean; ids: readonly string[]; limit: number; order?: <T>(xs: T[]) => T[] },
): DiscogsTagScope {
  const order = opts.order ?? shuffle;
  const groups = new Map<string, { search: AlbumSearch; rows: db.DiscogsAlbumRow[] }>();
  for (const r of rows) {
    const search = albumSearchFor(r);
    if (!search) continue;
    const key = discogsAlbumKey(r);
    const g = groups.get(key);
    if (g) g.rows.push(r);
    else groups.set(key, { search, rows: [r] });
  }
  const inRun = new Set(opts.ids);
  const first: DiscogsAlbumJob[] = [];
  const rest: DiscogsAlbumJob[] = [];
  const copies: DiscogsTagScope['copies'] = [];
  for (const [key, g] of groups) {
    const answered = g.rows
      .filter((r) => r.discogsTagsAt)
      .sort((a, b) => String(b.discogsTagsAt).localeCompare(String(a.discogsTagsAt)))[0];
    const ownRun = g.rows.some((r) => inRun.has(r.id));
    const job = { key, search: g.search, ids: g.rows.map((r) => r.id) };
    if (opts.reEnrich && ownRun) {
      first.push(job);
    } else if (!answered) {
      (ownRun ? first : rest).push(job);
    } else {
      const owed = g.rows.filter((r) => !r.discogsTagsAt).map((r) => r.id);
      if (owed.length) copies.push({ ids: owed, tags: answered.discogsTags ?? [], ref: answered.discogsRef });
    }
  }
  const albums = [...order(first), ...order(rest)];
  return { albums: opts.limit === Infinity ? albums : albums.slice(0, Math.max(0, opts.limit)), copies };
}

export interface DiscogsPassStats extends F.DiscogsTagCounts {
  tracks: number;
  missed: number;
  copied: number;
  requests: number;
  gaveUp: boolean;
  refused: boolean;
}

export async function backfillDiscogsTags(
  scope: DiscogsTagScope,
  pacer: LastfmPacer = createLastfmPacer({ minGapMs: 0, rateLimitBackoffMs: 60_000 }),
): Promise<DiscogsPassStats> {
  const stats: DiscogsPassStats = {
    albums: 0, matched: 0, missed: 0, errors: 0, tracks: 0, copied: 0, requests: 0, gaveUp: false, refused: false,
  };
  for (const c of scope.copies) {
    db.recordDiscogsTags(c.ids, { tags: c.tags, ref: c.ref });
    stats.copied += c.ids.length;
  }
  const total = scope.albums.length;
  if (!total) return stats;
  runlog.debug(`Discogs: ${total} albums to look up (about ${Math.ceil(total / 60)} min at 60 a minute)`);
  reportProgress({ phase: 'enrich', label: 'Fetching Discogs genres and styles', done: 0, total });
  let lastError = '';
  for (const job of scope.albums) {
    if (!(await pacer.turn())) break;
    const outcome = await lookupDiscogsAlbumTags(job.search);
    stats.requests += outcome.requests;
    if (outcome.kind === 'skipped') {
      stats.refused = true;
      break;
    }
    stats.albums += 1;
    if (outcome.kind === 'error') {
      stats.errors += 1;
      lastError = outcome.reason;
      pacer.failed(outcome.rateLimited);
    } else {
      pacer.answered();
      if (outcome.kind === 'found') {
        stats.matched += 1;
        db.recordDiscogsTags(job.ids, { tags: outcome.tags, ref: outcome.ref });
      } else {
        stats.missed += 1;
        db.recordDiscogsTags(job.ids, { tags: [], ref: null });
      }
      stats.tracks += job.ids.length;
    }
    runlog.progress(stats.albums, total);
    reportProgress({ phase: 'enrich', label: 'Fetching Discogs genres and styles', done: stats.albums, total });
  }
  stats.gaveUp = pacer.gaveUp;
  const left = total - stats.matched - stats.missed;
  if (stats.refused) {
    runlog.problem('warning', 'Discogs genres and styles not fetched: Discogs refused the token. ' +
      'Check it under Settings → Library → Enrichment (Test token), then run tagging again.');
  } else if (stats.gaveUp) {
    runlog.problem('warning', `Discogs stopped answering (${lastError || 'no reply'}), so ${F.fmtCount(left)} albums ` +
      'are left for the next run. Nothing was marked done for them.');
  } else if (left > 0) {
    runlog.note(`Discogs: ${F.fmtCount(left)} albums left for the next run`);
  }
  return stats;
}
