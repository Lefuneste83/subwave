import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

/** Whether public/sw.js answers a request itself, rather than leaving it to the browser. */
function takes(path: string): boolean {
  const handlers: Record<string, (event: unknown) => void> = {};
  const worker = {
    location: new URL('https://radio.example/sw.js'),
    addEventListener: (type: string, handler: (event: unknown) => void) => { handlers[type] = handler; },
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: worker,
    URL,
    Response: { error: () => null },
    fetch: async () => ({ ok: false }),
    caches: { open: async () => ({ match: async () => undefined, put: async () => {} }) },
  });
  let taken = false;
  handlers.fetch!({
    request: { method: 'GET', url: new URL(path, 'https://radio.example').href },
    respondWith: () => { taken = true; },
  });
  return taken;
}

test('the service worker never touches a stream: its copy would play on after the player stopped', () => {
  for (const mount of ['mp3', 'opus', 'flac', 'aac', 'later']) {
    assert.equal(takes(`/stream.${mount}`), false, mount);
    assert.equal(takes(`/stream.${mount}?t=1-2&auth=x`), false, `${mount} with a query`);
  }
  assert.equal(takes('/api/now-playing'), false);
});

test('pages and build files still go through it', () => {
  assert.equal(takes('/listen'), true);
  assert.equal(takes('/_next/static/chunks/a.js'), true);
});
