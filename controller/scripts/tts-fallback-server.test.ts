// The station fallback voice on its own OpenAI-compatible server
// (settings.tts.fallback.baseUrl and its neighbours, schemas/tts-fallback.ts).
//
// Driven through the real dispatcher against two loopback servers: MAIN, which
// refuses every render, and SECOND, which answers. What matters is which of
// them was asked, in whose voice, with which settings, and with whose key.
// Run: npm test -- tts-fallback-server

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import express from 'express';
import { createTempDir } from './test-utils/temp-dir.js';

const root = createTempDir(join(tmpdir(), 'subwave-fallback-server-'));
process.env.STATE_DIR = root;
process.env.PIPER_OUT = join(root, 'voice');
delete process.env.ADMIN_USER;
delete process.env.ADMIN_PASS;

const settings = await import('../src/settings.js');
const { setCache } = await import('../src/settings/store.js');
const tts = await import('../src/audio/tts.js');
const { ttsCalls } = await import('../src/stats.js');
const { resetHoldsForTest, holdsSnapshot } = await import('../src/llm/internal/core/hold.js');
const { writeSilentWav } = await import('../src/audio/wav-silence.js');
const { orderedFallbacks, sameTtsTarget } = await import('../src/audio/tts-fallback.js');
const { ttsServerId } = await import('../src/schemas/tts-fallback.js');
const { coHostRescueFinding } = await import('../src/doctor/checks-services.js');
const { router: ttsRouter } = await import('../src/routes/settings/tts.js');
const { router: llmRouter } = await import('../src/routes/settings/llm.js');

const MAIN_KEY = 'main-server-key';
const SECOND_KEY = 'second-server-key';

const wavPath = join(root, 'provider.wav');
await writeSilentWav(wavPath, 500);
const wav = readFileSync(wavPath);

interface Hit { path: string; auth: string; body: any }

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : null;
}

