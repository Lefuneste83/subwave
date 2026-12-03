// The crowd tags a track carries: what other people file it under, from Discogs
// (its album's styles and genres, music/discogs-tags.ts) and Last.fm (what
// listeners tag the song or its act with, music/lastfm.ts). Each source keeps
// its own column, so turning one off or re-asking it never touches the other;
// every reader goes through this module and sees one list.
//
// The list is additive: Discogs first (lower-cased styles, then genres, as
// stored), then every Last.fm tag the row already held, each tag once by the
// fold the blocklist compares through (recency.nameKey). A never-play `tag`
// rule, a Musical Leaning or a search written against Last.fm's words keeps
// matching everything it matched, and Discogs can only add matches. A row with
// no Discogs tags reads exactly its Last.fm list, untouched, so a station that
// never turns Discogs on sees no change anywhere.
//
// Text surfaces (the tagger's evidence line, the embed text) keep the sources
// apart under their own labels, so a model knows a style from a listener's tag;
// crowdTagGroups gives them in the same order and with the same once-each rule.
//
// The third source, LAST and lowest: the styles the analyzer guessed from the
// track's own audio (music/audio-styles-policy.ts, opt-in). Read only while the
// two human sources are both empty, and then on its own, under the
// 'Audio styles' label, so every reader can tell a guess from the sound from a
// person's tag: text surfaces print it as "Styles guessed from the audio:"
// (crowdTagLineLabel), the dossier as "From the sound (MAEST)". It is never
// merged into a list that holds a human tag, and a track that later gains one
// keeps its stored guess unread. A row with no audio styles reads exactly as
// before the source existed.

import { nameKey } from './recency.js';
import { hasHumanCrowdTags } from './audio-styles-policy.js';

export interface CrowdTagSource {
  lastfmTags?: readonly string[] | null;
  discogsTags?: readonly string[] | null;
  // The styles kept from the analyzer's guess (tracks.audio_styles).
  audioStyles?: readonly string[] | null;
}

export type CrowdTagLabel = 'Discogs' | 'Last.fm' | 'Audio styles';

// What a text surface (the tagger's evidence line, the embed text) prints in
// front of a group: the source's name, and for the audio guess what it is.
export const AUDIO_STYLES_LINE_LABEL = 'Styles guessed from the audio';
export function crowdTagLineLabel(label: CrowdTagLabel): string {
  return label === 'Audio styles' ? AUDIO_STYLES_LINE_LABEL : label;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
}

// The two human sources, Last.fm minus what Discogs already said. With no
// Discogs tags the Last.fm group is the stored list as it is. With neither,
// the audio styles alone, labelled.
export function crowdTagGroups(t: CrowdTagSource | null | undefined): Array<{ label: CrowdTagLabel; tags: string[] }> {
  if (!hasHumanCrowdTags(t)) {
    const audio = strings(t?.audioStyles);
    return audio.length ? [{ label: 'Audio styles', tags: [...new Set(audio)] }] : [];
  }
  const discogs = strings(t?.discogsTags);
  const lastfm = strings(t?.lastfmTags);
  // No Discogs tags: the Last.fm list exactly as stored, so every surface
  // renders what it did before the source existed.
  if (discogs.length === 0) {
    return lastfm.length && Array.isArray(t?.lastfmTags) ? [{ label: 'Last.fm', tags: [...(t!.lastfmTags as string[])] }] : [];
  }
  const seen = new Set<string>();
  const once = (tags: string[]) => tags.filter((tag) => {
    const key = nameKey(tag);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const groups: Array<{ label: CrowdTagLabel; tags: string[] }> = [{ label: 'Discogs', tags: once(discogs) }];
  const rest = once(lastfm);
  if (rest.length) groups.push({ label: 'Last.fm', tags: rest });
  return groups;
}

// The one merged list every matcher reads (crowdTagGroups, flattened). null
// when the row has none, like the stored column.
export function crowdTags(t: CrowdTagSource | null | undefined): string[] | null {
  const out = crowdTagGroups(t).flatMap((g) => g.tags);
  return out.length ? out : null;
}
