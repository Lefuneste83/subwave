// Which stream the web player tunes, and when a listener is offered FLAC.
//
// Run: npm test -- streamMount

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { originForStation } from './stationOrigin';
import {
  NO_OGG, loadSoundQuality, losslessOffered, mountFor, oggSupport, saveSoundQuality, type MountFacts,
} from './streamMount';

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0';

const facts = (over: Partial<MountFacts> = {}): MountFacts => ({
  streams: originForStation('https://radio.example.com').streams,
  opusEnabled: true,
  flacEnabled: true,
  flacTitles: false,
  browser: { opus: true, flac: true },
  failed: { opus: false, flac: false },
  quality: 'lossless',
  ...over,
});

test('nobody gets FLAC unasked, and the choice wins over the Opus upgrade', () => {
  assert.equal(mountFor(facts({ quality: 'standard' })), 'opus');
  assert.equal(mountFor(facts({ quality: 'standard', opusEnabled: false })), 'mp3');
  assert.equal(mountFor(facts()), 'flac');
  assert.equal(mountFor(facts({ opusEnabled: false })), 'flac');
});

test('FLAC is offered only when the station and the browser both say so in full', () => {
  assert.equal(losslessOffered(facts()), true);
  const refusals: Partial<MountFacts>[] = [
    { flacEnabled: false }, { flacEnabled: null },
    { flacTitles: true }, { flacTitles: null },
    { browser: { opus: true, flac: false } },
    { streams: { ...facts().streams, flac: null } },
  ];
  for (const over of refusals) {
    assert.equal(losslessOffered(facts(over)), false, JSON.stringify(over));
    assert.equal(mountFor(facts(over)), 'opus', `the choice is passed over: ${JSON.stringify(over)}`);
  }
});

test('Opus as before: an explicit yes from the station, and a browser that plays it', () => {
  const standard = (over: Partial<MountFacts>) => mountFor(facts({ quality: 'standard', ...over }));
  assert.equal(standard({ opusEnabled: null }), 'mp3');
  assert.equal(standard({ browser: { opus: false, flac: true } }), 'mp3');
  assert.equal(standard({ streams: { ...facts().streams, opus: null } }), 'mp3');
  assert.equal(standard({ failed: { opus: true, flac: false } }), 'mp3');
});

test('a FLAC mount that failed is MP3 for the session, on either choice, and still on offer', () => {
  const failed = { opus: false, flac: true };
  assert.equal(mountFor(facts({ failed })), 'mp3');
  assert.equal(mountFor(facts({ failed, quality: 'standard' })), 'mp3');
  assert.equal(losslessOffered(facts({ failed })), true);
  assert.equal(mountFor(facts({ failed: { opus: true, flac: false } })), 'flac', 'a failed Opus says nothing about FLAC');
});

test('the browser has to answer probably, iOS gets neither, and Firefox gets FLAC but never Opus', () => {
  const says = (answer: string) => () => answer;
  assert.deepEqual(oggSupport(says('probably'), CHROME, false), { opus: true, flac: true });
  assert.deepEqual(oggSupport(says('maybe'), CHROME, false), NO_OGG);
  assert.deepEqual(oggSupport(says(''), CHROME, false), NO_OGG);
  assert.deepEqual(oggSupport(says('probably'), FIREFOX, false), { opus: false, flac: true });
  assert.deepEqual(oggSupport(says(''), FIREFOX, false), NO_OGG);
  assert.deepEqual(oggSupport(says('probably'), CHROME, true), NO_OGG);
  assert.deepEqual(oggSupport(t => (t === 'audio/ogg; codecs=flac' ? 'probably' : ''), CHROME, false), { opus: false, flac: true });
});

test('the choice is kept in this browser, standard when unset or unreadable', () => {
  const store = new Map<string, string>();
  const g = globalThis as { window?: unknown };
  assert.equal(loadSoundQuality(), 'standard', 'on the server');
  g.window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) } };
  try {
    assert.equal(loadSoundQuality(), 'standard');
    saveSoundQuality('lossless');
    assert.equal(loadSoundQuality(), 'lossless');
    saveSoundQuality('standard');
    assert.equal(loadSoundQuality(), 'standard');
    for (const k of store.keys()) store.set(k, 'hi-res');
    assert.equal(loadSoundQuality(), 'standard');
    g.window = { get localStorage() { throw new Error('blocked'); } };
    assert.equal(loadSoundQuality(), 'standard');
    assert.doesNotThrow(() => saveSoundQuality('lossless'));
  } finally {
    delete g.window;
  }
});
