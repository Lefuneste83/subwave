// A gateway whose every route refused the request hands the call to the backup.
//
// Cheaper Inference sends one model id to several vendors and answers 400 "No
// route for <id> accepted 'reasoning_effort' in this request" when none of the
// ones it tried took it. The same body passes on the next call. No classifier
// matched, so skill segments, links and sign-offs failed with a working backup
// configured.
//
// Run: npm test -- llm-route-refusal

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTempDir } from './test-utils/temp-dir.js';
import { listen } from './test-utils/http.js';

process.env.STATE_DIR = createTempDir(path.join(tmpdir(), 'subwave-route-refusal-'));
const settings = await import('../src/settings.js');
const { setCache } = await import('../src/settings/store.js');
const { resetFailoverStickyForTest } = await import('../src/llm/internal/core/failover.js');
const { isRouteRefusal, isTransient } = await import('../src/llm/internal/core/pure.js');
const { classifyFailure } = await import('../src/llm/internal/core/hold.js');
const { djAgent, djText } = await import('../src/llm/sdk.js');

const NO_ROUTE = "No route for mistral-5-flash accepted 'reasoning_effort' in this request. Remove or change it and retry.";
const EVERY_ROUTE = 'Every route for mistral-5-flash rejected this request as invalid, but none said which part. Check the request against the API reference and retry; quote the request ID to support if it looks correct.';
const PLAIN_400 = "Unsupported parameter: 'max_tokens' is not supported with this model.";
const err400 = (message: string) => ({ name: 'AI_APICallError', message, statusCode: 400 });

test('only the gateway wording is a route refusal', () => {
  for (const m of [NO_ROUTE, EVERY_ROUTE]) {
    assert.equal(isRouteRefusal(err400(m)), true, m);
    assert.equal(isRouteRefusal({ lastError: err400(m) }), true, 'inside the SDK retry wrapper');
    assert.equal(isTransient(err400(m)), false, 'not retried on the same leg');
    assert.equal(classifyFailure(err400(m)), null, 'the gateway answered, so nothing is held');
  }
  for (const m of [PLAIN_400, 'No route to host', 'no route for this hour']) assert.equal(isRouteRefusal(err400(m)), false, m);
  assert.equal(isRouteRefusal({ name: 'SyntaxError', message: NO_ROUTE }), false, 'the model quoting it is not a verdict');
});

async function station(t: TestContext, message: string) {
  resetFailoverStickyForTest();
  const models: string[] = [];
  const fixture = await listen(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model } = JSON.parse(raw);
    models.push(model);
    res.setHeader('content-type', 'application/json');
    if (model === 'primary') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'unsupported_parameter', param: 'reasoning_effort', message } }));
      return;
    }
    res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from the backup' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  t.after(async () => { resetFailoverStickyForTest(); fixture.server.closeAllConnections(); await fixture.close(); });
  const defaults = settings.getDefaults();
  const leg = { provider: 'openai-compatible', baseUrl: `${fixture.url}/v1`, compatibleMode: 'hosted' };
  setCache({ ...defaults, llm: { ...defaults.llm, ...leg, model: 'primary',
    fallback: { ...defaults.llm.fallback, ...leg, enabled: true, model: 'backup' } } } as never);
  return models;
}

for (const [name, call] of [
  ['a written line', () => djText({ prompt: 'say hello' })],
  ['an agent run', async () => (await djAgent({ system: 'test', messages: [{ role: 'user', content: 'say hello' }] })).object],
] as const) {
  test(`${name} refused by every route is answered by the backup, and the next call tries the primary`, async (t) => {
    const models = await station(t, NO_ROUTE);
    assert.equal(await call(), 'from the backup');
    assert.deepEqual(models, ['primary', 'backup']);
    await call();
    assert.deepEqual(models, ['primary', 'backup', 'primary', 'backup'], 'nothing is marked down');
  });
}

test('a plain bad request still fails on the primary', async (t) => {
  const models = await station(t, PLAIN_400);
  await assert.rejects(djText({ prompt: 'say hello' }));
  assert.equal(models.includes('backup'), false);
});
