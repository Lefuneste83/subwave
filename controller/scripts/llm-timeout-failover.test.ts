// A call that times out on the primary goes to the backup, and is sent at
// most twice in all (one primary, one backup, never back to the primary). The
// provider boundary is a mocked fetch speaking the OpenAI chat-completions
// shape; everything above it (leg selection, the agent cascade, deadlines,
// sticky windows, records) is the real code.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTempDir } from './test-utils/temp-dir.js';

const stateRoot = createTempDir(path.join(tmpdir(), 'subwave-timeout-failover-'));
process.env.STATE_DIR = stateRoot;
process.env.ADMIN_USER = 'timeout-test';
process.env.ADMIN_PASS = 'timeout-test';

const { setCache } = await import('../src/settings/store.js');
const settings = await import('../src/settings.js');
const { djAgent, djText } = await import('../src/llm/sdk.js');
const { defineAgent } = await import('../src/llm/agent.js');
const { withFailover, resetFailoverStickyForTest, failoverRoutingSnapshot } = await import('../src/llm/internal/core/failover.js');
const { withTransientRetry } = await import('../src/llm/internal/core/retry.js');
const { withPermanentNotRetryable } = await import('../src/llm/internal/core/generation.js');
const { withRefusalFailover, noteRequestElapsed, SLOW_FAILURE_MS } = await import('../src/llm/internal/core/retry-policy.js');
const { stickyWindowFor, STICKY_MAX_WINDOW_MS } = await import('../src/llm/internal/core/failover-policy.js');
const { recentCalls } = await import('../src/llm/log.js');
const { tool } = await import('ai');
const { z } = await import('zod');

const schema = z.object({ id: z.string() });
const BUDGET_MS = 1000;

async function configure(t: TestContext, { backup = true } = {}) {
  resetFailoverStickyForTest();
  t.after(() => resetFailoverStickyForTest());
  writeFileSync(path.join(stateRoot, 'settings.json'), JSON.stringify({ llm: {
    provider: 'openai-compatible', model: 'primary', baseUrl: 'http://primary.invalid/v1', compatibleMode: 'hosted',
    fallback: backup
      ? { enabled: true, provider: 'openai-compatible', model: 'backup', baseUrl: 'http://backup.invalid/v1', compatibleMode: 'hosted' }
      : { enabled: false },
  } }));
  setCache(null);
  await settings.load();
  // Keep the provider request timeout out of the way: these tests are about
  // the agent deadline.
  settings.get().llm.requestTimeoutMs = 60_000;
  recentCalls.length = 0;
}

function reply(body: any, message: any) {
  return new Response(JSON.stringify({
    id: 'x', object: 'chat.completion', created: 1, model: body.model,
    choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}
const search = (n: number) => ({ role: 'assistant', content: null, tool_calls: [{ id: `s${n}`, type: 'function', function: { name: 'searchLibrary', arguments: `{"query":"q${n}"}` } }] });
const done = (id: string) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'd1', type: 'function', function: { name: 'done', arguments: JSON.stringify({ id }) } }] });
const toolNames = (body: any): string[] => (body.tools || []).map((t: any) => t.function?.name);
const toolTurns = (body: any) => (body.messages || []).filter((m: any) => m.role === 'tool').length;

// A request that never answers: it ends only when the caller aborts it.
function hang(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new Error('aborted')));
  });
}

// A healthy leg: discover once, then answer (native object or `done`).
function answers(body: any, id: string) {
  if (toolNames(body).includes('done')) return reply(body, done(id));
  if (toolTurns(body) === 0 && toolNames(body).length) return reply(body, search(1));
  return reply(body, { role: 'assistant', content: JSON.stringify({ id }) });
}

type Leg = 'primary' | 'backup';
function mockProviders(t: TestContext, handlers: Record<Leg, (body: any, init?: RequestInit) => Promise<Response> | Response>) {
  const sent: Leg[] = [];
  t.mock.method(globalThis, 'fetch', (async (url: unknown, init?: RequestInit) => {
    const leg: Leg = String(url).includes('primary.invalid') ? 'primary' : 'backup';
    sent.push(leg);
    return handlers[leg](JSON.parse(String(init?.body)), init);
  }) as typeof fetch);
  return { sent, count: (leg: Leg) => sent.filter((l) => l === leg).length };
}

function searchTool() {
  let n = 0;
  return tool({
    description: 'search the library', inputSchema: z.object({ query: z.string() }),
    execute: async () => [{ id: `track-${++n}`, title: `Track ${n}`, artist: `Artist ${n}` }],
  });
}

const pick = (extra: Record<string, unknown> = {}) => djAgent({
  system: 'Pick the next track.',
  messages: [{ role: 'user', content: 'Pick the next track.' }],
  schema, tools: { searchLibrary: searchTool() }, maxSteps: 2, kind: 'djAgentPick',
  timeoutMs: BUDGET_MS, ...extra,
} as never) as Promise<any>;

