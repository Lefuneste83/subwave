// Fork (B47): the whole-track grid's damage record and the sticky "too
// damaged" verdict. A file the analyzer refused (a mid-file decode error its
// tolerant decode would not take) is left out of the Backfill and the
// background preparation until its size changes; a tolerated one keeps its
// grid, stamped with what was filled; a clean measurement clears the record.
// Run: npm test -- beat-grid-damage
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const state = createTempDir(join(tmpdir(), 'subwave-grid-damage-'));
process.env.STATE_DIR = state;
process.env.NAVIDROME_URL = 'http://127.0.0.1:1';
process.env.NAVIDROME_USER = 'fixture';
process.env.NAVIDROME_PASS = 'fixture';
process.env.LIQUIDSOAP_HOST = '127.0.0.1';
process.env.LIQUIDSOAP_PORT = '1';
delete process.env.ANALYZE_DOWNBEATS;

const SHA = 'b'.repeat(64);
type Answer = 'clean' | 'tolerated' | 'refused' | 'refused-unfingerprinted' | `why:${string}`;
const answers = new Map<string, Answer>();
const requests: string[] = [];
// The size the analyzer fingerprints, per track (default: the id's suffix).
const sizes = new Map<string, number>();
const grid = (bytes: number, extra: object = {}) => ({
  status: 'ready', version: 1, backend: 'beat-this-onnx', model: 'small0',
  modelSha256: '5cff50fb031bc4a43b036f0af4835cf60bf8d43e6ccc8a7e676ed89db53f6eaf',
  preprocessingVersion: 1, durationMs: 2000, source: { sha256: SHA, bytes, complete: true },
  beatsMs: [0, 500, 1000, 1500], downbeatsMs: [0, 1000], ...extra,
});
const tolerantNote = { kind: 'mid', atMs: 10_423, endMs: 30_000, lostFrames: 3, lostMs: 78, positionsMs: [10_423, 18_286], tolerated: true };
const refusedNote = { kind: 'mid', atMs: 2_612, endMs: 30_000, lostFrames: 12, lostMs: 313, positionsMs: [2_612, 4_180], tolerated: false };
// B47 follow-up: each refusal the analyzer makes, as it now answers it (the
// note names its reason; the fingerprint rides beside it).
const REFUSALS: Record<string, { reason: string; note: object; workerReason: string }> = {
  truncated: { reason: 'the recording decoded short of its header duration', workerReason: 'truncated',
    note: { kind: 'tail', atMs: 309_551, endMs: 321_466, lostMs: 11_915, lostFrames: 457, positionsMs: [309_551], tolerated: false, reason: 'truncated' } },
  'truncated-no-count': { reason: 'the recording decoded short of its header duration', workerReason: 'truncated',
    note: { kind: 'tail', atMs: 20_000, endMs: 30_000, lostMs: 10_000, positionsMs: [20_000], tolerated: false, reason: 'truncated' } },
  'too-damaged': { reason: 'ffmpeg failed', workerReason: 'too-damaged', note: { ...refusedNote, reason: 'too-damaged' } },
  'still-errors': { reason: 'ffmpeg failed', workerReason: 'still-errors',
    note: { kind: 'mid', atMs: 5_000, endMs: 30_000, lostFrames: 2, lostMs: 52, positionsMs: [5_000], tolerated: false, reason: 'still-errors' } },
  'length-off': { reason: 'ffmpeg failed', workerReason: 'length-off',
    note: { kind: 'mid', atMs: 5_000, endMs: 30_000, lostFrames: 2, lostMs: 52, positionsMs: [5_000], tolerated: false, reason: 'length-off' } },
  uncounted: { reason: 'ffmpeg failed', workerReason: 'uncounted', note: { kind: 'mid', atMs: 7_000, endMs: 30_000, reason: 'uncounted' } },
  unsupported: { reason: 'ffmpeg failed', workerReason: 'unsupported', note: { kind: 'mid', atMs: 90_000, endMs: 190_000, reason: 'unsupported' } },
};

