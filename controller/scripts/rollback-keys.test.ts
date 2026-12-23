// The settings of the station's earlier Hot Mix, kept so that build can take
// the same state directory back. load() rebuilds `audio` key by key, so a key
// this build no longer reads would go at the first cold load and be gone from
// disk at the next save, whatever that save was about.
//
//   - every such key survives a cold load and an unrelated save, both ways;
//   - a show saved by the earlier build says "phrase-ready picks off" by
//     leaving the field out of a complete block: read as off, saved as off,
//     while a block that is not the earlier build's keeps the default (on).
// The whole return, with a library, is scripts/rollback-check.ts.
// Run: npm test -- rollback-keys

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const dir = createTempDir(join(tmpdir(), 'subwave-rollback-keys-'));
process.env.STATE_DIR = dir;
const settings = await import('../src/settings.js');
const store = await import('../src/settings/store.js');
const { repairHotMix } = await import('../src/schemas/show.js');
test.after(() => removeTempDir(dir));

const KEYS = [
  'hotMixTrustedBarsOnly', 'hotMixFourBeatBarsOnly', 'percussionPhaseStored', 'wholeTrackGridShadow',
  'barsOnMainSegment', 'barsFromKicks', 'beatThisTempo', 'unknownTempoTiming',
] as const;
const at = (name: string) => join(dir, name);
const read = (name: string) => JSON.parse(readFileSync(at(name), 'utf8'));
async function coldLoad() { store.setCache(null); await settings.load(); }

test('every earlier key survives a cold load and an unrelated save, on or off', async () => {
  await settings.load();
  await settings.update({ audio: { stemCacheGb: 15 } } as never);
  for (const on of [true, false]) {
    const saved = read('settings.json');
    for (const k of KEYS) saved.audio[k] = on;
    writeFileSync(at('settings.json'), JSON.stringify(saved));
    await coldLoad();
    await settings.update({ audio: { stemCacheGb: on ? 16 : 17 } } as never);
    const audio = read('settings.json').audio;
    for (const k of KEYS) assert.equal(audio[k], on, `${k} ${on}`);
  }
});

const EARLIER = { enabled: true, maxStepPct: 4, curve: [{ at: 0, bpm: 120 }], closeRequests: true, phraseBars: 8, phraseMix: true };

test('the earlier build\'s show block keeps what it said, through a save', async () => {
  assert.equal(repairHotMix(EARLIER).preferPhraseReady, false);
  assert.equal(repairHotMix({ ...EARLIER, preferPhraseReady: true }).preferPhraseReady, true);
  assert.equal(repairHotMix({ enabled: true }).preferPhraseReady, true, 'a partial block is not the earlier build\'s');
  assert.equal(repairHotMix({ ...EARLIER, phraseMix: undefined }).preferPhraseReady, true);

  const personaId = settings.get().personas[0]!.id;
  await settings.update({ shows: [{ id: 's_mix', name: 'Mix', personaId, hotMix: EARLIER }] } as never);
  const file = read('schedule.json');
  file.shows[0].hotMix = EARLIER;
  writeFileSync(at('schedule.json'), JSON.stringify(file));
  await coldLoad();
  await settings.update({ shows: settings.get().shows } as never);
  assert.deepEqual(read('schedule.json').shows[0].hotMix, { ...EARLIER, preferPhraseReady: false });
});
