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
// A cut-off file (B47 follow-up): its end is gone, refused with a reason.
put('tr-1', { artist: 'Moby', album: 'Play', title: 'Natural Blues', filePath: 'Moby/Play/natural.mp3', fileSuffix: 'mp3', fileSize: 7000, bitRate: 320, duration: 321 });
put('clean-1', { artist: 'Moby', album: 'Play', title: 'Clean', filePath: 'Moby/Play/clean.mp3', fileSize: 6000 });
const d = db.requireDb();
recordGridDamage(d, 'nd-1', 'tolerated', { kind: 'mid', atMs: 10_423, endMs: 245_000, lostFrames: 3, lostMs: 78, positionsMs: [10_423, 18_286], tolerated: true }, { sha256: SHA, bytes: 1000 });
recordGridDamage(d, 'jf-1', 'tolerated', { kind: 'tail', atMs: 199_950, endMs: 200_000 }, { sha256: SHA, bytes: 2000 });
recordGridDamage(d, 'px-1', 'refused', { kind: 'mid', atMs: 90_000, endMs: 190_000 }, { sha256: SHA, bytes: 3000 });
recordGridDamage(d, 'none-1', 'refused', { kind: 'mid', atMs: 5_169_162, endMs: 7_259_794, lostFrames: 124, lostMs: 3239, positionsMs: [5_169_162], tolerated: false }, { sha256: SHA, bytes: 4000 });
recordGridDamage(d, 'dash-1', 'pending', { kind: 'mid', atMs: 1000, endMs: 240_000 }, null);
recordGridDamage(d, 'tr-1', 'refused', { kind: 'tail', atMs: 309_551, endMs: 321_466, lostFrames: 457, lostMs: 11_915, positionsMs: [309_551], tolerated: false, reason: 'truncated' }, { sha256: SHA, bytes: 7000 });

test('the music source is named as the Music source tab names it', () => {
  assert.equal(report.musicSourceName({ mode: 'navidrome', sources: [] }), 'Navidrome');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'navidrome', config: {} }] }), 'Navidrome via router');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'jellyfin', config: {} }] }), 'Jellyfin');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'jellyfin', config: {} }, { plugin: 'plex', config: {} }] }), 'Jellyfin + Plex');
  assert.equal(report.musicSourceName({ mode: 'router', sources: [{ plugin: 'acme-music', config: {} }] }), 'acme-music');
});

test('rows: each recorded file with its source name and the path verbatim', () => {
  const rows = report.damagedFileRows(d, 'Jellyfin');
  assert.deepEqual(rows.map(r => r.trackId), ['px-1', 'none-1', 'jf-1', 'tr-1', 'dash-1', 'nd-1'], 'artist, then album, then title');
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
  assert.deepEqual(report.summarise(rows), { total: 6, tolerated: 2, refused: 3, pending: 1 });
  assert.equal(by.get('tr-1')!.reason, 'truncated');
  assert.equal(by.get('px-1')!.reason, null, 'a refusal recorded before reasons has none');
  assert.equal(by.get('nd-1')!.reason, null);
});

test('the damage in words', () => {
  const rows = new Map(report.damagedFileRows(d, 'Navidrome').map(r => [r.trackId, r]));
  assert.equal(report.damageText(rows.get('nd-1')!), '3 frames (78 ms) filled with silence at 0:10, 0:18');
  assert.equal(report.damageText(rows.get('jf-1')!), 'last frame, at 3:20');
  assert.equal(report.damageText(rows.get('px-1')!), 'decoding stops at 1:30 of 3:10');
  assert.equal(report.damageText(rows.get('none-1')!), '124 frames (3239 ms) lost, at 1:26:09');
  assert.equal(report.damageText(rows.get('tr-1')!), 'audio ends at 5:10 of 5:21: 11.9 s (457 frames) missing at the end');
  assert.match(report.reasonText(rows.get('tr-1')!), /end is missing/);
  assert.equal(report.reasonText(rows.get('nd-1')!), '');
});

test('CSV: BOM, every field quoted, CRLF, formulas defused, the path untouched', () => {
  const csv = report.damagedFilesCsv(report.damagedFileRows(d, 'Plex'));
  assert.ok(csv.startsWith('\uFEFF"status","error_kind","damage",'));
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines.length, 8, 'header, six rows, the final CRLF');
  assert.equal(lines[7], '');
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
  assert.ok(lines.slice(1, 7).every(l => l.startsWith('"') && l.endsWith('"')));
  // `reason` was added LAST: every earlier column keeps its place.
  assert.deepEqual([...report.CSV_COLUMNS], [
    'status', 'error_kind', 'damage', 'first_error_s', 'positions_s', 'lost_frames', 'lost_ms',
    'artist', 'album_artist', 'album', 'title', 'duration_s', 'format', 'bitrate_kbps',
    'source', 'path', 'track_id', 'recorded_at', 'reason',
  ]);
  assert.match(col(row('tr-1'), 'reason'), /end is missing/);
  assert.equal(col(row('nd-1'), 'reason'), '');
});

