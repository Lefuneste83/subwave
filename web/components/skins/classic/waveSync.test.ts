// Finding the listener's place in the song by ear: the levels read off the audio,
// the match, what a window may change, and when to listen. The heard levels and
// the song's bars are real (waveSync.fixture.ts).
//
// Run: npm test -- waveSync

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SongWave } from './songWave';
import { BAR_MS, HEARD, HEARD_FROM_MS, MEANS } from './waveSync.fixture';
import { DrawnOffset, FULL_SEC, HeardLevels, LearntOffset, REST_MS, RETRY_MS, WaveSync, isSure, listenIn, matchHeard, type Match, rememberOffset, rememberedOffset } from './waveSync';

const RATE = 8000;
const FRAME = RATE / 40;
const T0 = 1_800_000_000_000;

const wave = (means: number[] = MEANS, barMs = BAR_MS): SongWave => {
  const durationMs = means.length * barMs;
  return { id: 'a', peaks: means, means, durationMs, fromMs: 0, toMs: durationMs };
};
/** The clock's start for a station whose clock runs `offset` ms ahead of the sound. */
const startFor = (offset: number) => T0 - HEARD_FROM_MS - offset;
/** Sound at these levels, one every 25 ms. */
const sound = (levels: readonly number[]) =>
  Float32Array.from({ length: levels.length * FRAME }, (_, i) => (levels[Math.floor(i / FRAME)] ?? 0) * (i % 2 ? 1 : -1));

/** Reads as the page makes them: 85 ms of samples, every `waits()` ms. */
function* reads(pcm: Float32Array, waits: () => number = () => 40) {
  for (let ms = 85; ms * (RATE / 1000) <= pcm.length; ms += waits()) {
    const end = Math.floor(ms * (RATE / 1000));
    yield { samples: pcm.slice(end - 680, end), endSec: 50 + end / RATE, heardAt: T0 + (end / RATE) * 1000 };
  }
}
function hear(levels: readonly number[], waits?: () => number): HeardLevels {
  const heard = new HeardLevels();
  for (const r of reads(sound(levels), waits)) heard.add(r.samples, RATE, r.endSec, r.heardAt);
  return heard;
}
const lateTimers = () => { let n = 0; return () => (n++ % 23 === 22 ? 230 : 40 + (n * 7) % 19); };
const close = (a: number, b: number, by: number, what = '') => assert.ok(Math.abs(a - b) <= by, `${what} ${a} is not within ${by} of ${b}`);

test('levels are cut on the audio clock: a late read shifts none, a missed one leaves a hole', () => {
  const steady = hear(HEARD.slice(0, 400));
  assert.ok(steady.power.length >= 397);
  steady.power.slice(0, 397).forEach((p, i) => close(Math.sqrt(p), HEARD[i]!, 1e-3, `slot ${i}`));
  close(steady.heardFrom, T0, 1);
  const late = hear(HEARD.slice(0, 400), lateTimers());
  const holes = late.power.filter(p => p < 0).length;
  assert.ok(holes > 0 && holes < late.power.length * 0.2, `${holes} holes`);
  late.power.forEach((p, i) => { if (p >= 0) close(Math.sqrt(p), HEARD[i]!, 1e-3, `slot ${i}`); });
});

test('an audio clock that stopped starts the levels again', () => {
  const heard = hear(HEARD.slice(0, 200));
  heard.add(new Float32Array(680), RATE, 60, T0 + 15_000);
  assert.ok(heard.seconds < 0.1);
});

test('a real stream is placed to 40 ms, however wrong the clock, at any volume, on late timers', () => {
  for (const offset of [-3000, 0, 740, 3650, 8000, 14_000]) {
    for (const volume of [1, 0.05]) {
      const m = matchHeard(hear(HEARD.slice(0, 960).map(v => v * volume), lateTimers()), wave(), startFor(offset))!;
      close(m.offset, offset, 40, `clock ahead by ${offset}`);
      assert.ok(isSure(m, 24), JSON.stringify(m));
    }
  }
});

test('nothing is matched outside the span the play airs, or past the furthest offset', () => {
  const heard = hear(HEARD.slice(0, 480));
  const place = (song: SongWave, startedAt = startFor(0)) => matchHeard(heard, song, startedAt)!.offset;
  close(place(wave()), 0, 40);
  assert.ok(place({ ...wave(), toMs: HEARD_FROM_MS + 11_000 }) > 900, 'it would end past the cue-out');
  assert.ok(place({ ...wave(), fromMs: HEARD_FROM_MS + 1000 }, startFor(0) + HEARD_FROM_MS + 1000) < -900, 'it would begin before the cue-in');
  assert.ok(!isSure(matchHeard(heard, wave(), startFor(30_000))!, 12));
});

