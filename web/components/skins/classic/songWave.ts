// The classic skin's waveform of the song on air, decided without a DOM: which
// part of the file is drawn, how it falls into bars, where the playhead stands,
// and what the band shows while one song gives way to the next. Waveform.tsx
// owns the canvas.
//
// The levels come from `GET /now-playing/peaks?detail=fine`: the station's 25 ms
// levels where it has them, else its smoother loudness curve. A song with
// neither keeps the live strip; its shape is never invented.

import type { NowPlayingPeaks } from '@/lib/schemas.generated';

/** What the read is asked for, and the most bars a band is cut into: the
 *  controller's own ceiling (music/track-peaks.ts MAX_BARS). */
export const WAVE_POINTS = 2000;

/** The scales this drawing knows. Both are amplitudes against the song's own top. */
const KNOWN_SCALES = ['rms', 'loudness'];

/** A play shorter than this has no shape worth a band. */
const LEAST_SPAN_MS = 1000;

export interface SongWave {
  id: string;
  /** 0 to 1 across the whole file, 0 to `durationMs`. */
  peaks: readonly number[];
  /** The mean level of the same bars; null where the station has only the curve,
   *  or is too old to say. */
  means: readonly number[] | null;
  durationMs: number;
  /** The span this play airs, in file time. */
  fromMs: number;
  toMs: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The song to draw from the station's answer, or null to keep the strip. */
export function songWave(answer: NowPlayingPeaks): SongWave | null {
  const { id, peaks, scale, durationMs = 0 } = answer;
  if (!peaks || peaks.length < 2 || !(durationMs > 0) || !KNOWN_SCALES.includes(scale ?? '')) return null;
  if (!peaks.some(p => p > 0)) return null;
  const fromMs = clamp(answer.cueInMs ?? 0, 0, durationMs);
  const toMs = clamp(answer.cueOutMs ?? durationMs, 0, durationMs);
  const means = answer.means?.length === peaks.length ? answer.means : null;
  return toMs - fromMs < LEAST_SPAN_MS ? null : { id, peaks, means, durationMs, fromMs, toMs };
}

/** A station that didn't answer is asked again, further apart each time, and so
 *  is one whose cues are still a forecast (`play: 'next'`). */
const ASK_AGAIN_MS = [5_000, 15_000, 45_000];

/** How long until the next ask after answer number `attempt`, or null when that
 *  answer is final. */
export function askAgainMs(answer: NowPlayingPeaks | 'gone' | null, attempt: number): number | null {
  const open = answer === null || (answer !== 'gone' && answer.play === 'next');
  return open ? ASK_AGAIN_MS[attempt] ?? null : null;
}

/* ── The bars ──────────────────────────────────────────────────────── */

export interface BarGrid {
  count: number;
  /** One bar to the next, and the bar itself, in whole device pixels, so every
   *  edge is sharp. */
  pitch: number;
  bar: number;
  /** What the bars and the playhead run across. */
  width: number;
}

/** CSS pixels from one bar to the next. */
const PITCH = 2.5;

export function barGrid(widthPx: number, dpr: number): BarGrid {
  const pitch = Math.max(2, Math.round(PITCH * dpr), Math.ceil(widthPx / WAVE_POINTS));
  const count = Math.max(1, Math.floor(widthPx / pitch));
  return { count, pitch, bar: pitch - Math.max(1, Math.round(pitch * 0.3)), width: count * pitch };
}

/** The bars as drawn, 0 to 1 of the band's height. */
export interface WaveBars {
  /** The loudest level each bar covers. */
  top: Float32Array;
  /** The bar's mean level, drawn as a stronger body inside the top; null draws
   *  the top alone. */
  body: Float32Array | null;
}

/** Drawn heights are the levels to this power, which spreads out loud music:
 *  its parts differ by a few dB, and a straight scale draws them all alike. */
const CONTRAST = 1.5;
/** The body is lifted until the song's fullest bar reaches this level, by this
 *  much at the most: a mean sits well under its peak even where nothing is left out. */
const BODY_TOP = 0.92;
const BODY_LIFT = 1.5;

/** The aired span in `count` bars. A bar's top is the loudest level it covers, so
 *  a hit keeps its height however narrow the band is. */
export function waveBars(wave: SongWave, count: number): WaveBars {
  const { peaks, means, durationMs, fromMs, toMs } = wave;
  const perMs = peaks.length / durationMs;
  const step = ((toMs - fromMs) * perMs) / count;
  const top = new Float32Array(count);
  const body = means && new Float32Array(count);
  let fullest = 0;
  for (let k = 0; k < count; k++) {
    const at = fromMs * perMs + k * step;
    const first = Math.min(peaks.length - 1, Math.floor(at + 1e-6));
    const last = Math.max(first, Math.min(peaks.length, Math.ceil(at + step - 1e-6)) - 1);
    let loudest = 0;
    let power = 0;
    for (let i = first; i <= last; i++) {
      loudest = Math.max(loudest, peaks[i] ?? 0);
      power += (means?.[i] ?? 0) ** 2;
    }
    top[k] = loudest;
    if (!body) continue;
    body[k] = Math.sqrt(power / (last - first + 1));
    fullest = Math.max(fullest, body[k] ?? 0);
  }
  if (!body) return { top, body: null };
  const lift = fullest > 0 ? clamp(BODY_TOP / fullest, 1, BODY_LIFT) : 1;
  for (let k = 0; k < count; k++) {
    const loudest = top[k] ?? 0;
    // Never past its own top, which the lift alone could do.
    body[k] = Math.min(loudest, (body[k] ?? 0) * lift) ** CONTRAST;
    top[k] = loudest ** CONTRAST;
  }
  return { top, body };
}

/* ── The playhead ──────────────────────────────────────────────────── */

/** How much of the aired span has been heard, 0 to 1. `startedAt` is the
 *  listener's time by the station's clock, and file time less the cue-in. How far
 *  that clock is off the sound (waveSync.ts) comes off `now`. */
export function heardShare(wave: Pick<SongWave, 'fromMs' | 'toMs'>, startedAt: number | null, now: number): number {
  return startedAt == null ? 0 : clamp((now - startedAt) / (wave.toMs - wave.fromMs), 0, 1);
}

/* ── What the band shows ───────────────────────────────────────────── */

/** `gap` is neither: the last song's waveform is fading and the next hasn't landed. */
export type Face = 'strip' | 'gap' | 'wave';

/** The band's own CSS fade (Waveform.tsx). */
export const FADE_MS = 300;
/** How long after a song change the band stays empty for the new waveform before
 *  the strip steps in. An answer takes a fraction of it, so the strip doesn't
 *  flash up between two waveforms. */
const WAIT_MS = 1500;

/** The band's face, and when to look again (null: not until something changes).
 *  `sinceLeftMs`: since a song change took the last waveform off, null where
 *  there was none to take off. */
export function bandFace(
  { tunedIn, status, sinceLeftMs }: { tunedIn: boolean; status: 'asking' | 'none' | 'wave'; sinceLeftMs: number | null },
): { face: Face; againMs: number | null } {
  if (!tunedIn) return { face: 'strip', againMs: null };
  const left = sinceLeftMs ?? Infinity;
  // The next song's bars never land on a canvas still showing the last one's.
  if (left < FADE_MS) return { face: 'gap', againMs: FADE_MS - left };
  if (status === 'wave') return { face: 'wave', againMs: null };
  if (status === 'asking' && left < WAIT_MS) return { face: 'gap', againMs: WAIT_MS - left };
  return { face: 'strip', againMs: null };
}
