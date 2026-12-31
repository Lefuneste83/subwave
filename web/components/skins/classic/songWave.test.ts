// The classic skin's waveform: the span drawn, the bars, the playhead and what
// the band shows across a song change.
//
// Run: npm test -- songWave

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NowPlayingPeaks } from '@/lib/schemas.generated';
import { FADE_MS, WAVE_POINTS, askAgainMs, bandFace, barGrid, heardShare, songWave, waveBars } from './songWave';

const answer = (over: Partial<NowPlayingPeaks> = {}): NowPlayingPeaks => ({
  id: 'a', play: 'on-air', peaks: [0.1, 0.2, 0.9, 0.4, 0.5, 0.3, 0.8, 0.6, 0.7, 0.05],
  durationMs: 10_000, scale: 'rms', cueInMs: null, cueOutMs: null, ...over,
});
const list = (bars: ArrayLike<number>) => Array.from(bars, v => Math.round(v * 100) / 100);

test('the span is the one this play airs; a null cue is the file\'s own end', () => {
  const span = (over: Partial<NowPlayingPeaks>) => { const w = songWave(answer(over))!; return [w.fromMs, w.toMs]; };
  assert.deepEqual(span({}), [0, 10_000]);
  assert.deepEqual(span({ cueInMs: 2000 }), [2000, 10_000]);
  assert.deepEqual(span({ cueInMs: 2000, cueOutMs: 7000 }), [2000, 7000]);
  assert.deepEqual(span({ cueOutMs: 99_000 }), [0, 10_000], 'never past the file');
});

test('no waveform without levels, without a length, or on a scale it does not know', () => {
  assert.equal(songWave(answer({ peaks: null, reason: 'not-measured' })), null);
  assert.equal(songWave(answer({ peaks: [1] })), null);
  assert.equal(songWave(answer({ peaks: [0, 0, 0] })), null, 'a silent file');
  assert.equal(songWave(answer({ durationMs: undefined })), null);
  assert.equal(songWave(answer({ cueInMs: 9500 })), null, 'half a second');
  assert.equal(songWave(answer({ scale: 'phon' })), null);
  assert.equal(songWave(answer({ scale: undefined })), null);
  assert.ok(songWave(answer({ scale: 'loudness' })), 'the curve is a song\'s real shape too');
});

test('a bar is the loudest level it covers, and only the aired span is drawn', () => {
  assert.deepEqual(list(waveBars(songWave(answer())!, 10).top), [0.1, 0.2, 0.9, 0.4, 0.5, 0.3, 0.8, 0.6, 0.7, 0.05]);
  assert.deepEqual(list(waveBars(songWave(answer())!, 5).top), [0.2, 0.9, 0.5, 0.8, 0.7]);
  assert.deepEqual(list(waveBars(songWave(answer())!, 2).top), [0.9, 0.8]);
  const cut = songWave(answer({ cueInMs: 3000, cueOutMs: 6000 }))!;
  assert.deepEqual(list(waveBars(cut, 3).top), [0.4, 0.5, 0.3], 'the 0.9 before the cue-in is never heard');
  assert.deepEqual(list(waveBars(cut, 6).top), [0.4, 0.4, 0.5, 0.5, 0.3, 0.3], 'narrower than a level');
  assert.deepEqual(list(waveBars(cut, 1).top), [0.5]);
});

test('with means, a bar has a body inside its top, both drawn with more contrast', () => {
  const peaks = [0.9, 0.9, 1, 1, 0.5, 0.5];
  const wave = songWave(answer({ peaks, means: [0.2, 0.2, 0.6, 0.6, 0.45, 0.45], durationMs: 6000 }))!;
  const { top, body } = waveBars(wave, 3);
  const drawn = (v: number) => v ** 1.5;
  assert.deepEqual(list(top), list([0.9, 1, 0.5].map(drawn)));
  // The fullest bar, 0.6, is lifted by the most allowed, 1.5; the last one stops at its top.
  assert.deepEqual(list(body!), list([0.3, 0.9, 0.5].map(drawn)));
  // Means are powers averaged, not levels.
  assert.deepEqual(list(waveBars(songWave(answer({ peaks: [1, 1], means: [0.92, 0], durationMs: 2000 }))!, 1).body!), list([0.92].map(drawn)));
  // A song already full is not lifted past its own level.
  assert.deepEqual(list(waveBars(songWave(answer({ peaks: [1, 1], means: [0.95, 0.4], durationMs: 2000 }))!, 2).body!), list([0.95, 0.4].map(drawn)));
});