test('silence, a level that never moves, and a song without means match nothing', () => {
  assert.equal(matchHeard(hear(HEARD.slice(0, 480).map(() => 0)), wave(), startFor(0)), null);
  assert.equal(matchHeard(hear(HEARD.slice(0, 480).map(() => 0.4)), wave(), startFor(0)), null);
  assert.equal(matchHeard(hear(HEARD.slice(0, 480)), { ...wave(), means: null }, startFor(0)), null);
});

test('a voice over the music, or another song under it, is never sure', () => {
  const talk = HEARD.map((v, i) => Math.hypot(v * 0.26, 0.5 * Math.max(0, Math.sin(i * 0.58) + 0.6 * Math.sin(i * 0.2))));
  const half = HEARD.map((v, i) => (i > 480 ? talk[i]! : v));
  const mixed = HEARD.map((v, i) => Math.hypot(v, HEARD[(i * 7 + 311) % HEARD.length]!));
  for (const [name, levels] of Object.entries({ talk, half, mixed })) {
    for (const sec of [12, 16, 24]) assert.ok(!isSure(matchHeard(hear(levels.slice(0, sec * 40)), wave(), startFor(3000))!, sec), `${name} ${sec}s`);
  }
});

test('a loop that repeats exactly names no place', () => {
  const loop = Array.from({ length: 960 }, (_, i) => 0.3 + 0.6 * Math.exp(-(i % 80) / 9));
  const bars = Array.from({ length: 600 }, (_, k) => Math.sqrt([0, 1, 2, 3].reduce((s, j) => s + loop[(k * 4 + j) % 960]! ** 2, 0) / 4));
  const m = matchHeard(hear(loop), wave(bars, 100), T0 - 30_000)!;
  assert.ok(m.score > 0.95 && m.lead < 0.01, JSON.stringify(m));
  assert.ok(!isSure(m, 24));
});

test('a window whose halves lie in two places does not agree', () => {
  // The second half comes a bar of the music early, as after a skip in the sound.
  const beat = Array.from({ length: 1200 }, (_, i) => 0.3 + 0.6 * Math.exp(-(i % 80) / 9) + 0.04 * Math.sin(i / 37) + 0.03 * Math.sin(i / 11.3));
  const bars = Array.from({ length: 300 }, (_, k) => Math.sqrt([0, 1, 2, 3].reduce((s, j) => s + beat[k * 4 + j]! ** 2, 0) / 4));
  const start = T0 - 4000;
  const whole = matchHeard(hear(beat.slice(160, 1120)), wave(bars, 100), start)!;
  assert.ok(whole.agreed && whole.score > 0.99, JSON.stringify(whole));
  const jumped = matchHeard(hear([...beat.slice(160, 640), ...beat.slice(720, 1200)]), wave(bars, 100), start)!;
  assert.ok(jumped.score >= 0.95 && !jumped.agreed, JSON.stringify(jumped));
});

test('sure asks for length, likeness, both halves, and a lead that a longer window may have less of', () => {
  const good: Match = { offset: 0, score: 0.98, lead: 0.07, agreed: true };
  assert.ok(isSure(good, 12));
  assert.ok(!isSure(good, 11));
  assert.ok(!isSure({ ...good, score: 0.94 }, 24));
  assert.ok(!isSure({ ...good, agreed: false }, 24));
  assert.ok(!isSure({ ...good, lead: 0.03 }, 12) && isSure({ ...good, lead: 0.03 }, 24));
  assert.ok(!isSure({ ...good, lead: 0.02 }, 24));
  // Far clear of every other place, a likeness of 0.86 and 8 s are enough.
  const clear: Match = { offset: 0, score: 0.86, lead: 0.16, agreed: true };
  assert.ok(isSure(clear, 8));
  assert.ok(!isSure(clear, 7) && !isSure({ ...clear, score: 0.84 }, 24) && !isSure({ ...clear, lead: 0.14 }, 24) && !isSure({ ...clear, agreed: false }, 24));
});

