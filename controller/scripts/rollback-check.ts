// Proves that the build in another checkout can take this station back: the
// other build seeds a state directory, this one runs on it, then the other one
// runs on it again. A one-off check for a trial, not part of `npm test`
// (it needs the other checkout); scripts/rollback-keys.test.ts pins the part
// that needs none.
//
//   npx tsx scripts/rollback-check.ts <other checkout's controller dir>
//
// Checked after the return: track_grid and track_structure row for row, the
// tempo and bars the other build derives from them, user_version, every
// settings key and value (settings.json) and every show (schedule.json), each
// whole-track grid read by the other build's own parser with the same beats,
// and an empty re-derive (`grid-apply`, dry).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const here = fileURLToPath(import.meta.url);
const own = resolve(here, '../..');
const [mode, tree = own, state = ''] = process.argv.slice(2);
const BYTES = 123;
const N = 200;

if (!['seed', 'settle', 'use', 'back'].includes(mode ?? '')) {
  const other = resolve(mode ?? '');
  const dir = createTempDir(join(tmpdir(), 'subwave-rollback-'));
  const step = (name: string, where: string) => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', here, name, where, dir], { cwd: where, stdio: 'inherit', env: { ...process.env, STATE_DIR: dir } });
    assert.equal(r.status, 0, `${name} in ${where}`);
  };
  try {
    step('seed', other);
    step('settle', other);
    step('use', own);
    step('back', other);
    console.log('\nrollback check passed');
  } finally {
    await removeTempDir(dir);
  }
  process.exit(0);
}

const load = (p: string) => import(pathToFileURL(join(tree, 'src', p)).href);
Object.assign(process.env, { STATE_DIR: state, NAVIDROME_URL: 'http://127.0.0.1:1', NAVIDROME_USER: 'x', NAVIDROME_PASS: 'x', LIQUIDSOAP_HOST: '127.0.0.1', LIQUIDSOAP_PORT: '1' });
for (const k of ['ANALYZE_DOWNBEATS', 'ANALYZE_AUDIO_EMBEDDING', 'ANALYZE_VOCAL_ACTIVITY']) delete process.env[k];

// An analyzer that answers what this build asks of a stored grid.
const level = (n: number, v: number) => Array(n).fill(v) as number[];
const asked: string[] = [];
const analyzer = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const send = (v: object) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(v)); };
  if (req.url === '/health') return send({ ok: true, engines: ['analyze'], analyze_bar_structure_capable: true });
  const p = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  const facet = p.facets?.[0] as string;
  asked.push(facet);
  if (facet === 'half_bar_drop') {
    return send({ ok: true, facets: { half_bar_drop: { status: 'ok', data: { half_bar_drop: { beatMs: 129 * 500, jumpDb: 20, kicks: '1'.repeat(p.half_bar_drop_line.lastK + 1) } } } } });
  }
  if (facet === 'bar_structure') {
    const n = 60;
    return send({ ok: true, facets: { bar_structure: { status: 'ok', data: { bar_structure: {
      structure_version: 1, runs: [[p.bar_structure_grid.segments[0].downbeatMs, 2_000_000, n]], kick: level(n, -0.5), kicks: level(n, 4), beatKicks: level(n, 15),
      bass: level(n, -3), mid: level(n, -2), high: level(n, -1), level: level(n, 0), melody: level(n, 12.5),
    } } } } });
  }
  return send({ ok: false, error: 'not here' });
});
await new Promise<void>((r) => analyzer.listen(0, '127.0.0.1', r));
process.env.ANALYZE_URL = `http://127.0.0.1:${(analyzer.address() as AddressInfo).port}`;

