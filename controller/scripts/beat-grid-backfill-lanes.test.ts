// Fork: the library beat-grid backfill runs one lane per configured analyzer
// worker (beat-grid-backfill-policy.ts), never takes the on-air preparation
// slot, and yields to on-air work. A sidecar that advertises no pool size
// keeps the original one-at-a-time loop (whole-beat-grid.test.ts covers it).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const state = createTempDir(join(tmpdir(), 'subwave-grid-lanes-'));
process.env.STATE_DIR = state;
process.env.NAVIDROME_URL = 'http://127.0.0.1:1';
process.env.NAVIDROME_USER = 'fixture';
process.env.NAVIDROME_PASS = 'fixture';
process.env.LIQUIDSOAP_HOST = '127.0.0.1';
process.env.LIQUIDSOAP_PORT = '1';
process.env.ANALYZE_CONCURRENCY = '4';
delete process.env.ANALYZE_DOWNBEATS;

const POOL = 3;
let inFlight = 0;
let maxInFlight = 0;
let measured = 0;
let hold: Promise<void> | null = null;
let releaseHold: () => void = () => {};
const holdRequests = () => { hold = new Promise<void>(resolve => { releaseHold = resolve; }); };
const freeRequests = () => { hold = null; releaseHold(); };

const sidecar = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const send = (value: object) => res.end(JSON.stringify(value));
  if (req.url === '/health') return send({ ok: true, engines: ['analyze'], analyze_concurrency: POOL });
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  const facet = payload.facets[0];
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  try {
    while (hold) await hold;
    await delay(5);
  } finally {
    inFlight--;
  }
  measured++;
  return send({ ok: true, facets: { [facet]: { status: 'ok', data: { whole_beat_grid: {
    status: 'ready', version: 1, backend: 'beat-this-onnx', model: 'small0',
    modelSha256: '5cff50fb031bc4a43b036f0af4835cf60bf8d43e6ccc8a7e676ed89db53f6eaf',
    preprocessingVersion: 1, durationMs: 2000, source: { sha256: 'a'.repeat(64), bytes: 123, complete: true },
    beatsMs: [0, 500, 1000, 1500], downbeatsMs: [0, 1000],
  } } } } });
});
await new Promise<void>(resolve => sidecar.listen(0, '127.0.0.1', resolve));
process.env.ANALYZE_URL = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;

const db = await import('../src/music/library-db.js');
const settings = await import('../src/settings.js');
const slot = await import('../src/music/analyzer-job-slot.js');
const grids = await import('../src/music/whole-beat-grid.js');
const backfill = await import('../src/music/beat-grid-backfill.js');
const { backfillLanes, bulkLaneMayStart } = await import('../src/music/beat-grid-backfill-policy.js');
await db.open({ embeddingDim: 8 });
const file = { title: 'Fixture', artist: 'Fixture', fileSize: 123 };

test.after(async () => {
  db.close();
  sidecar.closeAllConnections();
  await new Promise<void>(resolve => sidecar.close(() => resolve()));
  await removeTempDir(state);
});

const until = async (what: () => boolean, label: string, tries = 250) => {
  for (let i = 0; i < tries && !what(); i++) await delay(20);
  assert.ok(what(), label);
};

test('lanes are the smaller of the two concurrency figures; an unadvertised pool is one lane', () => {
  assert.equal(backfillLanes(4, 4), 4);
  assert.equal(backfillLanes(4, 3), 3);
  assert.equal(backfillLanes(2, 8), 2);
  assert.equal(backfillLanes(4, null), 1, 'a sidecar that does not advertise keeps the serial loop');
  assert.equal(backfillLanes(1, 4), 1);
  assert.equal(backfillLanes(Number.NaN, 4), 1);
  assert.equal(backfillLanes(4, 0), 1);
  assert.equal(bulkLaneMayStart({ onAirGridPreparing: false, pickTimeStemsRunning: false }), true);
  assert.equal(bulkLaneMayStart({ onAirGridPreparing: true, pickTimeStemsRunning: false }), false);
  assert.equal(bulkLaneMayStart({ onAirGridPreparing: false, pickTimeStemsRunning: true }), false);
});

test('the backfill runs one lane per worker, leaves the on-air slot free and yields to on-air work', async () => {
  await settings.update({ audio: { wholeTrackBeatGrids: true } });
  const ids = Array.from({ length: 9 }, (_, i) => `lane-${i}`);
  for (const id of ids) db.upsertTrackMeta(id, file);
  db.upsertTrackMeta('on-air-pick', file);

  holdRequests();
  assert.equal(backfill.startBeatGridBackfill(ids.length, false, () => false), true);
  await until(() => inFlight === POOL, `${POOL} lanes in flight`);
  await delay(150);
  assert.equal(inFlight, POOL, 'never wider than the pool');
  assert.equal(grids.bulkBeatGridsInFlight(), POOL);
  // Bulk lanes never take the on-air slot: pick-time stems can still claim it.
  assert.equal(slot.analyzerJobActive('beat-grid'), false);

  // An on-air preparation still runs while the lanes are busy...
  const onAir = grids.prepareWholeBeatGrid('on-air-pick', 'cpu');
  await until(() => inFlight === POOL + 1, 'the on-air preparation reached the analyzer');
  assert.equal(grids.onAirBeatGridPreparing(), true);
  // ...and a track already being measured is never measured twice.
  const busy = await grids.prepareWholeBeatGrid('lane-0', 'cpu');
  assert.partialDeepStrictEqual(busy, { outcome: 'conflict', code: 'grid-busy' });

  // While on-air work holds the analyzer, no lane starts a new track.
  const measuredBefore = measured;
  freeRequests();
  assert.equal((await onAir).outcome, 'measured');
  assert.equal(slot.claimAnalyzerJob('pick-time-stems'), true);
  try {
    holdRequests();
    await delay(300);
    // Lanes that were mid-request finish; none starts another.
    assert.ok(inFlight <= POOL);
    const started = measured + inFlight - measuredBefore;
    await delay(300);
    assert.equal(measured + inFlight - measuredBefore, started, 'no lane started a track while stems ran');
    assert.equal(backfill.beatGridStatus().job?.waiting, true);
  } finally {
    slot.releaseAnalyzerJob('pick-time-stems');
    freeRequests();
  }

  await until(() => backfill.beatGridStatus().job?.status === 'complete', 'the backfill completed');
  const job = backfill.beatGridStatus().job!;
  assert.equal(job.ready, ids.length, 'every track measured once');
  assert.equal(job.failed, 0);
  assert.equal(maxInFlight, POOL + 1, 'the lanes plus the one on-air preparation, never more');
  for (const id of ids) assert.equal(grids.savedWholeBeatGrid(id)?.status, 'ready', id);
});

test('a failing lane stops every lane and fails the run', async () => {
  const ids = Array.from({ length: 6 }, (_, i) => `fail-${i}`);
  for (const id of ids) db.upsertTrackMeta(id, file);
  holdRequests();
  assert.equal(backfill.startBeatGridBackfill(ids.length, false, () => false), true);
  await until(() => inFlight === POOL, 'lanes in flight');
  // Turning Beat This off mid-run is a configuration change the lanes must stop on.
  await settings.update({ audio: { wholeTrackBeatGrids: false, wholeTrackGridShadow: false } });
  freeRequests();
  await until(() => backfill.beatGridStatus().job?.status !== 'running', 'the run ended');
  assert.equal(backfill.beatGridStatus().job?.status, 'failed');
  await delay(200);
  assert.equal(inFlight, 0, 'no lane kept going');
});