const at = (offset: number, over: Partial<Match> = {}): Match => ({ offset, score: 0.98, lead: 0.1, agreed: true, ...over });
const learnt = (...offsets: number[]) => {
  const l = new LearntOffset();
  offsets.forEach((o, i) => { l.song(`s${i}`); while (l.hear(at(o), 24) !== 'settled'); });
  return l;
};

test('nothing known: only a sure window is taken', () => {
  const l = new LearntOffset();
  l.song('a');
  assert.equal(l.offset, null);
  assert.equal(l.hear(at(3700, { lead: 0.01 }), 24), 'open');
  assert.equal(l.offset, null);
  assert.equal(l.hear(at(3700), 24), 'settled');
  assert.equal(l.offset, 3700);
});

test('a window that lands on what is known refines it, with no lead asked', () => {
  const l = learnt(3700);
  assert.equal(l.hear(at(3625, { lead: 0, agreed: false }), 8), 'settled');
  assert.equal(l.offset, 3625);
  assert.equal(l.hear(at(3700, { score: 0.8 }), 8), 'open', 'too unlike the song');
  assert.equal(l.hear(at(3700), 6), 'open', 'too short');
  assert.equal(l.offset, 3625);
});

test('a well confirmed offset falls only to three windows in a row naming one other place', () => {
  const l = learnt(3700);
  for (let i = 0; i < 4; i++) l.hear(at(3700), 8);
  assert.equal(l.hear(at(5600), 24), 'doubt');
  assert.equal(l.hear(at(5600), 24), 'doubt');
  assert.equal(l.hear(at(3700), 8), 'settled', 'back on it: the count is off');
  assert.equal(l.hear(at(5600), 24), 'doubt');
  assert.equal(l.hear(at(5625), 24), 'doubt');
  assert.equal(l.hear(at(1800), 24), 'doubt', 'another place starts it again');
  assert.equal(l.hear(at(5600), 24), 'doubt');
  assert.equal(l.hear(at(5600), 24), 'doubt');
  assert.equal(l.offset, 3700);
  assert.equal(l.hear(at(5600), 24), 'settled');
  assert.equal(l.offset, 5600);
  assert.equal(l.hear(at(3700), 24), 'doubt', 'the new place holds, on two windows so far');
  assert.equal(l.hear(at(3700), 24), 'settled');
});

test('the next song starts from the middle of the songs before it, and moves off it on two windows', () => {
  const l = learnt(3700, 3550);
  l.song('next');
  assert.equal(l.offset, 3625);
  assert.equal(l.hear(at(3725), 8), 'settled', 'its own, a little off');
  l.song('odd');
  assert.equal(l.offset, 3700);
  assert.equal(l.hear(at(2600), 24), 'doubt');
  assert.equal(l.hear(at(2600), 24), 'settled');
  assert.equal(l.offset, 2600);
  l.song('after');
  assert.equal(l.offset, 3625, 'one odd song does not lead the rest astray');
  // Only the last five count.
  const long = learnt(100, 100, 100, 100, 100, 4000, 4000, 4000);
  long.song('x');
  assert.equal(long.offset, 4000);
});

test('a start the station corrects moves the offset heard in this song, not one carried into it', () => {
  const l = learnt(3700);
  assert.equal(l.startMoved(400), true);
  assert.equal(l.offset, 3300);
  l.song('b');
  assert.equal(l.startMoved(400), false);
  assert.equal(l.offset, 3300);
});

test('a stream starts from what it last learnt, and one sure window corrects it', () => {
  const l = new LearntOffset(6200);
  l.song('a');
  assert.equal(l.offset, 6200);
  assert.equal(l.hear(at(6150, { lead: 0, agreed: false }), 8), 'settled');
  const near = (over: Partial<Match>, sec = 8, by = 500) => {
    const visit = new LearntOffset(6200);
    visit.song('a');
    return visit.hear(at(6200 + by, { lead: 0, ...over }), sec);
  };
  assert.equal(near({}), 'settled', 'half a second off, with no lead over the next bar');
  assert.equal(near({}, 7), 'open');
  assert.equal(near({}, 8, 900), 'open');
  assert.equal(near({ score: 0.94 }), 'open');
  assert.equal(near({ agreed: false }), 'open');
  const heard = learnt(6200);
  heard.song('next');
  assert.equal(heard.hear(at(6700, { lead: 0 }), 24), 'open', 'heard on this connection: it takes more');
  const moved = new LearntOffset(6200);
  moved.song('a');
  assert.equal(moved.hear(at(3900), 24), 'settled');
  moved.song('b');
  assert.equal(moved.offset, 3900, 'and what was remembered is out of it');
});