// `status` answers a render; 400 is a refusal the SDK doesn't retry.
async function speechServer(status: number) {
  const hits: Hit[] = [];
  const state = { status, hits, origin: '' };
  const server = createServer((req, res) => {
    void readBody(req).then((body) => {
      hits.push({ path: req.url || '', auth: String(req.headers.authorization || ''), body });
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url?.endsWith('/models') ? { data: [{ id: 'm1' }] } : { voices: ['ada'] }));
        return;
      }
      res.writeHead(state.status, { 'content-type': state.status === 200 ? 'audio/wav' : 'application/json' });
      res.end(state.status === 200 ? wav : JSON.stringify({ error: { message: 'no' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  state.origin = `http://127.0.0.1:${address.port}`;
  after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return state;
}

const main = await speechServer(400);
const second = await speechServer(200);

const app = express();
app.use(express.json());
app.use(ttsRouter);
app.use(llmRouter);
const api = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => api.once('listening', () => resolve()));
const apiAddress = api.address();
assert(apiAddress && typeof apiAddress === 'object');
const apiUrl = `http://127.0.0.1:${apiAddress.port}`;
after(() => new Promise<void>((resolve) => { api.close(() => resolve()); api.closeAllConnections(); }));

const update = settings.update as unknown as (patch: Record<string, unknown>) => Promise<unknown>;
await settings.load();
const template = settings.get().personas[0];
const compatVoice = (voice: string) => ({ ...template.tts, engine: 'cloud', cloudProvider: 'openai-compatible', voice, gainDb: 0, speed: 1 });
const ada = { ...template, id: 'p_ada', name: 'Ada', language: 'French', tts: compatVoice('ada-clone'), fallbackVoice: null };
const bob = { ...template, id: 'p_bob', name: 'Bob', language: '', tts: compatVoice('bob-clone'), fallbackVoice: null };
const kim = { ...template, id: 'p_kim', name: 'Kim', language: '', tts: { ...template.tts, engine: 'remote', voice: 'kim-remote' }, fallbackVoice: null };
const persona = (id: string) => (settings.get().personas as { id: string }[]).find((p) => p.id === id);

const FALLBACK = {
  enabled: true, engine: 'cloud', cloudProvider: 'openai-compatible', voice: 'spare',
  baseUrl: `${second.origin}/v1`, apiKey: SECOND_KEY, sameAsMain: true, model: 'own-model',
  compatParams: [{ key: 'seed', value: '7' }], compatSendLanguage: false, sendSpeed: false, keepDjVoice: true,
};

// Every test starts from the same saved station: DJs on MAIN, SECOND rescuing.
beforeEach(async () => {
  main.status = 400;
  second.status = 200;
  await update({
    personas: [ada, bob, kim],
    activePersonaId: ada.id,
    tts: {
      defaultEngine: 'cloud',
      cloud: {
        enabled: true, provider: 'openai-compatible', baseUrl: `${main.origin}/v1`, compatApiKey: MAIN_KEY,
        model: 'main-model', voice: 'main-default', compatSendLanguage: true, sendSpeed: false,
        compatParams: [{ key: 'temperature', value: '0.8' }],
      },
      fallback: FALLBACK,
    },
  });
  resetHoldsForTest();
  main.hits.length = 0;
  second.hits.length = 0;
});

const fallbackPatch = (patch: Record<string, unknown>) => update({ tts: { fallback: patch } });
const say = (kind: string, id: string) => tts.speak('Back to the music.', { kind, persona: persona(id) });
// Piper and Kokoro may be missing here; only who was asked matters.
const sayAnyhow = (kind: string, id: string) => say(kind, id).catch(() => '');
const neverMainKey = () => {
  for (const hit of second.hits) assert.doesNotMatch(hit.auth, /main-server-key/);
};

test('a failed main server is rescued by the second one, in the DJ’s own voice with the main settings', async () => {
  await say('link', 'p_ada');
  assert.equal(main.hits.length, 1);
  assert.equal(main.hits[0].auth, `Bearer ${MAIN_KEY}`);
  assert.equal(second.hits.length, 1);
  const { auth, body } = second.hits[0];
  assert.equal(auth, `Bearer ${SECOND_KEY}`);
  // Same as main: one request, sent twice.
  assert.deepEqual(body, main.hits[0].body);
  assert.equal(body.voice, 'ada-clone');
  assert.equal(body.model, 'main-model');
  assert.equal(body.temperature, 0.8);
  assert.equal(body.language, 'fr');
  assert.equal('seed' in body, false);
  assert.equal(ttsCalls[0].engine, 'cloud');
  assert.equal(ttsCalls[0].fellBack, true);
  assert.equal(ttsCalls[0].fallbackServer, true);

  await say('link', 'p_bob');
  assert.equal(second.hits[1].body.voice, 'bob-clone');
});

test('"same as main" follows a later change to the main settings', async () => {
  await update({ tts: { cloud: { model: 'main-model-2', compatParams: [], compatSendLanguage: false } } });
  await say('link', 'p_ada');
  assert.equal(second.hits[0].body.model, 'main-model-2');
  assert.equal('temperature' in second.hits[0].body, false);
  assert.equal('language' in second.hits[0].body, false);
});

test('off, the fallback sends its own model, parameters, language and voice rule', async () => {
  await fallbackPatch({ sameAsMain: false });
  await say('link', 'p_ada');
  const own = second.hits[0].body;
  assert.equal(own.model, 'own-model');
  assert.equal(own.seed, 7);
  assert.equal('temperature' in own, false);
  assert.equal('language' in own, false);
  assert.equal(own.voice, 'ada-clone');

  await fallbackPatch({ keepDjVoice: false, compatSendLanguage: true });
  await say('link', 'p_ada');
  assert.equal(second.hits[1].body.voice, 'spare');
  assert.equal(second.hits[1].body.language, 'fr');
  neverMainKey();
});

test('sendSpeed is the followed server’s, main or own', async () => {
  const speak = () => tts.speak('Slower now.', { kind: 'link', persona: persona('p_ada'), speedScale: 0.9 });
  await update({ tts: { cloud: { sendSpeed: true } } });
  await speak();
  assert.equal(second.hits[0].body.speed, 0.9);
  await fallbackPatch({ sameAsMain: false, sendSpeed: false });
  await speak();
  assert.equal('speed' in second.hits[1].body, false);
});

test('a DJ with no voice on this kind of server takes the fallback’s default voice', async () => {
  // Kim is on Remote, which has no URL: rerouted before the render.
  await say('link', 'p_kim');
  assert.equal(second.hits[0].body.voice, 'main-default');
  await fallbackPatch({ sameAsMain: false });
  await say('link', 'p_kim');
  assert.equal(second.hits[1].body.voice, 'spare');
  assert.equal(main.hits.length, 0);
});

test('a station line never takes a DJ’s voice, even one its caller named', async () => {
  await say('jingle', 'p_ada');
  assert.equal(second.hits[0].body.voice, 'main-default');
  await fallbackPatch({ sameAsMain: false });
  await say('default', 'p_ada');
  assert.equal(second.hits[1].body.voice, 'spare');
});

test('the main key never reaches the second server, with no key of its own too', async () => {
  await fallbackPatch({ apiKey: '' });
  for (const sameAsMain of [true, false]) {
    await fallbackPatch({ sameAsMain });
    await say('link', 'p_ada');
  }
  assert.equal(second.hits.length, 2);
  neverMainKey();
  for (const hit of second.hits) assert.doesNotMatch(JSON.stringify(hit.body), /main-server-key/);
});

test('a blank or same URL is the main server: skipped for its DJs, as before', async () => {
  for (const baseUrl of ['', `${main.origin}/v1`, `${main.origin.toUpperCase().replace('HTTP', 'http')}/v1///`]) {
    await fallbackPatch({ baseUrl });
    main.hits.length = 0;
    await sayAnyhow('link', 'p_ada');
    assert.equal(main.hits.length, 1, `asked once for "${baseUrl}"`);
    assert.equal(second.hits.length, 0);
    assert.equal(tts.describeRouting().fallback.server, null);
  }
  // And a DJ elsewhere is still rescued onto it, on the main settings.
  main.status = 200;
  main.hits.length = 0;
  await fallbackPatch({ sameAsMain: false });
  await say('link', 'p_kim');
  assert.equal(main.hits[0].body.model, 'main-model');
  assert.equal(main.hits[0].body.voice, 'spare');
  assert.equal(main.hits[0].auth, `Bearer ${MAIN_KEY}`);
});

test('a hold on the main server does not block the second', async () => {
  main.status = 401;
  // Same model and, for once, the same key: only the URL tells them apart.
  await fallbackPatch({ apiKey: MAIN_KEY });
  await say('link', 'p_ada');
  assert.equal(holdsSnapshot().length, 1, 'the main server is held');
  await say('link', 'p_ada');
  assert.equal(main.hits.length, 1, 'held: not asked again');
  assert.equal(second.hits.length, 2);
});

test('an unconfigured main server is rerouted before the render', async () => {
  // A model-less own setup is skipped rather than asked.
  await fallbackPatch({ sameAsMain: false, model: '' });
  assert.equal(tts.describeRouting().fallback.usable, false);
  await sayAnyhow('link', 'p_ada');
  assert.equal(second.hits.length, 0);

  await fallbackPatch({ model: 'own-model' });
  const loaded = settings.get();
  setCache({ ...loaded, tts: { ...loaded.tts, cloud: { ...loaded.tts.cloud, baseUrl: '' } } });
  const routing = tts.describeRouting();
  assert.equal(routing.spoken.engine, 'cloud');
  assert.equal(routing.spoken.fellBack, true);
  assert.equal(routing.spoken.fallbackServer, true);
  assert.equal(routing.spoken.voice, 'ada-clone');
  assert.equal(routing.fallback.server, `${second.origin}/v1`);
  assert.doesNotMatch(JSON.stringify(routing), /server-key/);
  await say('link', 'p_ada');
  assert.equal(second.hits.length, 1);
  setCache(loaded);
});

test('ordering: the second server survives an earlier cloud rescue, nothing else changes', () => {
  const rescue = { engine: 'cloud', personaTts: { engine: 'cloud', voice: 'x', cloudProvider: 'elevenlabs' } };
  const plain = { engine: 'cloud', personaTts: { engine: 'cloud', voice: 'y', cloudProvider: 'openai-compatible' } };
  const server = { baseUrl: 'http://b/v1', apiKey: '', model: 'm', voice: '', keepDjVoice: true, compatParams: [], compatSendLanguage: false, sendSpeed: false };
  const owned = { ...plain, server };
  const primary = { engine: 'cloud', cloudProvider: 'openai-compatible' };
  const run = (station: typeof plain) => orderedFallbacks(primary, [rescue, station], 'cloud', () => true, 'openai-compatible');
  assert.deepEqual(run(owned).map((s) => s.engine), ['cloud', 'cloud', 'piper', 'kokoro']);
  assert.equal(run(owned)[1], owned);
  assert.deepEqual(run(plain).map((s) => s.engine), ['cloud', 'piper', 'kokoro']);
  // Having failed as the primary, it is not tried again.
  assert.equal(orderedFallbacks({ ...primary, server }, [null, owned], 'piper', () => true).some((s) => s.server), false);
  assert.equal(sameTtsTarget({ ...primary, server }, { ...primary, server: { baseUrl: 'HTTP://B:80/v1/' } }), true);
  assert.equal(ttsServerId('http://b/v1') === ttsServerId('http://b/v2'), false);
});

test('an ElevenLabs main has nothing to follow: the fallback’s own values are sent', async () => {
  const before = settings.get();
  setCache({ ...before, tts: { ...before.tts, cloud: { ...before.tts.cloud, provider: 'elevenlabs', model: 'eleven_v3', voice: 'rachel' } } });
  await say('link', 'p_kim');
  assert.equal(second.hits[0].body.model, 'own-model');
  assert.equal(second.hits[0].body.voice, 'spare');
  setCache(before);
});

test('the key is redacted, the sentinel ignored, and control characters stripped', async () => {
  const fb = () => settings.get().tts.fallback;
  assert.equal(settings.getRedacted().tts.fallback.apiKey, 'set');
  assert.doesNotMatch(JSON.stringify(settings.getRedacted()), /server-key/);
  await fallbackPatch({ apiKey: 'set', voice: 'other' });
  assert.equal(fb().apiKey, SECOND_KEY);
  assert.equal(fb().voice, 'other');
  // A whole redacted document (a backup restore) keeps it too.
  await update({ tts: settings.getRedacted().tts });
  assert.equal(fb().apiKey, SECOND_KEY);
  await fallbackPatch({ apiKey: 'a\nb\u0000c' });
  assert.equal(fb().apiKey, 'abc');
  await fallbackPatch({ apiKey: '' });
  assert.equal(settings.getRedacted().tts.fallback.apiKey, '');
});

test('the saved key goes when the URL moves to another origin', async () => {
  const fb = () => settings.get().tts.fallback;
  await fallbackPatch({ baseUrl: `${second.origin}/v2/` });
  assert.equal(fb().baseUrl, `${second.origin}/v2`);
  assert.equal(fb().apiKey, SECOND_KEY, 'same origin keeps it');
  await fallbackPatch({ baseUrl: 'http://elsewhere:9/v1', apiKey: 'set' });
  assert.equal(fb().apiKey, '');
  await fallbackPatch({ baseUrl: 'http://third:9/v1', apiKey: 'third' });
  assert.equal(fb().apiKey, 'third', 'a key typed with the new URL is its own');
  await fallbackPatch({ baseUrl: '' });
  assert.equal(fb().apiKey, '', 'a blank URL is no way to carry a key across');
});

test('a partial patch keeps the rest, and bad values are refused by name', async () => {
  const before = settings.get().tts.fallback;
  await fallbackPatch({ enabled: false });
  assert.deepEqual(settings.get().tts.fallback, { ...before, enabled: false });
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ baseUrl: 'ftp://x' }, /^tts\.fallback\.baseUrl must start with http/],
    [{ baseUrl: `http://${'a'.repeat(200)}` }, /^tts\.fallback\.baseUrl must be 0-200 chars/],
    [{ model: 'm'.repeat(257) }, /^tts\.fallback\.model must be 0-256 chars/],
    [{ model: 'a\nb' }, /^tts\.fallback\.model/],
    [{ compatParams: [{ key: 'voice', value: 'x' }] }, /^tts\.fallback\.compatParams cannot override "voice"/],
    [{ sameAsMain: 'yes' }, /^tts\.fallback\.sameAsMain must be a boolean/],
    [{ sendSpeed: 1 }, /^tts\.fallback\.sendSpeed must be a boolean/],
  ];
  for (const [patch, message] of refused) {
    await assert.rejects(fallbackPatch(patch), (err: Error) => err.constructor === Error && message.test(err.message));
  }
});

test('the fields survive a cold load, and older or broken files read as before', async () => {
  await fallbackPatch({ sameAsMain: false, compatSendLanguage: true, sendSpeed: true, keepDjVoice: false });
  const saved = settings.get().tts.fallback;
  setCache(null);
  await settings.load();
  assert.deepEqual(settings.get().tts.fallback, saved);
  assert.equal(saved.apiKey, SECOND_KEY);

  const { normalizeTtsFallback } = await import('../src/settings/normalize.js');
  const old = normalizeTtsFallback({ enabled: true, engine: 'cloud', voice: 'v', cloudProvider: 'openai-compatible' });
  assert.deepEqual(old, {
    enabled: true, engine: 'cloud', voice: 'v', cloudProvider: 'openai-compatible',
    baseUrl: '', apiKey: '', sameAsMain: true, model: '', compatParams: [], compatSendLanguage: false, sendSpeed: false, keepDjVoice: true,
  });
  assert.deepEqual(normalizeTtsFallback(undefined), settings.getDefaults().tts.fallback);
  const broken = normalizeTtsFallback({ baseUrl: 'nope', apiKey: 5, model: 'x\ny', compatParams: 'z', sameAsMain: 'no', sendSpeed: 'yes' });
  assert.deepEqual(broken, settings.getDefaults().tts.fallback);
});

test('discovery asks the second server with its own key only, and only on its origin', async () => {
  const get = async (path: string) => (await fetch(`${apiUrl}${path}`)).json() as Promise<any>;
  const at = (origin: string) => encodeURIComponent(`${origin}/v1`);
  const voices = await get(`/settings/tts/voices?provider=openai-compatible&slot=fallback&baseUrl=${at(second.origin)}`);
  assert.deepEqual(voices.voices.map((v: { id: string }) => v.id), ['ada']);
  const models = await get(`/settings/llm/models?provider=openai-compatible&scope=tts-fallback&baseUrl=${at(second.origin)}`);
  assert.deepEqual(models.models, ['m1']);
  assert.deepEqual(second.hits.map((h) => h.auth), [`Bearer ${SECOND_KEY}`, `Bearer ${SECOND_KEY}`]);
  // Any other address, typed but not saved, gets no key at all.
  main.hits.length = 0;
  await get(`/settings/tts/voices?provider=openai-compatible&slot=fallback&baseUrl=${at(main.origin)}`);
  await get(`/settings/llm/models?provider=openai-compatible&scope=tts-fallback&baseUrl=${at(main.origin)}`);
  assert.deepEqual(main.hits.map((h) => h.auth), ['', '']);
  // No URL is no server, never the main one.
  main.hits.length = 0;
  assert.equal((await get('/settings/tts/voices?provider=openai-compatible&slot=fallback')).ok, false);
  assert.equal(main.hits.length, 0);
});

test('a preview auditions the unsaved server, without the main key', async () => {
  const preview = (fallbackServer: Record<string, unknown>) => fetch(`${apiUrl}/settings/tts/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ engine: 'cloud', cloudProvider: 'openai-compatible', voice: 'try-me', text: 'Hello.', fallbackServer }),
  });
  const unsaved = { baseUrl: `${second.origin}/other`, model: 'try-model', compatParams: [{ key: 'seed', value: '9' }], compatSendLanguage: false, sendSpeed: false };
  assert.equal((await preview(unsaved)).status, 200);
  assert.equal((await preview({ ...unsaved, apiKey: 'typed' })).status, 200);
  assert.deepEqual(second.hits.map((h) => [h.path, h.auth, h.body.model, h.body.voice, h.body.seed]), [
    ['/other/audio/speech', `Bearer ${SECOND_KEY}`, 'try-model', 'try-me', 9],
    ['/other/audio/speech', 'Bearer typed', 'try-model', 'try-me', 9],
  ]);
  main.status = 200;
  assert.equal((await preview({ ...unsaved, baseUrl: `${main.origin}/v1` })).status, 200);
  assert.doesNotMatch(main.hits[0].auth, /server-key/, 'neither saved key goes to another origin');
  const bad = await preview({ ...unsaved, model: '' });
  assert.equal(bad.status, 422);
  assert.match((await bad.json() as { message: string }).message, /needs a model/);
});

test('co-hosts who keep their own voice on the second server need no rescue voice', () => {
  const shows = [{ name: 'Two Up', personaId: 'p_ada', guestPersonaIds: ['p_bob'] }];
  const station = (fallback: Record<string, unknown>) => ({
    personas: [ada, bob], shows, tts: { ...settings.get().tts, fallback: { ...FALLBACK, ...fallback } },
  }) as unknown as Parameters<typeof coHostRescueFinding>[0];
  assert.equal(coHostRescueFinding(station({}))?.status, 'ok');
  assert.equal(coHostRescueFinding(station({ baseUrl: '' }))?.status, 'warn');
  assert.equal(coHostRescueFinding(station({ enabled: false }))?.status, 'warn');
  assert.equal(coHostRescueFinding(station({ sameAsMain: false, keepDjVoice: false }))?.status, 'warn');
  assert.equal(coHostRescueFinding(station({}), () => false)?.status, 'warn');
});
