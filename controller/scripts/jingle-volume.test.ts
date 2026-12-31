// Run: npm test -- jingle-volume
//
// The jingle volume (jingleGainDb): what a save accepts, and that every route a
// jingle takes to the mixer carries it, with 0 leaving the old bytes.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const root = createTempDir('jingle-volume-');
process.env.STATE_DIR = root;
mkdirSync(join(root, 'jingles'), { recursive: true });
writeFileSync(join(root, 'jingles', 'a.wav'), 'audio');
writeFileSync(join(root, 'jingles.json'), JSON.stringify({ items: { 'a.wav': { text: 'A' } } }));
writeFileSync(join(root, 'settings.json'), JSON.stringify({ jingleGainDb: 40 }));

const settings = await import('../src/settings.js');
const jingles = await import('../src/broadcast/jingles.js');
const { startJingleShowSync } = await import('../src/broadcast/jingle-show-sync.js');
const { voiceUri } = await import('../src/broadcast/queue/voice-io.js');
after(() => removeTempDir(root));

const m3u = () => readFileSync(join(root, 'jingles.m3u'), 'utf8');
async function eventually(ok: () => boolean) {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(ok());
}

test('a stored volume out of range loads as 0, and a save is bounded and asks no restart', async () => {
  await settings.load();
  assert.equal(settings.get().jingleGainDb, 0);
  for (const bad of [-12.5, 6.5, 'loud', null]) {
    await assert.rejects(settings.update({ jingleGainDb: bad } as never), /jingleGainDb must be number in \[-12, 6\]/);
  }
  const { requiresRestart, saved } = await settings.update({ jingleGainDb: -4.46 } as never) as any;
  assert.equal(saved.jingleGainDb, -4.5);
  assert.equal(requiresRestart, false);
});

test('a save reaches the mixer\'s own list and an on-demand jingle; 0 puts the old bytes back', async () => {
  startJingleShowSync();
  const path = `${root}/jingles/a.wav`;
  await settings.update({ jingleGainDb: -6 } as never);
  await eventually(() => m3u() === `annotate:liq_amplify="-6 dB":${path}\n`);
  assert.equal(jingles.jingleUri(path), `annotate:subwave_kind="jingle",liq_amplify="-6 dB":${path}`);
  await settings.update({ jingleGainDb: 0 } as never);
  await eventually(() => m3u() === `${path}\n`);
  assert.equal(jingles.jingleUri(path), `annotate:subwave_kind="jingle":${path}`);
});

test('an over-music ID carries it on its own key, never as the pre-compressor voice gain', () => {
  const uri = voiceUri('/a.wav', 0, 'v', null, { jingleOverlay: true, jingleOverlayTrackAt: 5000, jingleOverlayGainDb: -6 });
  assert.equal(uri, 'annotate:subwave_voice="v",subwave_jingle_overlay="true",subwave_overlay_track_at="5",subwave_jingle_gain="-6":/a.wav');
  assert.ok(!voiceUri('/a.wav', 0, 'v', null, { jingleOverlay: true, jingleOverlayGainDb: 0 }).includes('gain'));
});

test('radio.liq applies it to the ID alone, after the voice chain', () => {
  const liq = readFileSync(new URL('../../liquidsoap/radio.liq', import.meta.url), 'utf8');
  assert.ok(liq.includes('db = if m["subwave_jingle_overlay"] == "true" then float_of_string(default=0., m["subwave_jingle_gain"]) else 0. end'));
  assert.ok(liq.includes('special_gain=fun () -> speech_stop_gain() * intro_jingle_level()'));
});