test('without means, or with a count that does not match, the top is drawn alone, as measured', () => {
  for (const means of [undefined, [0.1, 0.2]]) {
    const bars = waveBars(songWave(answer({ means }))!, 10);
    assert.equal(bars.body, null);
    assert.equal(list(bars.top)[2], 0.9);
  }
});

test('bars are whole device pixels with a gap, two to three CSS pixels apart, and never past the ceiling', () => {
  for (const dpr of [1, 1.25, 1.5, 2]) {
    for (const css of [320, 390, 1280, 2560]) {
      const g = barGrid(Math.round(css * dpr), dpr);
      const at = `${css}@${dpr}`;
      assert.ok(Number.isInteger(g.pitch) && Number.isInteger(g.bar), at);
      assert.ok(g.pitch / dpr >= 2 && g.pitch / dpr <= 3, at);
      assert.ok(g.bar >= 1 && g.bar < g.pitch, at);
      assert.ok(g.width <= css * dpr && css * dpr - g.width < g.pitch, `${at} fills the band`);
    }
  }
  const wall = barGrid(15_360, 2);
  assert.ok(wall.count <= WAVE_POINTS && wall.count > WAVE_POINTS * 0.9);
  assert.equal(barGrid(1, 1).count, 1);
});

test('the playhead runs over the aired span on the listener\'s clock', () => {
  const wave = songWave(answer({ cueInMs: 2000, cueOutMs: 7000 }))!;
  const started = 1_000_000;
  assert.equal(heardShare(wave, started, started), 0, 'the first thing heard is the left edge');
  assert.equal(heardShare(wave, started, started + 2500), 0.5);
  assert.equal(heardShare(wave, started, started + 5000), 1);
  assert.equal(heardShare(wave, started, started + 60_000), 1);
  assert.equal(heardShare(wave, started, started - 3000), 0, 'a start still ahead of the listener');
  assert.equal(heardShare(wave, null, started), 0);
});

test('across a song change the last waveform fades out before the next lands', () => {
  const face = (status: 'asking' | 'none' | 'wave', sinceLeftMs: number | null, tunedIn = true) => bandFace({ tunedIn, status, sinceLeftMs });
  // The answer is back at once, and still waits for the fade.
  assert.deepEqual(face('wave', 80), { face: 'gap', againMs: FADE_MS - 80 });
  assert.deepEqual(face('wave', FADE_MS), { face: 'wave', againMs: null });
  // No answer yet: the band waits, then the strip steps in.
  assert.equal(face('asking', 500).face, 'gap');
  assert.deepEqual(face('asking', 500 + face('asking', 500).againMs!), { face: 'strip', againMs: null });
  // A song the station hasn't measured: the strip, as soon as the fade is over.
  assert.equal(face('none', 10).face, 'gap');
  assert.equal(face('none', FADE_MS).face, 'strip');
  // Nothing was up before: no wait.
  assert.equal(face('asking', null).face, 'strip');
  assert.equal(face('wave', null).face, 'wave');
  // Not tuned in: always the resting strip.
  for (const s of ['asking', 'none', 'wave'] as const) assert.deepEqual(face(s, 10, false), { face: 'strip', againMs: null });
});

test('asked again only for no answer or a forecast, and not for ever', () => {
  assert.equal(askAgainMs(answer(), 0), null);
  assert.equal(askAgainMs(answer({ play: 'recent' }), 0), null);
  assert.equal(askAgainMs(answer({ peaks: null, reason: 'not-measured' }), 0), null);
  assert.equal(askAgainMs('gone', 0), null);
  for (const open of [null, answer({ play: 'next' })]) {
    const waits = [0, 1, 2].map(n => askAgainMs(open, n)!);
    assert.ok(waits[0]! >= 5000 && waits[1]! > waits[0]! && waits[2]! > waits[1]!);
    assert.equal(askAgainMs(open, 3), null);
  }
});
