// Fork (B46a): the Damaged files report, source-agnostic. Every row comes from
// library.db (the whole-track grid's damage record joined with the library
// row), the path is the source's own `path` verbatim (blank when it gave
// none), the HTML groups by artist then album with the counts first, the CSV
// carries the same rows, and the CLI writes both into the state dir under an
// anchored, dated name.
// Run: npm test -- damaged-files-report
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const state = createTempDir(join(tmpdir(), 'subwave-damaged-files-'));
process.env.STATE_DIR = state;
process.env.NAVIDROME_URL = 'http://127.0.0.1:1';
process.env.NAVIDROME_USER = 'fixture';
process.env.NAVIDROME_PASS = 'fixture';

const db = await import('../src/music/library-db.js');
const { recordGridDamage } = await import('../src/music/beat-grid-damage.js');
const report = await import('../src/music/damaged-files-report.js');
const { seedFromEvents } = await import('../src/music/damaged-files-cli.js');
await db.open({ embeddingDim: 8 });

test.after(async () => {
  db.close();
  await removeTempDir(state);
});

const SHA = 'c'.repeat(64);
const put = (id: string, meta: Record<string, unknown>) => db.upsertTrackMeta(id, { title: id, artist: 'Fixture', ...meta });
// Navidrome (relative to its library), Jellyfin (the item's Path, absolute in
// its own container), Plex (a Windows server's part file), none at all, and a
// path a spreadsheet would read as a formula.
put('nd-1', { artist: 'Zebra', album: 'Night', title: 'Bright', filePath: 'Zebra/Night/01 - Bright.mp3', fileSuffix: 'mp3', fileSize: 1000, bitRate: 320, duration: 245 });
put('jf-1', { artist: 'Abba', album: 'Gold', title: 'SOS', filePath: '/media/music/ABBA/Gold/02 SOS.mp3', fileSuffix: 'mp3', fileSize: 2000, bitRate: 192, duration: 200 });
put('px-1', { artist: 'Abba', album: 'Arrival', title: 'Money <b>', filePath: 'D:\\Music\\ABBA\\Arrival\\03 Money.flac', fileSuffix: 'FLAC', fileSize: 3000, duration: 190 });
put('none-1', { artist: 'Abba', album: 'Gold', title: '=HYPERLINK("x")', fileSuffix: 'mp3', fileSize: 4000, duration: 7298 });
put('dash-1', { artist: 'Moby', album: 'Play', title: 'Porcelain', filePath: '-weird/=odd.mp3', fileSuffix: 'mp3', fileSize: 5000, duration: 240 });
put('clean-1', { artist: 'Moby', album: 'Play', title: 'Clean', filePath: 'Moby/Play/clean.mp3', fileSize: 6000 });
const d = db.requireDb();
recordGridDamage(d, 'nd-1', 'tolerated', { kind: 'mid', atMs: 10_423, endMs: 245_000, lostFrames: 3, lostMs: 78, positionsMs: [10_423, 18_286], tolerated: true }, { sha256: SHA, bytes: 1000 });
recordGridDamage(d, 'jf-1', 'tolerated', { kind: 'tail', atMs: 199_950, endMs: 200_000 }, { sha256: SHA, bytes: 2000 });
recordGridDamage(d, 'px-1', 'refused', { kind: 'mid', atMs: 90_000, endMs: 190_000 }, { sha256: SHA, bytes: 3000 });
recordGridDamage(d, 'none-1', 'refused', { kind: 'mid', atMs: 5_169_162, endMs: 7_259_794, lostFrames: 124, lostMs: 3239, positionsMs: [5_169_162], tolerated: false }, { sha256: SHA, bytes: 4000 });
recordGridDamage(d, 'dash-1', 'pending', { kind: 'mid', atMs: 1000, endMs: 240_000 }, null);

test('the music source is named as the Music source tab names it', () => {
  assert.equal(report.musicSourceName({ mode: 'navidrome', sources: [] }), 'Navidrome');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'navidrome', config: {} }] }), 'Navidrome via router');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'jellyfin', config: {} }] }), 'Jellyfin');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'jellyfin', config: {} }, { plugin: 'plex', config: {} }] }), 'Jellyfin + Plex');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'acme-music', config: {} }] }), 'acme-music');
});

