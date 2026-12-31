// Where the listener really is in the song, found by ear: the level of the audio
// the player is playing, matched against the song's stored levels. Pure, so
// tested without a page; useWaveSync.ts feeds it.
//
// Why. The station's clock (trackStartedAt) places a listener by the advertised
// buffer, and a real connection sits some seconds off that, by about the same
// amount from song to song. That amount is the `offset` here: how many ms the
// station's clock runs AHEAD of the sound. Only the classic waveform's playhead
// takes it off.
//
// The levels are the ones already drawn: `means`, the RMS of each of 2000 bars
// over the file. A bar of a 9 minute song is 0.3 s long, and the match is still
// good to about 25 ms, because every bar edge the window crosses has to fall
// in the right place. A closer read of the file would not decide better.
//
// Club music repeats every bar, so the wrong place scores nearly as well as the
// right one, and one good score proves nothing. Hence:
//   - with nothing known, an offset is taken only from a window long enough,
//     clear of its best rival, whose two halves say the same;
//   - with an offset known, a window either lands on it, which refines it, or it
//     has to be contradicted by such windows in a row, all naming one other place;
//   - anything less changes nothing, and the next window begins within seconds.
// Most songs are not that hard: where one place is far clear of every other, 8 s
// settle it. A song's very ends are left out (`listenIn`), where two overlap; talk
// or a transition further in only lowers the score. What a browser last learnt on
// a stream is where its next connection starts (`rememberOffset`).

import type { SongWave } from './songWave';

/** One reading of the level, ms: the length of the station's own frames. */
const SLOT_MS = 25;
/** Offsets searched, ms. */
const LEAST_MS = -5_000;
const MOST_MS = 20_000;
const LAGS = (MOST_MS - LEAST_MS) / SLOT_MS + 1;
/** Within this of each other, two offsets are one place: under a beat, over the
 *  usual spread between songs. */
const NEAR_MS = 300;
/** How far one connection may lie from what the last one to the stream taught:
 *  0.5 s was seen on FLAC. Under half a bar of any club tempo, so a match this
 *  close needs no lead over the same bar elsewhere. */
const VISIT_MS = 800;

/** A window is judged as it grows, from the first of these to the last, seconds. */
const CONFIRM_SEC = 8;
const SURE_SEC = 12;
export const FULL_SEC = 24;
/** The least a window must look like the song at its best place. */
const LEAST_MATCH = 0.85;
/** And to name a place nobody expected. Most songs alone score 0.95 to 0.99 on a
 *  real stream; every wrong place seen, all with a voice over part of the window,
 *  scored between 0.9 and this. */
const SURE_MATCH = 0.95;
/** How far the best place must lead any other, for a window of SURE_SEC and of
 *  FULL_SEC. */
const LEAD_SHORT = 0.06;
const LEAD_FULL = 0.025;
/** How far under its own best each half of the window may put that place. */
const HALF_SLACK = 0.02;
/** Most songs don't repeat closely enough for any of that to matter: a place
 *  this far clear of every other is the right one at a lower score, and soon. */
const CLEAR_MATCH = 0.85;
const CLEAR_LEAD = 0.15;
/** Fewer bars than this under a window match anything. */
const LEAST_BARS = 16;

/* ── What was heard ────────────────────────────────────────────────── */

/** A stretch of the played audio as one level every 25 ms. Slots are cut on the
 *  audio clock, so a late timer moves none of them, and one that comes too late
 *  leaves a hole rather than a shift. */
export class HeardLevels {
  /** Mean square per slot; -1 where nothing was read. */
  readonly power: number[] = [];
  private startMs: number | null = null;
  private clockGap = 0;
  private reads = 0;

  get seconds(): number { return (this.power.length * SLOT_MS) / 1000; }
  /** Epoch ms at which the first slot began to be heard. */
  get heardFrom(): number { return (this.startMs ?? 0) + this.clockGap; }

  clear(): void {
    this.power.length = 0;
    this.startMs = null;
    this.reads = 0;
  }

