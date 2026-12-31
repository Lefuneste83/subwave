// Which of the station's streams the web player tunes, in one rule. MP3 is the
// floor every browser and speaker plays; Opus is an upgrade the player takes by
// itself; FLAC is only ever a listener's own choice, because it costs about
// 870 kbps (some 400 MB an hour) against 320 at the most for MP3.
// hooks/usePlayer.ts owns the element and applies the answer.
//
// Both upgrades are Ogg, and both need a browser that answers 'probably' and is
// neither iOS nor Firefox: those two break where one Ogg section follows another
// (#212). Opus does that at every song, and the browsers left take it in their
// stride. FLAC is held to more: with song titles inside the stream
// (`stream.flacTitles`) each title starts a new section too, which other players
// drop at, so FLAC is offered only by a station that says it leaves them out.

import type { StationStreams } from './stationOrigin';

export type StreamMount = 'mp3' | 'opus' | 'flac';
export type SoundQuality = 'standard' | 'lossless';

/** What this browser can be trusted to play through a song change. */
export interface OggSupport {
  opus: boolean;
  flac: boolean;
}

/** Until the browser has been asked, and on the server. */
export const NO_OGG: OggSupport = { opus: false, flac: false };

export function oggSupport(canPlayType: (type: string) => string, userAgent: string, ios: boolean): OggSupport {
  // Desktop/Android Firefox + Gecko forks carry "Firefox" in the UA; Firefox for
  // iOS reports "FxiOS" and is iOS.
  if (ios || /firefox/i.test(userAgent)) return NO_OGG;
  const plays = (codec: string) => canPlayType(`audio/ogg; codecs=${codec}`) === 'probably';
  return { opus: plays('opus'), flac: plays('flac') };
}

/** The station's own word on its mounts, from `/now-playing`. null: not known
 *  yet, or a controller too old to say, and neither is ever read as a yes. */
export interface StationMounts {
  opusEnabled: boolean | null;
  flacEnabled: boolean | null;
  flacTitles: boolean | null;
}

export interface MountFacts extends StationMounts {
  streams: StationStreams;
  browser: OggSupport;
  /** Mounts that failed to play in this session. */
  failed: { opus: boolean; flac: boolean };
  /** The listener's stored choice. */
  quality: SoundQuality;
}

/** Whether a listener is given the choice at all. A mount that failed stays on
 *  offer, so the player can say why the choice isn't what plays. */
export function losslessOffered(f: Omit<MountFacts, 'quality' | 'failed'>): boolean {
  return f.streams.flac !== null && f.flacEnabled === true && f.flacTitles === false && f.browser.flac;
}

/** The mount to tune. A choice that can't be honoured is passed over, never
 *  forgotten: it is the caller's to keep. */
export function mountFor(f: MountFacts): StreamMount {
  if (f.quality === 'lossless' && losslessOffered(f)) return f.failed.flac ? 'mp3' : 'flac';
  // A failed upgrade of either kind is MP3 for the rest of the session.
  if (f.failed.opus || f.failed.flac) return 'mp3';
  return f.streams.opus !== null && f.opusEnabled === true && f.browser.opus ? 'opus' : 'mp3';
}

const STORAGE_KEY = 'subwave-sound-quality';

/** This browser's choice: standard when unset, unreadable or not a value we know,
 *  and on the server. Effect-only, like the volume (lib/volume.ts). */
export function loadSoundQuality(): SoundQuality {
  if (typeof window === 'undefined') return 'standard';
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'lossless' ? 'lossless' : 'standard';
  } catch {
    return 'standard';
  }
}

/** Storage failures are swallowed: the choice still holds for this page. */
export function saveSoundQuality(quality: SoundQuality): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, quality);
  } catch { /* private mode / quota — non-fatal */ }
}
