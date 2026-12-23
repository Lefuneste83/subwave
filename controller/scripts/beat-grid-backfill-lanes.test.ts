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
  for (const id of ids) assert.equal(grids.cachedWholeBeatGridEvidence(id)?.grid.status, 'ready', id);

  // The run's live log: a start, one line per track, the wait for on-air work
  // said once with its end, and the summary; closed when the run ends.
  const page = backfill.beatGridLogSince(0, job.logId)!;
  assert.ok(page, 'the run has a log');
  assert.equal(page.runId, job.logId);
  assert.equal(page.closed, true);
  const lines = page.entries.map(e => (typeof e.line === 'string' ? e.line : e.line.text));
  assert.match(lines[0], /finding eligible tracks/);
  assert.ok(lines.some(l => /^9 tracks to measure, 3 at a time\.$/.test(l)), lines.join('\n'));
  assert.equal(lines.filter(l => l.startsWith('Ready · Fixture – Fixture · ')).length, ids.length);
  assert.equal(lines.filter(l => /busy with on-air work/.test(l)).length, 1, 'the wait is said once');
  assert.ok(lines.includes('Resumed.'));
  assert.equal(lines.at(-1), 'Done: 9 ready, 0 no usable grid, 0 skipped, 0 failed.');
  // A reader that already has the lines gets nothing new; a stale run id reads from the start.
  assert.equal(backfill.beatGridLogSince(page.nextSeq, job.logId)!.entries.length, 0);
  assert.equal(backfill.beatGridLogSince(page.nextSeq, 'an-older-run')!.entries.length, page.entries.length);
});

test('the log says what happened to each track, and where a decode error was', async () => {
  const { backfillLine, clock, waitLine } = await import('../src/music/beat-grid-backfill-log.js');
  assert.equal(clock(65_400), '1:05');
  assert.equal(clock(3_725_000), '1:02:05');
  assert.equal(clock(null), '?');
  assert.deepEqual(backfillLine('A – B', { outcome: 'measured', grid: { status: 'ready' }, device: 'gpu' }, 2140),
    { kind: 'success', text: 'Ready · A – B · 2.1 s on CUDA' });
  assert.deepEqual(backfillLine('A – B', { outcome: 'measured', grid: { status: 'ready' }, device: 'gpu',
    decodeError: { kind: 'tail', atMs: 245_300, endMs: 245_310 } }, 2000),
  { kind: 'warning', text: 'Ready · A – B · 2.0 s on CUDA · last-frame decode error at 4:05 kept' });
  assert.deepEqual(backfillLine('A – B', { outcome: 'failed', reason: 'x', decodeError: { kind: 'mid', atMs: 49_660, endMs: 521_980 } }, 900),
    { kind: 'error', text: 'Failed · A – B · mid-file decode error at 0:50 of 8:42: the file is damaged · 0.9 s' });
  assert.deepEqual(backfillLine('A – B', { outcome: 'failed', reason: 'The analyzer could not measure a whole-track beat grid.' }, 1000),
    { kind: 'error', text: 'Failed · A – B · The analyzer could not measure a whole-track beat grid. · 1.0 s' });
  assert.equal(backfillLine('A – B', { outcome: 'measured', grid: { status: 'sparse' }, device: 'cpu' }, 3000).text,
    'No usable grid · A – B · 3.0 s on CPU');
  assert.equal(backfillLine('A – B', { outcome: 'measured', grid: { status: 'ready' }, device: 'cpu', fallbackReason: 'CUDA out of memory' }, 3000).fallback,
    'CPU fallback for A – B: CUDA out of memory');
  assert.equal(backfillLine('A – B', { outcome: 'reused' }, 10).text, 'Skipped · A – B · its grid is current');
  assert.match(waitLine('quiet'), /quiet time/);
  assert.equal(waitLine('other'), 'Waiting: other.');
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