test('a primary that never answers hands the pick to the backup at half the budget, sending once', async (t) => {
  await configure(t);
  const p = mockProviders(t, { primary: (_b, init) => hang(init), backup: (b) => answers(b, 'track-1') });
  const started = Date.now();
  const out = await pick();
  const elapsed = Date.now() - started;
  assert.equal(out.object.id, 'track-1');
  assert.equal(p.count('primary'), 1, 'one send to the primary, no done-tool resend');
  assert.ok(elapsed >= BUDGET_MS * 0.5 - 50 && elapsed < BUDGET_MS, `the backup took over at the first-answer budget (${elapsed}ms)`);
  const failover = recentCalls.find((r: any) => !r.ok);
  assert.match(String(failover?.via), /failover→openai-compatible:backup/);
  assert.equal(failoverRoutingSnapshot()?.reason, 'primary generation timed out');
  // Marked down ('hung'): the next call goes straight to the backup.
  assert.equal(typeof failoverRoutingSnapshot()?.retryPrimaryAt, 'number');
  assert.equal(await djText({ prompt: 'link' }), '{"id":"track-1"}');
  assert.equal(p.count('primary'), 1, 'the next call did not wait on the primary again');
});

test('both legs hang: exactly two sends, then the deadline reaches the caller', async (t) => {
  await configure(t);
  const p = mockProviders(t, { primary: (_b, init) => hang(init), backup: (_b, init) => hang(init) });
  await assert.rejects(pick(), { name: 'AgentDeadlineError' });
  assert.deepEqual(p.sent, ['primary', 'backup'], 'one primary, one backup, never back to the primary');
  assert.equal(failoverRoutingSnapshot()?.lastOk, false);
  assert.equal(failoverRoutingSnapshot()?.retryPrimaryAt, undefined, 'both down: the next call tries the primary');
});

test('a primary that answered, then ran out of time, fails the call over with a fresh budget and stays primary', async (t) => {
  await configure(t);
  let primarySends = 0;
  let primaryHealthy = false;
  const p = mockProviders(t, {
    // The first step answers (a discovery call); every later request hangs.
    primary: (b, init) => (primaryHealthy ? answers(b, 'primary')
      : ++primarySends === 1 ? reply(b, search(1)) : hang(init)),
    backup: (b) => answers(b, 'track-2'),
  });
  const started = Date.now();
  const out = await pick();
  assert.equal(out.object.id, 'track-2', 'a slow reply did not cost the pick');
  assert.ok(Date.now() - started >= BUDGET_MS, 'the answering primary kept its whole budget');
  assert.equal(failoverRoutingSnapshot()?.retryPrimaryAt, undefined, 'slow, not down: no sticky window');
  primaryHealthy = true;
  const before = p.count('primary');
  assert.equal(await djText({ prompt: 'link' }), '{"id":"primary"}');
  assert.equal(p.count('primary'), before + 1, 'the next call tries the primary');
});

test('without a backup, a hung native call keeps its done-tool rescue and the whole budget', async (t) => {
  await configure(t, { backup: false });
  let sends = 0;
  mockProviders(t, {
    primary: (b, init) => (++sends === 1 ? hang(init) : answers(b, 'track-3')),
    backup: () => { throw new Error('no backup configured'); },
  });
  const out = await pick();
  assert.equal(out.object.id, 'track-3');
});

test('a pinned primary call that times out never switches legs', async (t) => {
  await configure(t);
  const p = mockProviders(t, { primary: (_b, init) => hang(init), backup: (b) => answers(b, 'never') });
  await assert.rejects(withFailover('pinned-timeout', () => ({}), (leg) => withTransientRetry('pinned-timeout', () => djAgentOnLeg(leg)), 'primary'), { name: 'AgentDeadlineError' });
  assert.equal(p.count('backup'), 0);
  assert.equal(failoverRoutingSnapshot(), null);
});

// A minimal deadline-bound attempt on one leg, for the pinned case (djAgent
// itself is never pinned).
async function djAgentOnLeg(leg: any) {
  const { withDeadline } = await import('../src/llm/internal/core/retry.js');
  const { generateText } = await import('ai');
  await withDeadline(200, 'pinned run', (signal) => generateText({ model: leg.model, prompt: 'x', abortSignal: signal }));
  return { value: 'unexpected', via: 'test' };
}

