// Discogs genres and styles for an album: the opt-in crowd tag source that
// stands in for Last.fm's (embedding.enrichment.discogsTags, off by default,
// needs DISCOGS_TOKEN). The rules live in discogs-tags-policy.ts (what a reply
// means, which result is the album) and crowd-tags-policy.ts (how the stored
// list joins Last.fm's for every reader); this module only asks.
//
// One album, at most two searches: the masters first (type=master, the
// record's own styles), then, only when no master is this album, the releases.
// The artist and the album title go in as separate fields (artist,
// release_title) and the answer is checked by pickAlbumMatch, never taken on
// Discogs' relevance alone.
//
// It does not share a request with the original-year fallback (discogs.ts).
// That one asks per SONG (`track=`, the earliest release of the song by its
// artist) because a compilation's songs each have their own year, which the
// album's master never gives; this one asks per ALBUM, because that is where
// Discogs files styles. The two do share the token's limit: every request goes
// through discogsGet's one spacing (60 a minute), its 429 retry and its
// refused-token memory.
//
// Outcomes, kept apart like the year facet's: `found` and `not-found` are
// answers and may be stamped; `error` (a 5xx, a 429 after its retry, a timeout,
// an unreadable reply) stamps nothing; `skipped` (no token, or a refused one)
// means Discogs took no part, and stamps nothing either.

import { discogsGet, discogsRefused, discogsToken } from './discogs.js';
import {
  classifyDiscogsSearch, discogsRefOf, discogsTagList, pickAlbumMatch,
  type AlbumSearch, type DiscogsSearchResult,
} from './discogs-tags-policy.js';
import { yearErrorReason } from './original-year-policy.js';

const API = 'https://api.discogs.com/database/search';

// The opt-in, a token, and a token Discogs has not refused in this process.
export function discogsTagsEnabled(enrichCfg: { discogsTags?: unknown } | null | undefined): boolean {
  return enrichCfg?.discogsTags === true && discogsToken() !== '' && !discogsRefused();
}

export type DiscogsAlbumOutcome =
  | { kind: 'found'; ref: string; title: string; tags: string[]; requests: number }
  | { kind: 'not-found'; requests: number }
  | { kind: 'error'; reason: string; rateLimited: boolean; requests: number }
  | { kind: 'skipped'; requests: number };

export async function lookupDiscogsAlbumTags(want: AlbumSearch): Promise<DiscogsAlbumOutcome> {
  const token = discogsToken();
  if (!token) return { kind: 'skipped', requests: 0 };
  let requests = 0;
  try {
    for (const type of ['master', 'release'] as const) {
      const url = new URL(API);
      url.searchParams.set('type', type);
      url.searchParams.set('artist', want.artist);
      url.searchParams.set('release_title', want.title);
      url.searchParams.set('per_page', '50');
      const got = await discogsGet(url, token);
      if ('skipped' in got) return { kind: 'skipped', requests };
      requests += 1;
      if ('refused' in got) return { kind: 'skipped', requests };
      const status = got.res.status;
      let body: unknown = null;
      try { body = await got.res.json(); } catch { body = null; }
      const verdict = classifyDiscogsSearch(status, body);
      if (verdict === 'refused') return { kind: 'skipped', requests };
      if (verdict !== 'answer') {
        return {
          kind: 'error',
          reason: verdict === 'rate-limited' ? 'Discogs rate limit (HTTP 429)' : `Discogs HTTP ${status}`,
          rateLimited: verdict === 'rate-limited',
          requests,
        };
      }
      const results = (body as { results: DiscogsSearchResult[] }).results;
      const hit = pickAlbumMatch(results, { ...want });
      // A master search answers only masters, a release search only releases.
      if (hit && hit.type === type) {
        return { kind: 'found', ref: discogsRefOf(hit), title: String(hit.title ?? ''), tags: discogsTagList(hit), requests };
      }
    }
    return { kind: 'not-found', requests };
  } catch (err) {
    return { kind: 'error', reason: yearErrorReason(err), rateLimited: false, requests };
  }
}