  /** `samples` end at `endSec` on the audio clock, and that moment is heard at
   *  `heardAt`, epoch ms. */
  add(samples: Float32Array, sampleRate: number, endSec: number, heardAt: number): void {
    const endMs = endSec * 1000;
    const gap = heardAt - endMs;
    // The audio clock stopped (a suspended context): what came before no longer lines up.
    if (this.reads && Math.abs(gap - this.clockGap) > 250) this.clear();
    // The audio clock moves in steps, so the gap is the mean of what each read saw.
    this.clockGap = this.reads ? this.clockGap + (gap - this.clockGap) / (this.reads + 1) : gap;
    this.reads++;
    const firstMs = endMs - (samples.length / sampleRate) * 1000;
    this.startMs ??= firstMs;
    let slot = Math.max(this.power.length, Math.ceil((firstMs - this.startMs) / SLOT_MS - 1e-6));
    while (this.power.length < slot) this.power.push(-1);
    for (; this.startMs + (slot + 1) * SLOT_MS <= endMs + 1e-6; slot++) {
      const from = Math.max(0, Math.round(((this.startMs + slot * SLOT_MS - firstMs) / 1000) * sampleRate));
      const to = Math.min(samples.length, Math.round(from + (SLOT_MS / 1000) * sampleRate));
      let sum = 0;
      for (let i = from; i < to; i++) sum += (samples[i] ?? 0) ** 2;
      this.power.push(sum / Math.max(1, to - from));
    }
  }
}

/* ── The match ─────────────────────────────────────────────────────── */

export interface Match {
  /** ms the station's clock runs ahead of the sound. */
  offset: number;
  /** How alike, -1 to 1. */
  score: number;
  /** How far it leads the best place that is not this one. */
  lead: number;
  /** Both halves of the window put it there too. */
  agreed: boolean;
}

/** Every offset's likeness over slots `a` to `b`, -1 where it can't be. */
function likeness(heard: HeardLevels, sums: Float64Array, counts: Float64Array, wave: SongWave, means: readonly number[], startedAt: number, a: number, b: number): Float32Array {
  const out = new Float32Array(LAGS).fill(-1);
  const bar = wave.durationMs / means.length;
  const perBar = bar / SLOT_MS;
  const read = (table: Float64Array, x: number) => {
    const i = Math.floor(x);
    const at = table[i] ?? 0;
    return at + ((table[i + 1] ?? at) - at) * (x - i);
  };
  for (let l = 0; l < LAGS; l++) {
    const first = wave.fromMs + heard.heardFrom - startedAt - (LEAST_MS + l * SLOT_MS);
    if (first + a * SLOT_MS < wave.fromMs || first + b * SLOT_MS > wave.toMs) continue;
    const from = Math.ceil(first / bar + a / perBar);
    const to = Math.min(means.length, Math.floor(first / bar + b / perBar));
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    let x0 = Math.max(a, from * perBar - first / SLOT_MS);
    let p0 = read(sums, x0), c0 = read(counts, x0);
    for (let k = from; k < to; k++) {
      x0 += perBar;
      const p1 = read(sums, Math.min(b, x0)), c1 = read(counts, Math.min(b, x0));
      const slots = c1 - c0;
      if (slots > perBar * 0.9) {
        const x = Math.sqrt(Math.max(0, p1 - p0) / slots);
        const y = means[k] ?? 0;
        n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      }
      p0 = p1; c0 = c1;
    }
    if (n < LEAST_BARS) continue;
    const vx = sxx - (sx * sx) / n, vy = syy - (sy * sy) / n;
    // A level that never moves, silence above all, looks like nothing.
    if (vx > 1e-6 * sxx && vy > 1e-6 * syy) out[l] = (sxy - (sx * sy) / n) / Math.sqrt(vx * vy);
  }
  return out;
}

const topOf = (scores: Float32Array, skipFrom = LAGS, skipTo = -1) => {
  let at = -1;
  for (let l = 0; l < LAGS; l++) if ((l < skipFrom || l > skipTo) && (at < 0 || scores[l]! > scores[at]!)) at = l;
  return at;
};

/** The place in the song that sounds most like what was heard, or null when
 *  there is nothing to match: no means, too few bars, or no sound. */
export function matchHeard(heard: HeardLevels, wave: SongWave, startedAt: number): Match | null {
  const { means } = wave;
  const n = heard.power.length;
  if (!means || !n) return null;
  const sums = new Float64Array(n + 1), counts = new Float64Array(n + 1);
  heard.power.forEach((p, i) => {
    sums[i + 1] = sums[i]! + Math.max(0, p);
    counts[i + 1] = counts[i]! + (p < 0 ? 0 : 1);
  });
  const over = (a: number, b: number) => likeness(heard, sums, counts, wave, means, startedAt, a, b);
  const all = over(0, n);
  const best = topOf(all);
  const score = all[best]!;
  if (score <= 0) return null;
  const near = NEAR_MS / SLOT_MS;
  const lead = score - Math.max(0, all[topOf(all, best - near, best + near)]!);
  const half = n >> 1;
  const agreed = score >= CLEAR_MATCH && [over(0, half), over(half, n)].every(part => {
    const here = Math.max(part[best - 1] ?? -1, part[best]!, part[best + 1] ?? -1);
    return here > 0 && here >= part[topOf(part)]! - HALF_SLACK;
  });
  return { offset: LEAST_MS + best * SLOT_MS, score, lead, agreed };
}