test('a backup rerun builds its own tools and starts from the state the primary found', async (t) => {
  await configure(t);
  let primarySends = 0;
  mockProviders(t, {
    primary: (b, init) => (++primarySends === 1 ? reply(b, search(1)) : hang(init)),
    backup: (b) => answers(b, 'track-1'),
  });
  const state = { lastLookup: null as string | null, burned: new Set<string>() };
  const seenAtCall: Array<{ lookup: string | null; burned: number }> = [];
  let builds = 0;
  const agent = defineAgent<{ state: typeof state }, { seen: Map<string, unknown>; build: number }>({
    kind: 'djAgentSegment',
    schema,
    maxSteps: 2,
    timeoutMs: BUDGET_MS,
    buildSystem: () => 'Pick.',
    snapshotToolState: ({ state: s }) => {
      const saved = { lastLookup: s.lastLookup, burned: new Set(s.burned) };
      return () => { s.lastLookup = saved.lastLookup; s.burned = new Set(saved.burned); };
    },
    buildTools: ({ state: s }) => {
      const build = ++builds;
      const seen = new Map<string, unknown>();
      return {
        extras: { seen, build },
        tools: {
          searchLibrary: tool({
            description: 'search', inputSchema: z.object({ query: z.string() }),
            execute: async () => {
              seenAtCall.push({ lookup: s.lastLookup, burned: s.burned.size });
              s.lastLookup = 'searched';
              s.burned.add(`item-${build}`);
              seen.set(`track-${build}`, { id: `track-${build}` });
              return [{ id: 'track-1' }];
            },
          }),
        },
      };
    },
  });
  const run = await agent.run({ state, messages: [{ role: 'user', content: 'Pick.' }] });
  assert.equal(run.object.id, 'track-1');
  assert.equal(builds, 2, 'one tool build per leg');
  assert.equal(run.extras.build, 2, 'the answering leg\'s extras come back');
  assert.deepEqual([...run.extras.seen.keys()], ['track-2'], 'the backup never sees the primary\'s seen map');
  assert.deepEqual(seenAtCall, [{ lookup: null, burned: 0 }, { lookup: null, burned: 0 }], 'the backup\'s tools start from the pre-run state');
});

test('a fast transient failure keeps its same-leg retries; a slow one goes to the backup at once', async () => {
  const fail = (ms: number) => {
    const err = Object.assign(new Error('Internal Server Error'), { statusCode: 500, isRetryable: true });
    noteRequestElapsed(err, ms);
    return err;
  };
  for (const [label, ms, canFailover, expected] of [
    ['fast, backup waiting', 200, true, 3],
    ['slow, backup waiting', SLOW_FAILURE_MS + 1, true, 1],
    ['slow, no backup', SLOW_FAILURE_MS + 1, false, 3],
  ] as const) {
    let sends = 0;
    await assert.rejects(withRefusalFailover(() => canFailover, () => withTransientRetry('slow-5xx', async () => {
      sends++;
      throw fail(ms);
    })));
    assert.equal(sends, expected, label);
  }
  // The SDK's own retries follow the same rule.
  await withRefusalFailover(() => true, async () => {
    const slow = fail(SLOW_FAILURE_MS + 1);
    withPermanentNotRetryable(slow);
    assert.equal(slow.isRetryable, false, 'a slow 5xx is not retried by the SDK either');
    const quick = fail(100);
    withPermanentNotRetryable(quick);
    assert.equal(quick.isRetryable, true);
  });
});

test('the sticky window follows what detection cost', () => {
  assert.equal(stickyWindowFor('exhausted', 50), 90_000, 'a fast 5xx keeps the short window');
  assert.equal(stickyWindowFor('exhausted', 43_000), 430_000, 'a 43 s 5xx holds past the next pick');
  assert.equal(stickyWindowFor('hung', 22_500), 225_000);
  assert.equal(stickyWindowFor('hung', 300_000), STICKY_MAX_WINDOW_MS, 'capped');
  assert.equal(stickyWindowFor('unreachable', 1_000), 300_000, 'the probed window is unchanged');
});

test('a slow 5xx holds the primary down for ten times its detection cost', async (t) => {
  await configure(t);
  t.mock.timers.enable({ apis: ['Date'] });
  await withFailover('slow-5xx', () => ({}), async (leg) => {
    if (leg.label === 'openai-compatible:primary') {
      t.mock.timers.tick(43_000); // the 500 took 43 s to arrive
      throw Object.assign(new Error('Internal Server Error'), { statusCode: 500 });
    }
    return { value: 'backup', via: 'test' };
  });
  const at = failoverRoutingSnapshot()?.retryPrimaryAt;
  assert.equal(typeof at, 'number');
  assert.equal(at! - Date.now(), 430_000);
  const legs: string[] = [];
  t.mock.timers.tick(5 * 60_000); // the next pick, 5 min later
  await withFailover('next-pick', () => ({}), async (leg) => { legs.push(leg.label); return { value: 'ok', via: 'test' }; });
  assert.deepEqual(legs, ['openai-compatible:backup'], 'the next pick does not re-pay the 43 s');
});