const sidecar = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const send = (value: object) => res.end(JSON.stringify(value));
  if (req.url === '/health') return send({ ok: true, engines: ['analyze'] });
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  const facet = payload.facets[0];
  const id = new URL(payload.url).searchParams.get('id') ?? '';
  requests.push(id);
  const bytes = sizes.get(id) ?? (Number(id.split('-').at(-1)) || 123);
  const kind = answers.get(id) ?? 'clean';
  const ok = (data: object) => send({ ok: true, facets: { [facet]: { status: 'ok', data } } });
  if (kind === 'clean') return ok({ whole_beat_grid: grid(bytes) });
  if (kind === 'tolerated') {
    return ok({ decode_error: tolerantNote, whole_beat_grid: grid(bytes, { decodeRepair: { frames: 3, ms: 78, positionsMs: [10_423, 18_286] } }) });
  }
  if (kind.startsWith('why:')) {
    const r = REFUSALS[kind.slice(4)]!;
    return send({ ok: true, facets: { [facet]: { status: 'failed', reason: r.reason,
      data: { decode_error: r.note, beat_grid_source: { sha256: SHA, bytes, complete: true } } } } });
  }
  const source = kind === 'refused' ? { beat_grid_source: { sha256: SHA, bytes, complete: true } } : {};
  return send({ ok: true, facets: { [facet]: { status: 'failed', reason: 'ffmpeg failed', data: { decode_error: refusedNote, ...source } } } });
});
await new Promise<void>(resolve => sidecar.listen(0, '127.0.0.1', resolve));
process.env.ANALYZE_URL = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;

const db = await import('../src/music/library-db.js');
const settings = await import('../src/settings.js');
const grids = await import('../src/music/whole-beat-grid.js');
const backfill = await import('../src/music/beat-grid-backfill.js');
const { decodeWholeBeatGrid } = await import('../src/music/beat-grid-codec.js');
const policy = await import('../src/music/beat-grid-damage-policy.js');
await db.open({ embeddingDim: 8 });
await settings.update({ audio: { wholeTrackGridShadow: true } });
backfill._setBackfillPacingForTests({ waitMs: 5, yieldMs: 1 });

test.after(async () => {
  backfill._setBackfillPacingForTests(null);
  db.close();
  sidecar.closeAllConnections();
  await new Promise<void>(resolve => sidecar.close(() => resolve()));
  await removeTempDir(state);
});

const until = async (what: () => boolean, label: string, tries = 500) => {
  for (let i = 0; i < tries && !what(); i++) await delay(10);
  assert.ok(what(), label);
};
const damage = (id: string) => db.requireDb().prepare('SELECT * FROM whole_track_grid_damage WHERE track_id = ?').get(id) as
  Record<string, unknown> | undefined;
const track = (id: string, bytes: number) => db.upsertTrackMeta(id, { title: id, artist: 'Fixture', fileSize: bytes });

async function runBackfill(): Promise<string[]> {
  const before = requests.length;
  assert.equal(backfill.startBeatGridBackfill(0, false, () => false), true);
  await until(() => backfill.beatGridStatus().job?.status === 'complete', 'the backfill completed');
  return requests.slice(before);
}

