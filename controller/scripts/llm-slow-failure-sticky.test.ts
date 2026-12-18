// Fork: two failover rules kept out of upstream's timeout failover (#2621).
// A failure that took SLOW_FAILURE_MS to arrive gets no same-leg retry when a
// backup waits, and the sticky window a down primary starts follows what
// detecting it cost (failover-policy.ts stickyWindowFor). The provider sits
// behind withFailover's `attempt`; leg selection, windows and records are the
// real code.
// Run: npm test -- llm-slow-failure-sticky
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateRoot = createTempDir(path.join(tmpdir(), 'subwave-slow-failure-'));
process.env.STATE_DIR = stateRoot;
process.env.ADMIN_USER = 'slow-failure-test';
process.env.ADMIN_PASS = 'slow-failure-test';

const { setCache } = await import('../src/settings/store.js');
const settings = await import('../src/settings.js');
const { withFailover, resetFailoverStickyForTest, failoverRoutingSnapshot } = await import('../src/llm/internal/core/failover.js');
const { withTransientRetry } = await import('../src/llm/internal/core/retry.js');
const { withPermanentNotRetryable } = await import('../src/llm/internal/core/generation.js');
const { withAttemptScope, noteRequestElapsed, SLOW_FAILURE_MS } = await import('../src/llm/internal/core/retry-policy.js');
const { stickyWindowFor, STICKY_MAX_WINDOW_MS } = await import('../src/llm/internal/core/failover-policy.js');

after(async () => { await removeTempDir(stateRoot); });

async function configure(t: TestContext) {
  resetFailoverStickyForTest();
  t.after(() => resetFailoverStickyForTest());
  writeFileSync(path.join(stateRoot, 'settings.json'), JSON.stringify({ llm: {
    provider: 'openai-compatible', model: 'primary', baseUrl: 'http://primary.invalid/v1', compatibleMode: 'hosted',
    fallback: { enabled: true, provider: 'openai-compatible', model: 'backup', baseUrl: 'http://backup.invalid/v1', compatibleMode: 'hosted' },
  } }));
  setCache(null);
  await settings.load();
}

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
    await assert.rejects(withAttemptScope({ refusalSkipsRetries: () => canFailover }, () => withTransientRetry('slow-5xx', async () => {
      sends++;
      throw fail(ms);
    })));
    assert.equal(sends, expected, label);
  }
  // The SDK's own retries follow the same rule.
  await withAttemptScope({ refusalSkipsRetries: () => true }, async () => {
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