test('each stream format is remembered on its own, and a value that makes no sense is not', () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  rememberOffset(store, 'https://radio.example/stream.mp3?t=1-2', 3950.4);
  rememberOffset(store, 'https://radio.example/stream.flac?t=1-3', 6200);
  assert.equal(rememberedOffset(store, 'https://radio.example/stream.mp3?t=9-9'), 3950);
  assert.equal(rememberedOffset(store, 'https://radio.example/stream.flac'), 6200);
  assert.equal(rememberedOffset(store, 'https://radio.example/stream.opus'), null);
  for (const bad of ['', 'x', '-9000', '99999']) {
    for (const k of kept.keys()) kept.set(k, bad);
    assert.equal(rememberedOffset(store, 'https://radio.example/stream.mp3'), null, bad);
  }
});

test('after the sound ran dry, one sure window is enough', () => {
  const l = learnt(3700);
  for (let i = 0; i < 4; i++) l.hear(at(3700), 8);
  l.shaken();
  assert.equal(l.offset, 3700);
  assert.equal(l.hear(at(5900), 24), 'settled');
  assert.equal(l.offset, 5900);
});

test('a listening settles, then rests; one that can not backs off; a silent one ends at once', () => {
  const run = (sync: WaveSync, levels: readonly number[]) => {
    for (const r of reads(sound(levels))) {
      const wait = sync.read(wave(), startFor(3650), r.samples, RATE, r.endSec, r.heardAt);
      if (wait != null) return { wait, sec: r.endSec - 50 };
    }
    return null;
  };
  const sync = new WaveSync();
  sync.learnt.song('a');
  const first = run(sync, HEARD)!;
  assert.equal(first.wait, REST_MS);
  close(sync.learnt.offset!, 3650, 40);
  assert.equal(sync.listening, false);
  const again = run(sync, HEARD)!;
  assert.ok(again.wait === REST_MS && again.sec < 9, `confirmed in ${again.sec} s`);

  const noise = Array.from({ length: 1040 }, (_, i) => 0.2 + ((i * 7919) % 101) / 200);
  assert.deepEqual([1, 2, 3, 4].map(() => run(sync, noise)!.wait), [...RETRY_MS, RETRY_MS[2]]);
  assert.ok(run(sync, noise)!.sec >= FULL_SEC);
  close(sync.learnt.offset!, 3650, 40, 'and nothing is lost');
  const silent = run(sync, HEARD.map(() => 0))!;
  assert.ok(silent.wait === RETRY_MS[2] && silent.sec < 3);
});

test('no window near either end of the song, on the listener\'s own clock', () => {
  const song = { ...wave(Array.from({ length: 2000 }, () => 0.5), 150), fromMs: 10_000, toMs: 280_000 };
  assert.equal(listenIn(song, T0, null, T0), 8000);
  assert.equal(listenIn(song, T0, 4000, T0 + 8000), 4000, 'the clock is ahead: that much later');
  assert.equal(listenIn(song, T0, null, T0 + 8000), 0);
  assert.equal(listenIn(song, T0, null, T0 + 252_000), 0, 'its last moment: 8 s, then 10 clear');
  assert.equal(listenIn(song, T0, null, T0 + 252_001), null);
  assert.equal(listenIn({ ...song, toMs: 35_000 }, T0, null, T0), null, 'too short a song');
  assert.equal(listenIn({ ...song, means: null }, T0, null, T0 + 90_000), null);
  assert.equal(listenIn({ ...song, durationMs: 3_600_000, toMs: 3_600_000 }, T0, null, T0 + 90_000), null, 'an hour: bars too long to tell');
});

test('a correction glides once and lands; an unchanged one does not start again', () => {
  const d = new DrawnOffset();
  assert.equal(d.at(T0), 0);
  d.set(3700, T0, true);
  const seen = [0, 100, 200, 300, 400, 500, 900].map(ms => d.at(T0 + ms));
  assert.equal(seen[0], 0);
  assert.ok(seen.every((v, i) => i === 0 || v >= seen[i - 1]!));
  assert.equal(seen[5], 3700);
  const again = new DrawnOffset();
  again.set(3700, T0, true);
  again.set(3700, T0 + 400, true);
  assert.equal(again.at(T0 + 500), 3700);
  d.set(3500, T0 + 2000, false);
  assert.equal(d.at(T0 + 2000), 3500);
});