test('policy: the verdict of each outcome, and when a refusal holds (JS and SQL agree)', () => {
  const mid = { kind: 'mid' as const, atMs: 1, endMs: 2 };
  const tail = { kind: 'tail' as const, atMs: 1, endMs: 2 };
  assert.equal(policy.damageVerdictOf('measured', undefined), 'clear');
  assert.equal(policy.damageVerdictOf('measured', tail), 'tolerated');
  assert.equal(policy.damageVerdictOf('measured', { ...mid, tolerated: true }), 'tolerated');
  assert.equal(policy.damageVerdictOf('failed', mid), 'refused');
  assert.equal(policy.damageVerdictOf('failed', tail), null, 'a failure after a kept tail says nothing about the file');
  assert.equal(policy.damageVerdictOf('failed', undefined), null);
  // B47 follow-up: a note that names a reason is a refusal, whatever its
  // kind (a truncated file is a `tail`); a mid-file fill the decode KEPT
  // says nothing when a later step fails.
  for (const reason of Object.keys(policy.GRID_DAMAGE_REASONS) as Array<keyof typeof policy.GRID_DAMAGE_REASONS>) {
    assert.equal(policy.damageVerdictOf('failed', { ...tail, reason }), 'refused', reason);
    assert.equal(policy.damageVerdictOf('failed', { ...mid, reason, tolerated: false }), 'refused', reason);
  }
  assert.equal(policy.damageVerdictOf('failed', { ...mid, tolerated: true }), null, 'a kept fill, a later failure');
  assert.equal(policy.damageVerdictOf('failed', { ...mid, tolerated: false }), 'refused', 'an older analyzer\'s refusal');
  assert.deepEqual(Object.keys(policy.GRID_DAMAGE_REASONS).sort(),
    ['length-off', 'still-errors', 'too-damaged', 'truncated', 'uncounted', 'unsupported'],
    'the analyzer\'s WHOLE_GRID_REFUSAL_REASONS, each worded');

  const d = new Database(':memory:');
  d.exec(`CREATE TABLE tracks (id TEXT PRIMARY KEY, file_size INTEGER);
    CREATE TABLE ${policy.GRID_DAMAGE_TABLE} (track_id TEXT PRIMARY KEY, verdict TEXT, source_bytes INTEGER)`);
  const cases: Array<[string | null, number | null, number | null]> = [];
  for (const verdict of ['refused', 'tolerated', 'pending', null]) {
    for (const sourceBytes of [100, 101, null]) {
      for (const fileSize of [100, null]) cases.push([verdict, sourceBytes, fileSize]);
    }
  }
  cases.forEach(([verdict, sourceBytes, fileSize], i) => {
    d.prepare('INSERT INTO tracks VALUES (?, ?)').run(`t${i}`, fileSize);
    if (verdict) d.prepare(`INSERT INTO ${policy.GRID_DAMAGE_TABLE} VALUES (?, ?, ?)`).run(`t${i}`, verdict, sourceBytes);
  });
  const sql = d.prepare(`SELECT (${policy.DAMAGE_HOLDS_SQL}) AS held FROM tracks t WHERE t.id = ?`);
  let holding = 0;
  cases.forEach(([verdict, sourceBytes, fileSize], i) => {
    const js = policy.damageHolds(verdict ? { verdict, sourceBytes } : null, fileSize);
    assert.equal(!!(sql.get(`t${i}`) as { held: number }).held, js, `case ${i}: ${verdict} ${sourceBytes} ${fileSize}`);
    if (js) holding++;
  });
  assert.equal(holding, 1, 'only a refusal on the same size holds');
  d.close();
});

test('policy: the decode note is read leniently', () => {
  assert.deepEqual(policy.decodeErrorOf({ kind: 'mid', atMs: 5, endMs: 9 }), { kind: 'mid', atMs: 5, endMs: 9 });
  assert.deepEqual(policy.decodeErrorOf(tolerantNote), tolerantNote);
  assert.deepEqual(policy.decodeErrorOf({ kind: 'mid', atMs: 5, endMs: 'x', lostFrames: 2, positionsMs: [1, 'a', 3] }),
    { kind: 'mid', atMs: 5, endMs: null, lostFrames: 2, positionsMs: [1, 3] });
  assert.equal(policy.decodeErrorOf({ kind: 'end', atMs: 5 }), undefined);
  assert.equal(policy.decodeErrorOf({ kind: 'mid' }), undefined);
  // The reason is kept when it is one the report can word; a truncation's
  // loss stands in milliseconds when no frame count was available.
  assert.deepEqual(policy.decodeErrorOf(REFUSALS.truncated!.note), REFUSALS.truncated!.note);
  assert.deepEqual(policy.decodeErrorOf({ kind: 'tail', atMs: 20, endMs: 30, lostMs: 10, positionsMs: [20], reason: 'truncated' }),
    { kind: 'tail', atMs: 20, endMs: 30, lostMs: 10, positionsMs: [20], reason: 'truncated' });
  assert.deepEqual(policy.decodeErrorOf({ kind: 'mid', atMs: 5, endMs: 9, reason: 'gremlins' }), { kind: 'mid', atMs: 5, endMs: 9 });
  assert.deepEqual(policy.decodeErrorOf({ kind: 'mid', atMs: 5, endMs: 9, reason: 'toString' }), { kind: 'mid', atMs: 5, endMs: 9 });
});