/** Whether this window, alone, could name a place nobody expected. */
export function isSure(m: Match, seconds: number): boolean {
  if (seconds < CONFIRM_SEC || !m.agreed) return false;
  if (m.score >= CLEAR_MATCH && m.lead >= CLEAR_LEAD) return true;
  if (seconds < SURE_SEC) return false;
  const grown = Math.min(1, (seconds - SURE_SEC) / (FULL_SEC - SURE_SEC));
  return m.score >= SURE_MATCH && m.lead >= LEAD_SHORT + (LEAD_FULL - LEAD_SHORT) * grown;
}

/* ── What is known ─────────────────────────────────────────────────── */

/** Songs whose offset the next song's is taken from. */
const SONGS_KEPT = 5;
/** Windows that must agree against an offset many have confirmed. */
const MOST_DOUBTS = 3;

/** The offset of one connection: this song's own, else the middle one of the
 *  songs before it. A new connection is a new one of these. */
export class LearntOffset {
  private songs: { id: string; offset: number }[] = [];
  private confirmed = 0;
  private doubts: number[] = [];
  private id: string | null = null;

  /** `before`: what an earlier connection to this stream learnt. Drawn from the
   *  start, and given up for the first window that is sure of another place. */
  constructor(private readonly before: number | null = null) {}

  /** The song now drawn. What is still in doubt belongs to the last one. */
  song(id: string | null): void {
    if (id === this.id) return;
    this.id = id;
    this.confirmed = 0;
    this.doubts = [];
  }

  private get own() { return this.songs.find(s => s.id === this.id); }

  /** null: nothing learnt on this connection. */
  get offset(): number | null {
    if (this.own) return this.own.offset;
    const sorted = this.songs.map(s => s.offset).sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    if (!sorted.length) return this.before;
    return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  }

  /** The station corrected this song's start by `ms`. The sound did not move, so
   *  an offset heard in this song takes it back. Whether there was one. */
  startMoved(ms: number): boolean {
    const { own } = this;
    if (own) own.offset -= ms;
    this.doubts = this.doubts.map(d => d - ms);
    return own != null;
  }

  /** The audio stopped for a moment, so what was confirmed may be off by as much. */
  shaken(): void {
    this.confirmed = 0;
    this.doubts = [];
  }

  /** `settled`: look again in a while. `doubt`: a window contradicted what is
   *  known, look again now. `open`: this window says nothing yet. */
  hear(m: Match, seconds: number): 'settled' | 'doubt' | 'open' {
    const known = this.offset;
    if (known != null && seconds >= CONFIRM_SEC && m.score >= LEAST_MATCH && Math.abs(m.offset - known) <= NEAR_MS) {
      return this.keep(m.offset);
    }
    if (known != null && !this.songs.length && seconds >= CONFIRM_SEC && m.score >= SURE_MATCH && m.agreed && Math.abs(m.offset - known) <= VISIT_MS) {
      return this.keep(m.offset);
    }
    if (!isSure(m, seconds)) return 'open';
    if (known == null) return this.keep(m.offset);
    // In a row, and all of one place: any other starts the count again.
    if (this.doubts.some(d => Math.abs(d - m.offset) > NEAR_MS / 2)) this.doubts = [];
    this.doubts.push(m.offset);
    const needed = this.own ? Math.min(MOST_DOUBTS, this.confirmed + 1) : Math.min(2, this.songs.length + 1);
    return this.doubts.length < needed ? 'doubt' : this.keep(m.offset);
  }

  private keep(offset: number): 'settled' {
    const known = this.offset;
    // A new place starts with no more than its own word.
    this.confirmed = known != null && Math.abs(offset - known) > NEAR_MS ? 1 : this.confirmed + 1;
    this.doubts = [];
    if (this.own) this.own.offset = offset;
    else if (this.id != null) this.songs = [...this.songs, { id: this.id, offset }].slice(-SONGS_KEPT);
    return 'settled';
  }
}