test('rows: each recorded file with its source name and the path verbatim', () => {
  const rows = report.damagedFileRows(d, 'Jellyfin');
  assert.deepEqual(rows.map(r => r.trackId), ['px-1', 'none-1', 'jf-1', 'dash-1', 'nd-1'], 'artist, then album, then title');
  assert.ok(rows.every(r => r.sourceName === 'Jellyfin'));
  const by = new Map(rows.map(r => [r.trackId, r]));
  assert.equal(by.get('nd-1')!.path, 'Zebra/Night/01 - Bright.mp3');
  assert.equal(by.get('jf-1')!.path, '/media/music/ABBA/Gold/02 SOS.mp3');
  assert.equal(by.get('px-1')!.path, 'D:\\Music\\ABBA\\Arrival\\03 Money.flac');
  assert.equal(by.get('none-1')!.path, '', 'blank when the source gave none');
  assert.partialDeepStrictEqual(by.get('nd-1'), {
    verdict: 'tolerated', kind: 'mid', lostFrames: 3, lostMs: 78, positionsMs: [10_423, 18_286],
    format: 'mp3', bitRate: 320, durationSec: 245, album: 'Night', artist: 'Zebra',
  });
  assert.equal(by.get('px-1')!.format, 'flac');
  assert.equal(by.has('clean-1'), false, 'a file with no record is not listed');
  assert.deepEqual(report.summarise(rows), { total: 5, tolerated: 2, refused: 2, pending: 1 });
});

test('the damage in words', () => {
  const rows = new Map(report.damagedFileRows(d, 'Navidrome').map(r => [r.trackId, r]));
  assert.equal(report.damageText(rows.get('nd-1')!), '3 frames (78 ms) filled with silence at 0:10, 0:18');
  assert.equal(report.damageText(rows.get('jf-1')!), 'last frame, at 3:20');
  assert.equal(report.damageText(rows.get('px-1')!), 'decoding stops at 1:30 of 3:10');
  assert.equal(report.damageText(rows.get('none-1')!), '124 frames (3239 ms) lost, at 1:26:09');
});

test('CSV: BOM, every field quoted, CRLF, formulas defused, the path untouched', () => {
  const csv = report.damagedFilesCsv(report.damagedFileRows(d, 'Plex'));
  assert.ok(csv.startsWith('\uFEFF"status","error_kind","damage",'));
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines.length, 7, 'header, five rows, the final CRLF');
  assert.equal(lines[6], '');
  const header: string[] = lines[0].split(',').map(c => c.replace(/"/g, ''));
  assert.deepEqual(header, [...report.CSV_COLUMNS] as string[]);
  const cells = (line: string) => line.slice(1, -1).split('","');
  const row = (id: string) => cells(lines.find(l => l.includes(`"${id}"`))!);
  const col = (r: string[], name: string) => r[header.indexOf(name)];
  assert.equal(col(row('none-1'), 'title'), `'=HYPERLINK(""x"")`, 'a formula title is shown as typed');
  assert.equal(col(row('none-1'), 'path'), '');
  assert.equal(col(row('dash-1'), 'path'), '-weird/=odd.mp3', 'the path is verbatim, never prefixed');
  assert.equal(col(row('px-1'), 'path'), 'D:\\Music\\ABBA\\Arrival\\03 Money.flac');
  assert.equal(col(row('nd-1'), 'status'), 'Tolerated (grid kept)');
  assert.equal(col(row('px-1'), 'status'), 'Too damaged');
  assert.equal(col(row('dash-1'), 'status'), 'Not judged yet');
  assert.equal(col(row('nd-1'), 'positions_s'), '10.4;18.3');
  assert.equal(col(row('nd-1'), 'source'), 'Plex');
  assert.ok(lines.slice(1, 6).every(l => l.startsWith('"') && l.endsWith('"')));
});

test('HTML: counts first, grouped by artist then album, escaped, the CSV inside', () => {
  const rows = report.damagedFileRows(d, 'Navidrome');
  const html = report.damagedFilesHtml(rows, { generatedAt: new Date('2026-12-19T10:00:00Z'), csvName: 'damaged-files-x.csv', stationName: 'Test FM' });
  assert.match(html, /<div class="count tolerated"><b>2<\/b>tolerated/);
  assert.match(html, /<div class="count refused"><b>2<\/b>too damaged/);
  assert.match(html, /<div class="count pending"><b>1<\/b>not judged yet/);
  const order = [...html.matchAll(/<h([23])>([^<]*)/g)].map(m => `${m[1]}:${m[2].trim()}`);
  assert.deepEqual(order, ['2:Abba', '3:Arrival', '3:Gold', '2:Moby', '3:Play', '2:Zebra', '3:Night']);
  assert.ok(html.includes('Money &lt;b&gt;') && !html.includes('Money <b>'), 'titles are escaped');
  assert.ok(html.includes('/media/music/ABBA/Gold/02 SOS.mp3'));
  assert.ok(html.includes('not reported by the source'), 'a blank path says so');
  const href = html.match(/download="damaged-files-x.csv" href="data:text\/csv;charset=utf-8;base64,([^"]+)"/);
  assert.ok(href, 'the CSV link');
  assert.equal(Buffer.from(href![1], 'base64').toString('utf8'), report.damagedFilesCsv(rows));
  assert.ok(!/<script/i.test(html), 'no script in the page');
  const empty = report.damagedFilesHtml([], { generatedAt: new Date(), csvName: 'x.csv' });
  assert.match(empty, /No damaged file recorded/);
});