test('a tolerated file keeps its grid, stamped, and is recorded as tolerated', async () => {
  track('tolerated-123', 123);
  answers.set('tolerated-123', 'tolerated');
  const result = await grids.prepareWholeBeatGrid('tolerated-123', 'gpu');
  assert.equal(result.outcome, 'measured');
  const row = db.requireDb().prepare('SELECT grid_json, grid_blob, encoding_version FROM whole_track_beat_grids WHERE track_id = ?')
    .get('tolerated-123') as { grid_json: string; grid_blob: Buffer; encoding_version: number };
  const stored = decodeWholeBeatGrid(row.grid_json, row.grid_blob, row.encoding_version) as Record<string, unknown>;
  assert.deepEqual(stored.decodeRepair, { frames: 3, ms: 78, positionsMs: [10_423, 18_286] }, 'the stamp survives the codec');
  assert.equal(grids.cachedWholeBeatGridEvidence('tolerated-123')?.grid.decodeRepair?.frames, 3);
  assert.partialDeepStrictEqual(damage('tolerated-123'), {
    verdict: 'tolerated', kind: 'mid', at_ms: 10_423, lost_frames: 3, lost_ms: 78, positions_json: '[10423,18286]',
    source_bytes: 123, source_sha256: SHA,
  });
});

test('a refused file is not retried by the Backfill or the background until its size changes', async () => {
  track('refused-200', 200);
  answers.set('refused-200', 'refused');
  const first = await grids.prepareWholeBeatGrid('refused-200', 'gpu');
  assert.equal(first.outcome, 'failed');
  assert.partialDeepStrictEqual(damage('refused-200'), {
    verdict: 'refused', kind: 'mid', lost_frames: 12, lost_ms: 313, source_bytes: 200, source_sha256: SHA,
  });

  // Every run leaves it out, and says so once.
  const seen = await runBackfill();
  assert.ok(!seen.includes('refused-200'), `the Backfill retried a held file: ${seen.join(', ')}`);
  const job = backfill.beatGridStatus().job!;
  const lines = backfill.beatGridLogSince(0, job.logId)!.entries.map(e => JSON.stringify(e.line));
  assert.ok(lines.some(l => l.includes("1 track left out: too damaged to measure, file unchanged since")), lines.join('\n'));
  assert.equal((await runBackfill()).includes('refused-200'), false, 'a second scan leaves it out too');
  const before = requests.length;
  await grids.prepareQueuedWholeBeatGrid([{ id: 'refused-200', duration: 120 }]);
  assert.equal(requests.length, before, 'the background preparation left it alone');

  // An explicit preparation of that one track still measures it.
  await grids.prepareWholeBeatGrid('refused-200', 'gpu');
  assert.equal(requests.at(-1), 'refused-200');

  // The file changes (a replacement, a repair): the walk records its new
  // size (replaced-file-policy), and the next scan takes it again.
  answers.set('refused-200', 'refused');
  db.requireDb().prepare('UPDATE tracks SET file_size = 201 WHERE id = ?').run('refused-200');
  sizes.set('refused-200', 201);
  assert.ok((await runBackfill()).includes('refused-200'), 'the changed file was retried');
  assert.equal(damage('refused-200')?.source_bytes, 201, 'still refused: the verdict now names the new file');
  assert.equal((await runBackfill()).includes('refused-200'), false, 'and holds again');
  // The walk's clear of a replaced file drops its record with its grid, and a
  // clean measurement of the new one leaves none.
  db.clearTrackAudio('refused-200', 202);
  sizes.set('refused-200', 202);
  assert.equal(damage('refused-200'), undefined, 'the replaced file\'s record went with its analysis');
  answers.set('refused-200', 'clean');
  assert.ok((await runBackfill()).includes('refused-200'));
  assert.equal(damage('refused-200'), undefined);
  // A clean re-measure clears a tolerated record too.
  answers.set('tolerated-123', 'clean');
  await grids.prepareWholeBeatGrid('tolerated-123', 'gpu', true);
  assert.equal(damage('tolerated-123'), undefined, 'a clean measurement clears the record');
});

