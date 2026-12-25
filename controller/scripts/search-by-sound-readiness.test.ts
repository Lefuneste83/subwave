// searchBySound is offered only when its call can answer (music/sound-search-policy.ts).
//
// The tool embeds the model's words through the analyzer's CLAP text tower
// inside the picker's 10 s tool deadline. A sidecar that has released CLAP
// (idle release, round-robin workers) reloads it first, which outlasts that
// deadline, so the call came back empty on almost every pick and spent a
// discovery slot. One loopback server stands in for the analyzer sidecar.
//
// Run: npm test -- search-by-sound-readiness

import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';

let resident: boolean | undefined = true;
let textReady: boolean | null | undefined;
let embedMode: 'hang' | 'vector' = 'hang';
let healthCalls = 0;
const pending = new Set<ServerResponse>();

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/health') {
    healthCalls++;
    res.end(JSON.stringify({
      ok: true, engines: ['analyze'], analyze_text_capable: true,
      ...(resident === undefined ? {} : { analyze_models_resident: resident }),
      ...(textReady === undefined ? {} : { analyze_text_ready: textReady }),
    }));
    return;
  }
  if (url.pathname === '/embed-text') {
    if (embedMode === 'hang') { pending.add(res); return; } // a cold CLAP reload
    res.end(JSON.stringify({ ok: true, embeddings: [Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))] }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no test server address');
process.env.ANALYZE_URL = `http://127.0.0.1:${address.port}`;

const analyzer = await import('../src/music/analyzer.js');
const policy = await import('../src/music/sound-search-policy.js');
const { PICKER_TOOLS } = await import('../src/llm/internal/tools/picker/index.js');
const { buildPickerContext, pickerScope } = await import('../src/llm/internal/tools/picker/scope.js');

const mod = PICKER_TOOLS.find(m => m.name === 'searchBySound');
assert.ok(mod, 'searchBySound is registered');
const ctx = () => ({ ...buildPickerContext(pickerScope()), hasAudioEmbeddings: true });
const offered = () => !mod.available || mod.available(ctx());

async function probe(): Promise<void> {
  analyzer._resetBackendCacheForTests();
  assert.equal(await analyzer.isAvailable(), true, 'the fake sidecar is the backend');
}

beforeEach(async () => {
  policy._resetSoundSearchForTests();
  resident = true;
  textReady = undefined;
  embedMode = 'hang';
  await probe();
});

after(async () => {
  for (const res of pending) res.destroy();
  await analyzer._settleResidencyRefreshForTests();
  server.close();
});

test('a sidecar that reports its models released does not get the tool offered', async () => {
  resident = false;
  await probe();
  assert.equal(analyzer.textEmbeddingAvailable(), true, 'the text tower is still there');
  assert.equal(offered(), false, 'a cold CLAP reload would outlast the tool deadline');
});

test('a sidecar whose text worker is up keeps the tool offered with its models released', async () => {
  resident = false;
  textReady = true;
  await probe();
  assert.equal(offered(), true);
  for (const none of [false, null]) {
    textReady = none;
    await probe();
    assert.equal(offered(), false, `text worker ${none}: the released models decide`);
  }
  textReady = true;
  await probe();
  policy.noteSoundSearchMiss();
  assert.equal(offered(), false, 'a miss still starts the cooldown');
});

test('resident models, or a sidecar that does not say, keep the tool offered', async () => {
  assert.equal(offered(), true);
  resident = undefined;
  await probe();
  assert.equal(analyzer.modelsResident(), null);
  assert.equal(offered(), true, 'an older sidecar keeps the previous behaviour');
});

test('no audio index, or a lean analyzer, still gate the tool off', () => {
  assert.equal(mod.available!({ ...ctx(), hasAudioEmbeddings: false }), false);
  const base = { hasAudioEmbeddings: true, textCapable: true, modelsResident: true, lastMissAt: null, now: 0 };
  assert.equal(policy.soundSearchOffered(base), true);
  assert.equal(policy.soundSearchOffered({ ...base, textCapable: false }), false);
  assert.equal(policy.soundSearchOffered({ ...base, textCapable: null, modelsResident: null }), true);
});

test('a call that gets no query vector withdraws the tool for the cooldown, with a useful note', async () => {
  const tool = mod.build(ctx()) as any;
  const out = await tool.execute({ query: 'dusty late-night jazz' }, { abortSignal: AbortSignal.timeout(80) });
  assert.ok(!Array.isArray(out) && typeof out.error === 'string');
  assert.match(out.error, /not ready/);
  assert.match(out.error, /other tool results this round/);
  assert.equal(offered(), false, 'the next pick is not offered a tool that just missed');
  const now = Date.now();
  assert.equal(policy.soundSearchAvailable(true, now + policy.SOUND_SEARCH_MISS_COOLDOWN_MS - 1_000), false);
  // Past the cooldown the residency reading decides again (stale here: none).
  assert.equal(policy.soundSearchAvailable(true, now + policy.SOUND_SEARCH_MISS_COOLDOWN_MS + 1_000), true);
});

test('an answered call ends the cooldown', async () => {
  policy.noteSoundSearchMiss();
  assert.equal(offered(), false);
  embedMode = 'vector';
  const tool = mod.build(ctx()) as any;
  // A generous signal: the first library load can be slow on a busy host, and
  // a fired signal would read as a miss.
  const out = await tool.execute({ query: 'warm acoustic fingerpicking' }, { abortSignal: AbortSignal.timeout(15_000) });
  assert.equal(out?.error, undefined, JSON.stringify(out));
  assert.equal(offered(), true);
});

test('an old residency reading is refreshed in the background and a stale one counts as unknown', async () => {
  assert.equal(analyzer.modelsResident(), true);
  const before = healthCalls;
  resident = false;
  // Inside the refresh window: no new probe.
  analyzer.modelsResident(Date.now() + 1_000);
  assert.equal(healthCalls, before);
  // Past it: one background probe, whose answer the next read sees.
  assert.equal(analyzer.modelsResident(Date.now() + analyzer.RESIDENCY_REFRESH_MS), true, 'the caller never waits');
  analyzer.modelsResident(Date.now() + analyzer.RESIDENCY_REFRESH_MS);
  await analyzer._settleResidencyRefreshForTests();
  assert.equal(healthCalls, before + 1, 'one probe, not one per read');
  assert.equal(analyzer.modelsResident(), false);
  assert.equal(offered(), false);
  assert.equal(analyzer.modelsResident(Date.now() + analyzer.RESIDENCY_FRESH_MS), null, 'a reading this old says nothing');
  await analyzer._settleResidencyRefreshForTests();
});