/* ── When to listen ────────────────────────────────────────────────── */

const HEAD_MS = 8_000;
const TAIL_MS = 10_000;

/** How long until a window may begin that stays clear of both ends of the song,
 *  or null when none can any more, or its bars are too long for one to decide. */
export function listenIn(wave: SongWave, startedAt: number, offset: number | null, now: number): number | null {
  if (!wave.means || (wave.durationMs / wave.means.length) * LEAST_BARS * 2 > FULL_SEC * 1000) return null;
  const heard = now - startedAt - (offset ?? 0);
  const last = wave.toMs - wave.fromMs - TAIL_MS - CONFIRM_SEC * 1000;
  return Math.max(heard, HEAD_MS) > last ? null : Math.max(0, HEAD_MS - heard);
}

/** Until the next window: after one that settled something, and after each in a
 *  row that ran its whole length and did not. */
export const REST_MS = 45_000;
export const RETRY_MS = [2_000, 5_000, 15_000] as const;
/** A growing window is judged again after this much more, seconds. */
const JUDGE_EVERY_SEC = 2;
/** Nothing but zeros for this long is a muted player or a dead analyser (Safari). */
const SILENT_SEC = 2;

/** One connection's listening: windows of what is heard, and what they taught. */
export class WaveSync {
  readonly learnt: LearntOffset;
  private readonly heard = new HeardLevels();
  private judged = 0;
  private failed = 0;

  constructor(before: number | null = null) { this.learnt = new LearntOffset(before); }

  /** A window is under way. */
  get listening(): boolean { return this.heard.seconds > 0; }

  /** Drop the window under way: the sound it holds no longer runs into what follows. */
  drop(): void {
    this.heard.clear();
    this.judged = 0;
  }

  /** One read of the analyser (HeardLevels.add). null: go on reading. A number:
   *  this window is over, begin the next in so many ms. */
  read(wave: SongWave, startedAt: number, samples: Float32Array, sampleRate: number, endSec: number, heardAt: number): number | null {
    const { heard } = this;
    heard.add(samples, sampleRate, endSec, heardAt);
    const { seconds } = heard;
    if (seconds < this.judged) this.judged = 0;
    const silent = seconds >= SILENT_SEC && !heard.power.some(p => p > 0);
    if (!silent && (seconds < CONFIRM_SEC || seconds - this.judged < JUDGE_EVERY_SEC)) return null;
    this.judged = seconds;
    const match = silent ? null : matchHeard(heard, wave, startedAt);
    const verdict = match ? this.learnt.hear(match, seconds) : 'open';
    if (!silent && verdict === 'open' && seconds < FULL_SEC) return null;
    this.drop();
    if (verdict !== 'open') this.failed = 0;
    if (verdict === 'settled') return REST_MS;
    if (verdict === 'doubt') return 0;
    return RETRY_MS[Math.min(this.failed++, RETRY_MS.length - 1)]!;
  }
}

/* ── Between visits ────────────────────────────────────────────────── */

/** One entry per stream format: they sit seconds apart, and each by about the
 *  same amount from one connection to the next. */
const KEPT_KEY = 'subwave-wave-offset:';
const formatOf = (src: string) => /\.([a-z0-9]+)(?:[?#]|$)/i.exec(src)?.[1]?.toLowerCase() ?? '';

export function rememberedOffset(store: Pick<Storage, 'getItem'>, src: string): number | null {
  const kept = store.getItem(KEPT_KEY + formatOf(src));
  const ms = kept ? Number(kept) : NaN;
  return ms >= LEAST_MS && ms <= MOST_MS ? ms : null;
}

export function rememberOffset(store: Pick<Storage, 'setItem'>, src: string, offset: number): void {
  store.setItem(KEPT_KEY + formatOf(src), String(Math.round(offset)));
}

/* ── What is drawn ─────────────────────────────────────────────────── */

const GLIDE_MS = 500;

/** The offset as drawn: a correction glides in, so the line never jumps. */
export class DrawnOffset {
  private from = 0;
  private to = 0;
  private since = -Infinity;

  at(now: number): number {
    const t = Math.min(1, Math.max(0, (now - this.since) / GLIDE_MS));
    return this.to + (this.from - this.to) * (1 - t) ** 3;
  }

  set(offset: number, now: number, glide: boolean): void {
    if (offset === this.to && glide) return;
    this.from = glide ? this.at(now) : offset;
    this.to = offset;
    this.since = now;
  }
}