test('a refusal with no fingerprint, or on a library row of unknown size, never holds', async () => {
  track('nofp-300', 300);
  answers.set('nofp-300', 'refused-unfingerprinted');
  await grids.prepareWholeBeatGrid('nofp-300', 'gpu');
  assert.equal(damage('nofp-300')?.verdict, 'refused');
  assert.equal(damage('nofp-300')?.source_bytes, null);
  assert.ok((await runBackfill()).includes('nofp-300'), 'retried: the change cannot be told');
});

test('a station whose damage table is missing measures and retries as before', async () => {
  track('notable-400', 400);
  answers.set('notable-400', 'refused');
  db.requireDb().exec('ALTER TABLE whole_track_grid_damage RENAME TO zz_damage_aside');
  try {
    assert.equal((await grids.prepareWholeBeatGrid('notable-400', 'gpu')).outcome, 'failed');
    answers.set('notable-400', 'tolerated');
    assert.equal((await grids.prepareWholeBeatGrid('notable-400', 'gpu')).outcome, 'measured', 'the grid is saved without its record');
    answers.set('notable-400', 'refused');
    track('notable-401', 401);
    answers.set('notable-401', 'refused');
    assert.ok((await runBackfill()).includes('notable-401'));
  } finally {
    db.requireDb().exec('ALTER TABLE zz_damage_aside RENAME TO whole_track_grid_damage');
  }
});

test('every refusal is recorded with its reason, held, and counted for the Library page', async () => {
  const { gridDamageCounts } = await import('../src/music/beat-grid-damage.js');
  await runBackfill(); // settle what earlier tests left due
  const before = gridDamageCounts(db.requireDb());
  let size = 500;
  for (const [name, r] of Object.entries(REFUSALS)) {
    const id = `why-${name}-${++size}`;
    track(id, size);
    answers.set(id, `why:${name}`);
    const out = await grids.prepareWholeBeatGrid(id, 'gpu');
    assert.equal(out.outcome, 'failed', name);
    const note = r.note as Record<string, unknown>;
    assert.partialDeepStrictEqual(damage(id), {
      verdict: 'refused', kind: note.kind, reason: r.workerReason, at_ms: note.atMs, end_ms: note.endMs,
      lost_frames: note.lostFrames ?? null, lost_ms: note.lostMs ?? null, source_bytes: size, source_sha256: SHA,
    }, name);
  }
  const seen = await runBackfill();
  const held = Object.keys(REFUSALS).filter((name, i) => seen.includes(`why-${name}-${501 + i}`));
  assert.deepEqual(held, [], 'every refusal kind is held from the Backfill');
  const after = gridDamageCounts(db.requireDb());
  assert.equal(after.refused - before.refused, Object.keys(REFUSALS).length);
  assert.equal(after.tolerated, before.tolerated);
  // A refused file measured cleanly later has no reason left over; a kept one
  // never carries one.
  answers.set('why-truncated-501', 'clean');
  await grids.prepareWholeBeatGrid('why-truncated-501', 'gpu', true);
  assert.equal(damage('why-truncated-501'), undefined);
  answers.set('why-uncounted-506', 'tolerated');
  await grids.prepareWholeBeatGrid('why-uncounted-506', 'gpu', true);
  assert.partialDeepStrictEqual(damage('why-uncounted-506'), { verdict: 'tolerated', reason: null });
});

test('a damage table made before reasons gains the column on open, rows kept', async () => {
  const d = db.requireDb();
  d.exec('ALTER TABLE whole_track_grid_damage DROP COLUMN reason');
  const rows = (d.prepare('SELECT COUNT(*) AS n FROM whole_track_grid_damage').get() as { n: number }).n;
  db.close();
  await db.open({ embeddingDim: 8 });
  const cols = (db.requireDb().prepare('PRAGMA table_info(whole_track_grid_damage)').all() as Array<{ name: string }>).map(c => c.name);
  assert.ok(cols.includes('reason'), cols.join(', '));
  assert.equal((db.requireDb().prepare('SELECT COUNT(*) AS n FROM whole_track_grid_damage').get() as { n: number }).n, rows);
});
