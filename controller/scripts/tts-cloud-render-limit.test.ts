// A cloud voice server that takes the request and never answers: the line is
// given up at the limit, and the fallback's own server speaks it.
// Run: npm test -- tts-cloud-render-limit

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createTempDir } from './test-utils/temp-dir.js';

const root = createTempDir(join(tmpdir(), 'subwave-render-limit-'));
process.env.STATE_DIR = root;
process.env.PIPER_OUT = join(root, 'voice');
process.env.CLOUD_TTS_REQUEST_TIMEOUT_MS = '1000';

const settings = await import('../src/settings.js');
const tts = await import('../src/audio/tts.js');
const { cloudRenderLimitMs, speak: cloudSpeak } = await import('../src/llm/internal/speech/cloud-speech.js');
const { holdsSnapshot } = await import('../src/llm/internal/core/hold.js');
const { writeSilentWav } = await import('../src/audio/wav-silence.js');

const wavPath = join(root, 'provider.wav');
await writeSilentWav(wavPath, 500);
const wav = readFileSync(wavPath);

async function server(answers: boolean) {
  const state = { hits: 0, origin: '' };
  const s = createServer((req, res) => {
    req.resume();
    state.hits++;
    if (!answers) return;
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(wav);
  });
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const address = s.address();
  assert(address && typeof address === 'object');
  state.origin = `http://127.0.0.1:${address.port}`;
  after(() => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); }));
  return state;
}

const hung = await server(false);
const second = await server(true);
await settings.load();
const update = settings.update as unknown as (patch: Record<string, unknown>) => Promise<unknown>;
await update({
  tts: {
    defaultEngine: 'cloud',
    cloud: { enabled: true, provider: 'openai-compatible', baseUrl: `${hung.origin}/v1`, model: 'm', voice: 'v' },
    fallback: {
      enabled: true, engine: 'cloud', cloudProvider: 'openai-compatible', voice: 'spare',
      baseUrl: `${second.origin}/v1`, sameAsMain: true,
    },
  },
});

test('the limit is short only when a second server is ready, and an override sets both', () => {
  assert.equal(cloudRenderLimitMs(true, ''), 60_000);
  assert.equal(cloudRenderLimitMs(false, ''), 180_000);
  assert.equal(cloudRenderLimitMs(true, '90000'), 90_000);
  assert.equal(cloudRenderLimitMs(false, 'soon'), 180_000);
});

test('a caller that cancels is not reported as a server timeout', async () => {
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 100);
  await assert.rejects(cloudSpeak('Hello.', { signal: cancel.signal }), (err: Error) => !/no answer within/.test(err.message));
  assert.equal(holdsSnapshot().length, 0);
});

test('a server that never answers is given up once, and the second server speaks', async () => {
  const before = hung.hits;
  const started = Date.now();
  await tts.speak('Back to the music.', { kind: 'jingle' });
  const took = Date.now() - started;
  assert.ok(took >= 900 && took < 8_000, `took ${took} ms`);
  assert.equal(hung.hits - before, 1, 'the limit covers the retries too');
  assert.equal(second.hits, 1);
});

test('a second hang holds the server, so the next line goes straight to the fallback', async () => {
  await tts.speak('Back to the music.', { kind: 'jingle' });
  const before = hung.hits;
  await tts.speak('Back to the music.', { kind: 'jingle' });
  assert.equal(hung.hits, before);
  assert.equal(second.hits, 3);
});