test('HTML: counts first, grouped by artist then album, escaped, the CSV inside', () => {
  const rows = report.damagedFileRows(d, 'Navidrome');
  const html = report.damagedFilesHtml(rows, { generatedAt: new Date('2026-12-19T10:00:00Z'), csvName: 'damaged-files-x.csv', stationName: 'Test FM' });
  assert.match(html, /<button type="button" class="count tolerated" data-filter="tolerated" aria-pressed="true"[^>]*><b>2<\/b>tolerated/);
  assert.match(html, /<button type="button" class="count refused" data-filter="refused" aria-pressed="true"[^>]*><b>3<\/b>too damaged/);
  assert.match(html, /<button type="button" class="count pending" data-filter="pending" aria-pressed="true"[^>]*><b>1<\/b>not judged yet/);
  const order = [...html.matchAll(/<h([23])>([^<]*)/g)].map(m => `${m[1]}:${m[2].trim()}`);
  assert.deepEqual(order, ['2:Abba', '3:Arrival', '3:Gold', '2:Moby', '3:Play', '2:Zebra', '3:Night']);
  assert.ok(html.includes('Money &lt;b&gt;') && !html.includes('Money <b>'), 'titles are escaped');
  assert.ok(html.includes('/media/music/ABBA/Gold/02 SOS.mp3'));
  assert.ok(html.includes('not reported by the source'), 'a blank path says so');
  const href = html.match(/download="damaged-files-x.csv" href="data:text\/csv;charset=utf-8;base64,([^"]+)"/);
  assert.ok(href, 'the CSV link');
  assert.equal(Buffer.from(href![1], 'base64').toString('utf8'), report.damagedFilesCsv(rows));
  assert.ok(html.includes('end is missing'), 'a refusal says why');
  const empty = report.damagedFilesHtml([], { generatedAt: new Date(), csvName: 'x.csv' });
  assert.match(empty, /No damaged file recorded/);
});

test('HTML: the status is the first column of every group, same columns and widths everywhere', () => {
  const rows = report.damagedFileRows(d, 'Navidrome');
  const html = report.damagedFilesHtml(rows, { generatedAt: new Date('2026-12-19T10:00:00Z'), csvName: 'x.csv' });
  const tables = [...html.matchAll(/<table>([\s\S]*?)<\/table>/g)].map(m => m[1]);
  assert.equal(tables.length, 4, 'one table per album');
  const colgroups = new Set(tables.map(t => t.match(/<colgroup>[\s\S]*?<\/colgroup>/)?.[0]));
  assert.equal(colgroups.size, 1, 'the same <colgroup> in every table');
  assert.ok([...colgroups][0]!.startsWith('<colgroup><col class="c-status">'));
  assert.match(html, /table\{[^}]*table-layout:fixed/, 'fixed layout, so the widths hold');
  assert.match(html, /section\.artist\{content-visibility:auto;contain-intrinsic-size:auto [^}]+\}/,
    'each artist section lays out only on screen, so showing a status again is not a whole-report re-layout');
  for (const t of tables) {
    const heads = [...t.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map(m => m[1]);
    assert.deepEqual(heads, [...report.HTML_COLUMNS]);
    assert.equal(heads[0], 'Status');
  }
  const trs = [...html.matchAll(/<tr class="(\w+)" data-verdict="(\w+)">(<td[^>]*>)<span class="pill (\w+)">([^<]*)<\/span>/g)];
  assert.equal(trs.length, rows.length, 'every file row opens with its status cell');
  for (const [, cls, verdict, td, pill, label] of trs) {
    assert.equal(cls, verdict);
    assert.equal(pill, verdict);
    assert.equal(td, '<td class="status">');
    assert.equal(label, report.VERDICT_LABEL[verdict as 'tolerated' | 'refused' | 'pending']);
  }
});

