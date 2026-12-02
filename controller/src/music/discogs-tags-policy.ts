// What a Discogs album search means: which result is this album, what a reply
// is worth, and the tag list a match stores. Pure: music/discogs-tags.ts does
// the asking, this decides.
//
// Discogs files genres (a dozen broad ones: Electronic, Rock) and styles (a few
// hundred: New Wave, Post-Punk, Deep House) per release, and a master groups
// every pressing of one record. So the question is asked per ALBUM, never per
// song: one search answers every track of it. The master is preferred, since
// its styles are the record's, not one reissue's; a record Discogs has no
// master for (many singles and small-label LPs) is matched on a release.
//
// Matching is strict on purpose. A wrong match writes another record's styles
// onto every track of the album, and a `tag` never-play rule then acts on them;
// a missed one only leaves the album as it was. So a result answers only when
// its artist is this album's artist (or Discogs' "Various" for a compilation)
// AND its title is this album's title once both drop edition noise
// ("(Deluxe Edition)", "[2011 Remaster]", " - Expanded", "Disc 2").
//
// The verdict is what resumability rests on, like lastfm-tag-policy's: only a
// readable answer may stamp a row (a match, or no match = a settled miss).
// A refused token, a rate limit, a 5xx or a reply of unknown shape stamps
// nothing, so an outage never marks the library done.

import { artistKey } from './discogs.js';
import { albumEraKey } from './era-album-key.js';
import { primaryArtist, stripTitleNoise } from './musicbrainz.js';

export type DiscogsSearchVerdict = 'answer' | 'refused' | 'rate-limited' | 'transient';

export function classifyDiscogsSearch(status: number, body: unknown): DiscogsSearchVerdict {
  if (status === 401 || status === 403) return 'refused';
  if (status === 429) return 'rate-limited';
  if (status < 200 || status >= 300) return 'transient';
  const results = (body && typeof body === 'object' ? (body as { results?: unknown }).results : undefined);
  return Array.isArray(results) ? 'answer' : 'transient';
}

export interface DiscogsSearchResult {
  id?: number | string;
  type?: string;
  title?: string;
  year?: string | number;
  genre?: unknown;
  style?: unknown;
}

// The album as a search: who and what to ask for. null when the row cannot be
// asked about (no album, no artist, or a placeholder album name).
export interface AlbumSearch {
  artist: string;
  title: string;
  various: boolean;
}

const VARIOUS = /^(various(\s+artists?)?|va|v\/a|v\.\s*a\.?)$/i;
const PLACEHOLDER_ALBUM = /^(unknown( album)?|\[?non[- ]album( tracks?)?\]?|singles?|\[?unknown\]?)$/i;

export function albumSearchFor(row: {
  artist?: string | null;
  albumArtist?: string | null;
  album?: string | null;
}): AlbumSearch | null {
  const album = (row.album ?? '').trim();
  const credited = ((row.albumArtist ?? '').trim() || (row.artist ?? '').trim());
  if (!album || !credited || PLACEHOLDER_ALBUM.test(album)) return null;
  const various = VARIOUS.test(credited);
  const title = cleanAlbumTitle(album);
  if (!title) return null;
  return { artist: various ? 'Various' : primaryArtist(credited), title, various };
}

// Edition words that may follow " - " or sit in trailing brackets without
// changing which record it is.
const EDITION = /\b(remaster(ed)?|deluxe|edition|expanded|anniversary|bonus|reissue|re-issue|version|mono|stereo|special|collector'?s|legacy|definitive|super|disc|cd|lp|vinyl|digital)\b/i;

export function cleanAlbumTitle(album: string): string {
  let t = (album ?? '').trim();
  for (;;) {
    let next = stripTitleNoise(t);
    // "Title - 2011 Remaster", "Title - Deluxe Edition"
    const dash = next.match(/^(.*\S)(?:\s+[-–—]|\s*:)\s+([^-–—:]+)$/);
    if (dash && EDITION.test(dash[2])) next = dash[1].trim();
    // "Title CD1", "Title Disc 2", "Title (Disc 2)" was taken by stripTitleNoise
    next = next.replace(/\s+(cd|disc|disk)\s*\d+$/i, '').trim();
    if (!next || next === t) break;
    t = next;
  }
  return t;
}

// Titles compared once folded: case, accents, "&"/"and", punctuation.
export function albumTitleKey(title: string): string {
  return cleanAlbumTitle(title)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function artistKeys(artist: string): Set<string> {
  return new Set([artistKey(artist), artistKey(primaryArtist(artist))].filter(Boolean));
}

// The result that is this album: a master first, else a release, each in
// Discogs' own relevance order. null when none qualifies.
export function pickAlbumMatch(results: readonly DiscogsSearchResult[], want: AlbumSearch): DiscogsSearchResult | null {
  const wantArtists = want.various ? new Set(['various']) : artistKeys(want.artist);
  const wantTitle = albumTitleKey(want.title);
  if (!wantTitle || wantArtists.size === 0) return null;
  const qualifies = (r: DiscogsSearchResult): boolean => {
    const full = typeof r.title === 'string' ? r.title : '';
    const cut = full.indexOf(' - ');
    if (cut <= 0) return false;
    const theirs = artistKeys(full.slice(0, cut));
    if (![...theirs].some(k => wantArtists.has(k))) return false;
    return albumTitleKey(full.slice(cut + 3)) === wantTitle;
  };
  for (const type of ['master', 'release']) {
    const hit = results.find(r => r?.type === type && r.id != null && qualifies(r));
    if (hit) return hit;
  }
  return null;
}

// What a match stores: styles first, because they are what separates two
// records Discogs files under one genre, then genres; lower-cased, each once.
export function discogsTagList(result: Pick<DiscogsSearchResult, 'genre' | 'style'>): string[] {
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...strings(result.style), ...strings(result.genre)]) {
    const tag = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

// Which tracks one search answers for: the album as its album artist credits
// it (the track artist on a row the walk has not given one), folded like the
// era review's key. Two acts' "Greatest Hits" stay two albums.
export function discogsAlbumKey(row: { artist?: string | null; albumArtist?: string | null; album?: string | null }): string {
  return albumEraKey((row.albumArtist ?? '').trim() || row.artist, row.album);
}

// The stored provenance of a match: "master/1234" or "release/5678".
export function discogsRefOf(result: DiscogsSearchResult): string {
  return `${result.type}/${result.id}`;
}
