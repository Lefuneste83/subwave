import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { losslessGivesWay, TROUBLE_WINDOW_MS, withTrouble } from './losslessTrouble';

const after = (...at: number[]) => at.reduce<number[]>((times, t) => withTrouble(times, t), []);

test('three interruptions close together give way, one or two do not', () => {
  assert.equal(losslessGivesWay(after(0)), false);
  assert.equal(losslessGivesWay(after(0, 5_000)), false);
  assert.equal(losslessGivesWay(after(0, 5_000, 10_000)), true);
});

test('a gap now and then over a long listen never adds up', () => {
  const hours = Array.from({ length: 50 }, (_, i) => i * (TROUBLE_WINDOW_MS / 2 + 1));
  assert.equal(losslessGivesWay(after(...hours)), false);
});

test('the player counts FLAC only: MP3 is heavier than Opus', () => {
  const src = readFileSync(new URL('../hooks/usePlayer.ts', import.meta.url), 'utf8');
  assert.match(src, /if \(tunedRef\.current !== 'flac'\) return false;\s+troubleRef\.current = withTrouble/);
});