test('the report names are dated and matched by an anchored pattern only', () => {
  const at = new Date('2026-12-19T09:05:07Z');
  assert.equal(report.damagedFilesReportName(at, 'csv'), 'damaged-files-2026-12-19-090507.csv');
  assert.equal(report.damagedFilesReportName(at, 'html'), 'damaged-files-2026-12-19-090507.html');
  for (const ok of ['damaged-files-2026-12-19-090507.csv', 'damaged-files-2026-12-19-090507.html']) {
    assert.match(ok, report.DAMAGED_FILES_REPORT_RE);
  }
  for (const no of ['damaged-files-2026-12-19-090507.csv.bak', 'old-damaged-files-2026-12-19-090507.csv',
    'damaged-files-2026-12-19.csv', 'damaged-files-2026-12-19-090507.txt', 'library.db', 'damaged-files-2026-12-19-0905077.csv']) {
    assert.doesNotMatch(no, report.DAMAGED_FILES_REPORT_RE, no);
  }
});

test('--seed-events records what earlier runs logged, once, never over a record', () => {
  put('ev-tail', { title: 'Tail', fileSize: 700 });
  put('ev-mid', { title: 'Mid', fileSize: 800 });
  put('ev-clean', { title: 'Clean', fileSize: 900 });
  const logs = join(state, 'logs');
  mkdirSync(logs, { recursive: true });
  const line = (o: object) => JSON.stringify(o);
  writeFileSync(join(logs, 'events-2026-12-17.jsonl'), [
    line({ type: 'beatGrid.backfillTrack', trackId: 'ev-mid', outcome: 'measured', decodeError: null }),
    line({ type: 'beatGrid.backfillTrack', trackId: 'ev-clean', outcome: 'failed', decodeError: { kind: 'mid', atMs: 1, endMs: 2 } }),
  ].join('\n') + '\n');
  writeFileSync(join(logs, 'events-2026-12-18.jsonl'), [
    line({ type: 'beatGrid.backfillTrack', trackId: 'ev-tail', outcome: 'measured', decodeError: { kind: 'tail', atMs: 99_000, endMs: 99_500 } }),
    line({ type: 'beatGrid.backfillTrack', trackId: 'ev-mid', outcome: 'failed', decodeError: { kind: 'mid', atMs: 4000, endMs: 99_000 } }),
    line({ type: 'beatGrid.backfillTrack', trackId: 'ev-clean', outcome: 'measured', decodeError: null }),
    line({ type: 'beatGrid.backfillTrack', trackId: 'gone', outcome: 'failed', decodeError: { kind: 'mid', atMs: 1, endMs: 2 } }),
    line({ type: 'beatGrid.backfillTrack', trackId: 'nd-1', outcome: 'failed', decodeError: { kind: 'mid', atMs: 1, endMs: 2 } }),
    '{"type":"beatGrid.backfillTrack","trackId":"cut',
  ].join('\n') + '\n');
  assert.equal(seedFromEvents(d, logs), 2);
  const rows = new Map(report.damagedFileRows(d, 'Navidrome').map(r => [r.trackId, r]));
  assert.equal(rows.get('ev-tail')?.verdict, 'tolerated');
  assert.equal(rows.get('ev-mid')?.verdict, 'pending', 'a refusal from before the tolerant decode is judged by the next scan');
  assert.equal(rows.has('ev-clean'), false, 'its latest event was clean');
  assert.equal(rows.get('nd-1')?.verdict, 'tolerated', 'an existing record is never overwritten');
  assert.equal(seedFromEvents(d, logs), 0, 'idempotent');
});

test('npm run damaged-files writes both files into the state dir and prints their paths', () => {
  const controller = join(dirname(fileURLToPath(import.meta.url)), '..');
  const run = spawnSync(process.execPath, ['--import', 'tsx', join(controller, 'src/music/damaged-files-cli.ts')], {
    cwd: controller, env: { ...process.env, STATE_DIR: state }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stderr);
  const out = run.stdout.trim().split('\n');
  assert.match(out.at(-3)!, /^7 damaged files: 3 tolerated, 2 too damaged, 2 not judged yet$/);
  const [html, csv] = out.slice(-2);
  for (const p of [html, csv]) {
    assert.equal(dirname(p), state);
    assert.match(p.split('/').at(-1)!, report.DAMAGED_FILES_REPORT_RE);
    assert.ok(existsSync(p));
  }
  assert.ok(html.endsWith('.html') && csv.endsWith('.csv'));
  assert.ok(readFileSync(csv, 'utf8').includes('"/media/music/ABBA/Gold/02 SOS.mp3"'));
  assert.ok(readFileSync(html, 'utf8').startsWith('<!doctype html>'));
});