const db = await load('music/library-db.js');
const settings = await load('settings.js');
const codec = await load('music/beat-grid-codec.js');
const fit = await load('music/grid-fit.js');
const policy = await load('music/grid-policy.js');
const { runGridApply } = await load('music/grid-apply-cli.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });
await settings.load();
const { gridPolicyOptions } = await load('music/grid-policy-options.js');

// Every setting the earlier Hot Mix and the fork's grids have, off its default.
const AUDIO = {
  hotMixTrustedBarsOnly: false, hotMixFourBeatBarsOnly: true, percussionPhaseStored: true, wholeTrackGridShadow: true,
  barsOnMainSegment: true, barsFromKicks: true, beatThisTempo: true, unknownTempoTiming: true,
};
const block = (o: object) => ({ enabled: true, maxStepPct: 4, curve: [{ at: 0, bpm: 118 }, { at: 100, bpm: 126 }], closeRequests: false, phraseBars: 8, phraseMix: false, ...o });

// The build's own decoder and schema: what every reader of a grid goes through.
const { wholeTrackBeatGridSchema } = await load('schemas/beat-grid.js');
const readGrid = (g: any) => wholeTrackBeatGridSchema.safeParse(codec.decodeWholeBeatGrid(g.grid_json, g.grid_blob, g.encoding_version)).data;

const file = (name: string) => { try { return JSON.parse(readFileSync(join(state, name), 'utf8')); } catch { return null; } };
function dump() {
  const d = db.requireDb();
  const grids = d.prepare('SELECT * FROM whole_track_beat_grids ORDER BY track_id').all() as Array<Record<string, any>>;
  const rows = d.prepare('SELECT track_id FROM track_grid ORDER BY track_id').pluck().all() as string[];
  return {
    userVersion: d.pragma('user_version', { simple: true }),
    trackGrid: d.prepare('SELECT * FROM track_grid ORDER BY track_id').all(),
    trackStructure: d.prepare('SELECT * FROM track_structure ORDER BY track_id').all(),
    facets: d.prepare(`SELECT track_id, facet, status, reason FROM track_facet_status WHERE facet IN ('grid', 'structure') ORDER BY 1, 2`).all(),
    tempos: d.prepare('SELECT id, bpm, beats_json, bars_json, outro_json FROM tracks ORDER BY id').all(),
    verdicts: rows.map((id) => policy.gridDecision(db.getGrid(id), db.gridHeadTempo(id), gridPolicyOptions())),
    apply: runGridApply({ revert: false, reembedMoved: false, dryRun: true }).counts,
    revisions: grids.map((g) => [g.track_id, g.revision, g.status, g.source_bytes, g.model_sha256, g.measured_at]),
    whole: grids.map((g) => {
      const read = readGrid(g);
      assert.ok(read, `${g.track_id}: this build cannot read the stored grid`);
      return { id: g.track_id, beatsMs: read.beatsMs, downbeatsMs: read.downbeatsMs, decodeRepair: read.decodeRepair ?? null };
    }),
    settings: file('settings.json'),
    shows: file('schedule.json')?.shows,
  };
}

const at = join(state, 'rollback-before.json');
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

if (mode === 'seed') {
  const personaId = settings.get().personas[0].id;
  await settings.update({
    audio: AUDIO,
    shows: [
      { id: 's_mix', name: 'Mix', personaId, hotMix: block({}) },
      { id: 's_ready', name: 'Ready', personaId, hotMix: block({ phraseMix: true, phraseBars: 16, preferPhraseReady: true }) },
      { id: 's_plain', name: 'Plain', personaId },
    ],
  });
  const beatsMs = Array.from({ length: 256 }, (_, i) => i * 500);
  // By track: downbeats that agree, split between beat 1 and 3, or wander.
  const down = [(_: number) => 1, (j: number) => (j % 8 < 5 ? 0 : 2), (j: number) => Math.floor(j / 6) % 4];
  for (let i = 0; i < N; i++) {
    const id = `t${String(i).padStart(3, '0')}`;
    db.upsertTrackMeta(id, { title: id, artist: 'A', album: 'B', duration: 128, fileSize: BYTES });
    db.upsertTrackAnalysis(id, { bpm: i % 5 ? 120.2 : 80.4, musicalKey: '8A', loudnessLufs: -9, beats: [0, 500, 1000, 1500], bars: [0], source: 'full' });
    db.writeGridResult(id, { grid: {
      version: 1, engine: 'beat_this', model: 'final0', bpm: 120, beatsPerBar: i % 7 ? 4 : 2, segments: [{ anchorMs: 0, periodUs: 500_000, beats: 256, downbeatMs: 500 }],
      coverage: i % 4 ? 0.95 : 0.7, residualMs: 5, downbeatAgreement: i % 3 ? 0.6 : 0.95, mainShare: 0.95, downbeatHalfbar: i % 3 === 1 ? 0.95 : null,
      downbeatDropDb: null, downbeatPhase: null, decodedMs: 128_000,
    } });
    if (i % 2) {
      const n = 40;
      db.writeStructure(id, { version: 1, decodedMs: 128_000, bars: { runs: [[500, 2_000_000, n]], kick: level(n, 0), kicks: level(n, 4), bass: level(n, -2), mid: level(n, -1), high: level(n, -3), level: level(n, -1), melody: level(n, 6) } }, db.getGrid(id).measuredAt);
    }
    const beats = { status: 'ready', version: 1, backend: 'beat-this-onnx', model: 'small0', modelSha256: '5cff50fb031bc4a43b036f0af4835cf60bf8d43e6ccc8a7e676ed89db53f6eaf',
      preprocessingVersion: 1, durationMs: 128_000, beatsMs, downbeatsMs: Array.from({ length: 63 }, (_, j) => (j * 4 + down[i % 3]!(j)) * 500),
      source: { sha256: 'a'.repeat(64), bytes: BYTES, complete: true },
      ...(i % 10 === 0 ? { decodeRepair: { frames: 3, ms: 78, positionsMs: [1, 2, 3] } } : {}) };
    const { blob, encoding } = codec.encodeWholeBeatGrid(beats);
    db.requireDb().prepare(`INSERT INTO whole_track_beat_grids (track_id, revision, grid_json, grid_blob, encoding_version, status, source_bytes, model, model_sha256, measured_at)
      VALUES (?, ?, '{}', ?, ?, 'ready', ?, 'small0', ?, '2026-12-01T00:00:00.000Z')`).run(id, `r-${id}`, blob, encoding, BYTES, beats.modelSha256);
  }
  runGridApply({ revert: false, reembedMoved: false, dryRun: false });
} else if (mode === 'settle') {
  // The baseline is what the other build holds after a cold load and a save
  // of its own: a first save leaves defaults out that a load then fills in.
  await settings.update({ audio: { beatGridBackgroundPaused: false } });
  writeFileSync(at, JSON.stringify(dump()));
} else if (mode === 'use') {
  // What a trial does to the state: a save from the admin, new evidence on
  // the stored grids, bars and phases, marks for new tracks.
  const before = JSON.parse(readFileSync(at, 'utf8'));
  await settings.update({ audio: { beatGridBackgroundPaused: true } });
  await settings.update({ shows: settings.get().shows });
  const { prepareHalfBarDrop } = await load('music/whole-beat-grid.js');
  const out: Record<string, number> = {};
  for (const [id] of before.revisions) {
    const r = await prepareHalfBarDrop(id, 'beat-grid', true);
    out[r.outcome] = (out[r.outcome] ?? 0) + 1;
  }
  db.setNewTrackMarking(true);
  const d = db.requireDb();
  const has = (key: string) => d.prepare('SELECT grid_json, grid_blob, encoding_version FROM whole_track_beat_grids').all()
    .filter((g: any) => (codec.decodeWholeBeatGrid(g.grid_json, g.grid_blob, g.encoding_version) as any)[key]).length;
  const bars = d.prepare('SELECT count(*) FROM track_bar_structures').pluck().get();
  console.log(`trial build: ${JSON.stringify(out)}; ${has('halfBarDrop')} grids with a drop, ${has('kickBeats')} with kicks, ${bars} bar structures`);
  assert.ok(has('halfBarDrop') > 0 && has('kickBeats') > 0 && bars > 0, 'the trial wrote its evidence');
} else {
  const before = JSON.parse(readFileSync(at, 'utf8'));
  // The other build saves too, so a key it lost at load would be gone now.
  await settings.update({ audio: { beatGridBackgroundPaused: false } });
  const now = plain(dump());
  for (const key of Object.keys(before)) {
    assert.deepEqual(now[key], before[key], `${key} changed across the trial`);
    console.log(`  same after the return: ${key}`);
  }
  for (const [k, v] of Object.entries(AUDIO)) assert.equal(settings.get().audio[k], v, k);
  // The grids with the trial's evidence, fitted by this build: a tempo never
  // moves; a bar line may only be placed by the drop, as this build places it.
  const d = db.requireDb();
  let moved = 0;
  for (const g of d.prepare('SELECT * FROM whole_track_beat_grids').all()) {
    const read = readGrid(g);
    const withDrop = fit.fitWholeTrackGrid(read);
    const without = fit.fitWholeTrackGrid({ ...read, halfBarDrop: undefined });
    assert.equal(withDrop.bpm, without.bpm);
    if (withDrop.downbeatPhase === 'drop') moved++;
  }
  console.log(`  whole-track fits with a drop placed: ${moved}, none with another tempo`);
  // Rows this build deletes or adopts meet the trial's triggers.
  db.upsertTrackMeta('new-after', { title: 'n', artist: 'A' });
  d.prepare('DELETE FROM whole_track_beat_grids WHERE track_id = ?').run('t000');
  d.prepare('DELETE FROM tracks WHERE id = ?').run('t001');
  console.log('  inserts and deletes work with the tables and triggers the trial left');
}
db.close();
analyzer.closeAllConnections();
analyzer.close();
process.exit(0);