test('HTML: the counts are toggle filters over rows and groups', () => {
  const rows = report.damagedFileRows(d, 'Navidrome');
  const html = report.damagedFilesHtml(rows, { generatedAt: new Date('2026-12-19T10:00:00Z'), csvName: 'x.csv' });
  // One pressed toggle per status present, inside a labelled group.
  assert.match(html, /<div class="counts" role="group" aria-label="[^"]+">/);
  assert.deepEqual([...html.matchAll(/data-filter="(\w+)" aria-pressed="true"/g)].map(m => m[1]), ['tolerated', 'refused', 'pending']);
  // Rows carry their status; each artist and album is a group the script hides.
  assert.equal([...html.matchAll(/<tr [^>]*data-verdict="/g)].length, rows.length);
  assert.equal([...html.matchAll(/<section class="artist" data-group="artist">/g)].length, 3);
  assert.equal([...html.matchAll(/<section class="album" data-group="album">/g)].length, 4);
  // The shown line, the reset, and the inline script (no external asset).
  assert.match(html, /<span id="shown-count" aria-live="polite">6 of 6 files shown<\/span>/);
  assert.match(html, /<button type="button" class="reset" id="show-all" hidden>Show all<\/button>/);
  assert.equal([...html.matchAll(/<script>/g)].length, 1);
  assert.ok(!/<script[^>]*src=|<link[^>]*href=|@import|url\(/i.test(html), 'self-contained');
  assert.match(html, /\[hidden\]\{display:none!important\}/, 'a hidden group never shows through a display rule');
  // No pending file: no pending toggle.
  const kept = report.damagedFilesHtml(rows.filter(r => r.verdict !== 'pending'), { generatedAt: new Date(), csvName: 'x.csv' });
  assert.ok(!kept.includes('data-filter="pending"'));
});

test('HTML: the filter script hides rows, empty groups and counts what shows', async () => {
  // The page's own script, run over a minimal DOM stand-in: refused hidden,
  // then everything hidden, then Show all.
  const rows = report.damagedFileRows(d, 'Navidrome');
  const html = report.damagedFilesHtml(rows, { generatedAt: new Date(), csvName: 'x.csv' });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  type El = { attrs: Record<string, string>; hidden: boolean; textContent: string; kids: El[]; on: Record<string, () => void>;
    getAttribute(n: string): string | null; setAttribute(n: string, v: string): void;
    addEventListener(e: string, f: () => void): void; querySelector(sel: string): El | null };
  const el = (attrs: Record<string, string>, kids: El[] = []): El => ({
    attrs, hidden: false, textContent: '', kids, on: {},
    getAttribute(n) { return this.attrs[n] ?? null; },
    setAttribute(n, v) { this.attrs[n] = v; },
    addEventListener(e, f) { this.on[e] = f; },
    querySelector() { return this.kids.find(k => !k.hidden) ?? null; },
  });
  const trs = rows.map(r => el({ 'data-verdict': r.verdict }));
  const albums = new Map<string, El[]>();
  rows.forEach((r, i) => albums.set(`${r.albumArtist || r.artist}|${r.album}`, [...(albums.get(`${r.albumArtist || r.artist}|${r.album}`) ?? []), trs[i]!]));
  const albumEls = [...albums.values()].map(k => el({ 'data-group': 'album' }, k));
  const boxes = ['tolerated', 'refused', 'pending'].map(v => el({ 'data-filter': v, 'aria-pressed': 'true' }));
  const shownCount = el({}); const showAll = el({});
  const doc = {
    querySelectorAll(sel: string) {
      if (sel === 'tr[data-verdict]') return trs;
      if (sel === 'button[data-filter]') return boxes;
      if (sel === '[data-group]') return albumEls;
      throw new Error(sel);
    },
    getElementById(id: string) { return id === 'shown-count' ? shownCount : id === 'show-all' ? showAll : null; },
  };
  new Function('document', script)(doc);
  assert.equal(shownCount.textContent, '6 of 6 files shown');
  assert.equal(showAll.hidden, true, 'nothing to reset');
  boxes[1]!.on.click!();
  assert.equal(boxes[1]!.attrs['aria-pressed'], 'false');
  assert.deepEqual(trs.map(t => t.hidden), rows.map(r => r.verdict === 'refused'));
  assert.equal(shownCount.textContent, '3 of 6 files shown');
  assert.equal(showAll.hidden, false);
  // Abba / Arrival holds only a refused file: its group goes.
  assert.equal(albumEls[0]!.hidden, true);
  boxes[0]!.on.click!(); boxes[2]!.on.click!();
  assert.ok(trs.every(t => t.hidden) && albumEls.every(a => a.hidden), 'every group can be hidden');
  assert.equal(shownCount.textContent, '0 of 6 files shown');
  boxes[1]!.on.click!();
  assert.equal(boxes[1]!.attrs['aria-pressed'], 'true', 'a second click shows it again');
  showAll.on.click!();
  assert.ok(trs.every(t => !t.hidden) && albumEls.every(a => !a.hidden) && boxes.every(b => b.attrs['aria-pressed'] === 'true'));
  assert.equal(shownCount.textContent, '6 of 6 files shown');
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
  assert.match(out.at(-3)!, /^8 damaged files: 3 tolerated, 3 too damaged, 2 not judged yet$/);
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
