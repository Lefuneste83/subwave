// Which analyzer requests say they are a library run (music/analyzer-bulk.ts).
// What the analyzer does with it: analyzer_sidecar_contract_test.py.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';

const bodies: Record<string, unknown>[] = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, analyze_loaded: true, engines: ['analyze'], analyze_facets_capable: true }));
      return;
    }
    bodies.push(JSON.parse(raw));
    res.end(JSON.stringify({ ok: true, facets: {}, bpm: 120 }));
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.ANALYZE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const analyzer = await import('../src/music/analyzer.js');
const { asLibraryRun, bulkField } = await import('../src/music/analyzer-bulk.js');

after(() => { server.closeAllConnections(); server.close(); });

test('a request made inside a library run says so, on both request paths, and no other does', async () => {
  await analyzer.requestWholeBeatGrid('a', 'beat_grid');
  await analyzer.analyze('a', {});
  await asLibraryRun(async () => {
    await analyzer.requestWholeBeatGrid('a', 'beat_grid');
    await analyzer.analyze('a', {});
  });
  assert.deepEqual(bodies.map((b) => b.bulk), [undefined, undefined, true, true]);
  assert.equal('bulk' in bodies[0], false, 'an everyday request is the one an older analyzer was sent');
});

test('the mark follows the run through its awaits and never leaks out of it', async () => {
  const run = asLibraryRun(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return bulkField();
  });
  assert.deepEqual(bulkField(), {});
  assert.deepEqual(await run, { bulk: true });
  assert.deepEqual(bulkField(), {});
});
