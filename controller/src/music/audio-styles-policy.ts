// Audio styles: the Discogs styles the analyzer guesses from a track's own
// audio (the `styles` facet, MAEST: analyze_worker.facet_styles), a FALLBACK
// crowd tag source for tracks no person has tagged. Every decision about them
// is made here, so widening who gets them later is one edit:
//
//   1. Which tracks are measured (audioStylesFallback, and its SQL twin
//      audioStylesFallbackSql for the counts). Only a track with no human crowd
//      tags: no Last.fm tags AND no Discogs tags, and, while Discogs tags are
//      on (embedding.enrichment.discogsTags with a usable token), only once
//      Discogs has answered for its album with a settled miss (discogs_tags_at
//      set, no list). A track Discogs has not answered yet waits: a library
//      pass about to file it would make the guess wasted work. With Discogs
//      off, no Last.fm tags is enough.
//   2. Which of the answer's styles are kept (selectAudioStyles): a style
//      at p >= AUDIO_STYLES_KEEP_P, at most AUDIO_STYLES_MAX, and when none
//      reaches it, the most probable one at p >= AUDIO_STYLES_TOP_FLOOR_P.
//      Calibrated on 154 library tracks of 30 albums against the Discogs
//      styles of their 23 catalogued albums (docs/internals/music.md, the
//      table): a guess at p >= 0.30 matched Discogs' own styles 32-54 % of the
//      time, one below 0.30 13-17 %, so 0.30 is where they start to be worth
//      reading; the floor keeps a best guess for the flat cases.
//   3. Who reads them (crowd-tags-policy.ts): every crowd tag reader, but only
//      while the human sources are empty, under their own label, never merged
//      into a list that holds a person's tags. A track that later gains
//      Last.fm or Discogs tags keeps its stored guess, and no reader sees it.
//
// Pure: no settings import. The caller says whether Discogs tags are on
// (discogs-tags.ts discogsTagsEnabled).

export const AUDIO_STYLES_KEEP_P = 0.3;
export const AUDIO_STYLES_TOP_FLOOR_P = 0.2;
export const AUDIO_STYLES_MAX = 3;

export interface AudioStylesContext {
  // Discogs tags are on with a usable token: a track waits for its album's
  // Discogs answer before it is measured.
  discogsOn: boolean;
}

export interface AudioStylesFallbackRow {
  lastfmTags?: readonly string[] | null;
  discogsTags?: readonly string[] | null;
  discogsTagsAt?: string | null;
}

// 'human-tags': Last.fm or Discogs already tags the track. 'discogs-pending':
// Discogs tags are on and have not answered for the track's album yet.
export type AudioStylesSkip = 'human-tags' | 'discogs-pending';

function filled(v: readonly unknown[] | null | undefined): boolean {
  return Array.isArray(v) && v.some((x) => typeof x === 'string' && x.trim() !== '');
}

// Whether a person tags this track: the crowd sources that are not the audio.
export function hasHumanCrowdTags(t: AudioStylesFallbackRow | null | undefined): boolean {
  return filled(t?.lastfmTags) || filled(t?.discogsTags);
}

// Is this track one the analyzer should guess styles for? (rule 1)
export function audioStylesFallback(
  t: AudioStylesFallbackRow,
  ctx: AudioStylesContext,
): { wanted: true } | { wanted: false; why: AudioStylesSkip } {
  if (hasHumanCrowdTags(t)) return { wanted: false, why: 'human-tags' };
  if (ctx.discogsOn && !t.discogsTagsAt) return { wanted: false, why: 'discogs-pending' };
  return { wanted: true };
}

// The same rule over `tracks` columns, for a count. `p` is a table alias with
// its dot ('t.') or ''. scripts/audio-styles-policy.test.ts holds the two equal.
export function audioStylesFallbackSql(ctx: AudioStylesContext, p = ''): string {
  const empty = (col: string) =>
    `(${p}${col} IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${p}${col}) THEN ${p}${col} ELSE '[]' END) j
       WHERE j.type = 'text' AND TRIM(j.value) <> ''))`;
  const settled = ctx.discogsOn ? ` AND ${p}discogs_tags_at IS NOT NULL` : '';
  return `(${empty('lastfm_tags')} AND ${empty('discogs_tags')}${settled})`;
}

// One row of the analyzer's answer (analyze_worker.styles_top), as parsed.
export interface AudioStyleScore {
  // Lower-cased Discogs style name, like the Discogs source stores it.
  style: string;
  genre: string | null;
  p: number;
}

// "Tech House" → "tech house": the Discogs source's spelling (discogs-tags-policy
// lower-cases styles the same way), so a `tag` rule written for one matches both.
export function audioStyleName(style: string): string {
  return style.trim().replace(/\s+/g, ' ').toLowerCase();
}

// The styles a track keeps out of the analyzer's scores (rule 2), most probable
// first. The same style filed under two genres (Rock---Parody, Non-Music---Parody)
// is one style at its higher score.
export function selectAudioStyles(scores: readonly AudioStyleScore[]): string[] {
  const best = new Map<string, number>();
  for (const s of scores) {
    const name = audioStyleName(s.style);
    if (!name || !Number.isFinite(s.p)) continue;
    if (s.p > (best.get(name) ?? -1)) best.set(name, s.p);
  }
  const ranked = [...best.entries()].sort((a, b) => b[1] - a[1]);
  const kept = ranked.slice(0, AUDIO_STYLES_MAX).filter(([, p]) => p >= AUDIO_STYLES_KEEP_P).map(([n]) => n);
  if (kept.length === 0 && ranked.length && ranked[0][1] >= AUDIO_STYLES_TOP_FLOOR_P) return [ranked[0][0]];
  return kept;
}
