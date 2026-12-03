// The tagging prompt's evidence line (#2281), as text: what the model is told
// was measured from a track's own audio, and what listeners tag it with. Pure,
// with no LLM import, so the untaggable key (tag-library/tag-input.ts) can hash
// the evidence exactly as the prompt renders it, and tagger-core's prompts
// print the same thing.
//
// The crowd tags come through crowd-tags-policy.crowdTagGroups: Discogs' album
// styles and genres under "Discogs:", then the Last.fm tags it did not already
// say under "Last.fm:". A row with no Discogs tags prints exactly the Last.fm
// part it printed before, so the opt-in off changes no prompt and no
// untaggable key.
//
// A track no person tags (no Last.fm, no Discogs tags) may carry the styles
// the analyzer guessed from its audio instead (audio-styles-policy.ts, opt-in):
// they print on their own, after everything else, as
// "Styles guessed from the audio: …" (crowdTagLineLabel), so the model reads
// them as a guess from the sound, never as a person's tag. The part exists only
// when it has words: a row without audio styles renders, and hashes, exactly
// as before the source existed.

import { crowdTagGroups, crowdTagLineLabel } from './crowd-tags-policy.js';
import { taggerSoundWords, type TaggerAcoustics } from './sound-line.js';

export interface TaggerEvidenceInput {
  acoustics?: TaggerAcoustics | null;
  lastfmTags?: string[] | null;
  discogsTags?: string[] | null;
  audioStyles?: string[] | null;
}

export interface TaggerEvidence {
  sound: string | null;
  discogs: string | null;
  lastfm: string | null;
  // Present only when the track has audio styles to print (see the header).
  audio?: string;
}

// Enough to say what scene a track sits in; the merged track list can be longer.
const LASTFM_TAGS_SHOWN = 10;

// Whitespace collapsed, so a tag can never break the numbered list into a line
// that reads as another track.
function cleanLastfmTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    const tag = typeof t === 'string' ? t.replace(/\s+/g, ' ').trim() : '';
    if (tag) out.push(tag);
    if (out.length >= LASTFM_TAGS_SHOWN) break;
  }
  return out;
}

// The evidence line's parts, each omitted when it has no signal, never printed
// empty (formatTrackText's rule): null when the track has neither.
export function formatEvidence(song: TaggerEvidenceInput): TaggerEvidence {
  const sound = taggerSoundWords(song.acoustics);
  const groups = crowdTagGroups(song);
  const discogs = cleanLastfmTags(groups.find(g => g.label === 'Discogs')?.tags);
  const lastfm = cleanLastfmTags(groups.find(g => g.label === 'Last.fm')?.tags);
  const audio = cleanLastfmTags(groups.find(g => g.label === 'Audio styles')?.tags);
  return {
    sound: sound.length ? `Sound: ${sound.join(', ')}` : null,
    discogs: discogs.length ? `Discogs: ${discogs.join(', ')}` : null,
    lastfm: lastfm.length ? `Last.fm: ${lastfm.join(', ')}` : null,
    ...(audio.length ? { audio: `${crowdTagLineLabel('Audio styles')}: ${audio.join(', ')}` } : {}),
  };
}
