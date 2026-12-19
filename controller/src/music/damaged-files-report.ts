// Fork (B46a): the Damaged files report, built from library.db alone — the
// whole-track grid's damage record (beat-grid-damage.ts) joined with the
// library rows. Source-agnostic: every field comes from what the music source
// itself reported through the Subsonic dialect (Navidrome direct, or whichever
// source the router serves), and the path is the song's `path` exactly as that
// source reports it (Navidrome: relative to its library unless it reports real
// paths; Jellyfin: the item's Path; Plex: the part's file, absolute as THAT
// server sees them), never resolved, rewritten or prefixed, blank when the
// source gave none. Nothing here calls the music server.
//
// Two outputs with the same rows: an HTML page grouped by artist then album
// with the counts at the top (the operator's readable copy, with the CSV
// embedded as a download link), and a CSV (UTF-8 with BOM, every field
// quoted, CRLF). `npm run damaged-files` writes both into the station's state
// dir under an anchored, dated name (DAMAGED_FILES_REPORT_RE); the Library
// page's button downloads the HTML (GET /library/damaged-files.html).
import type Database from 'better-sqlite3';
import type { MusicSelection } from '../schemas/music-source.js';
import { hasGridDamageTable, parsePositions } from './beat-grid-damage.js';
import { GRID_DAMAGE_REASONS, isGridDamageReason, type GridDamageReason, type GridDamageVerdict } from './beat-grid-damage-policy.js';

export interface DamagedFileRow {
  trackId: string;
  sourceName: string;
  artist: string;
  albumArtist: string;
  album: string;
  title: string;
  durationSec: number | null;
  format: string;
  bitRate: number | null;
  kind: 'tail' | 'mid';
  verdict: GridDamageVerdict;
  atMs: number | null;
  endMs: number | null;
  lostFrames: number | null;
  lostMs: number | null;
  positionsMs: number[];
  // Why a refused file was refused (analyzer WHOLE_GRID_REFUSAL_REASONS);
  // null for a kept one, or a refusal recorded before reasons existed.
  reason: GridDamageReason | null;
  path: string;
  recordedAt: string;
}

// The music source's name as the Music source tab names it
// (web sourceDraft.ts selectionLabel): direct Navidrome, routed Navidrome,
// else the router's sources by plugin. Pure.
const PLUGIN_NAMES: Record<string, string> = { jellyfin: 'Jellyfin', plex: 'Plex', mock: 'Demo library', navidrome: 'Navidrome' };
export function musicSourceName(sel: Pick<MusicSelection, 'mode' | 'sources'>): string {
  if (sel.mode !== 'router') return 'Navidrome';
  if (sel.sources.length === 1 && sel.sources[0]!.plugin === 'navidrome') return 'Navidrome via router';
  return sel.sources.map((s) => PLUGIN_NAMES[s.plugin] ?? s.plugin).join(' + ') || 'Music router';
}

const text = (v: unknown): string => (v == null ? '' : String(v));
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Every recorded file, sorted the way the report groups them.
export function damagedFileRows(db: Database.Database, sourceName: string): DamagedFileRow[] {
  if (!hasGridDamageTable(db)) return [];
  const rows = db.prepare(`SELECT d.track_id AS trackId, d.verdict, d.kind, d.at_ms AS atMs, d.end_ms AS endMs,
      d.lost_frames AS lostFrames, d.lost_ms AS lostMs, d.positions_json AS positions, d.recorded_at AS recordedAt,
      d.reason AS reason,
      t.artist, t.album_artist AS albumArtist, t.album, t.title, t.duration_sec AS durationSec,
      t.file_suffix AS format, t.bit_rate AS bitRate, t.file_path AS path
    FROM whole_track_grid_damage d JOIN tracks t ON t.id = d.track_id`).all() as Array<Record<string, unknown>>;
  return sortRows(rows.map((r) => ({
    trackId: text(r.trackId),
    sourceName,
    artist: text(r.artist),
    albumArtist: text(r.albumArtist),
    album: text(r.album),
    title: text(r.title),
    durationSec: num(r.durationSec),
    format: text(r.format).toLowerCase(),
    bitRate: num(r.bitRate),
    kind: r.kind === 'tail' ? 'tail' : 'mid',
    verdict: r.verdict === 'tolerated' || r.verdict === 'pending' ? r.verdict : 'refused',
    atMs: num(r.atMs),
    endMs: num(r.endMs),
    lostFrames: num(r.lostFrames),
    lostMs: num(r.lostMs),
    positionsMs: parsePositions(typeof r.positions === 'string' ? r.positions : null),
    reason: isGridDamageReason(r.reason) ? r.reason : null,
    // Verbatim: whatever the source reported, untouched; blank for none.
    path: typeof r.path === 'string' ? r.path : '',
    recordedAt: text(r.recordedAt),
  })));
}

const groupArtist = (r: DamagedFileRow) => r.albumArtist || r.artist || 'Unknown artist';
const fold = (s: string) => s.toLocaleLowerCase('en');

export function sortRows(rows: DamagedFileRow[]): DamagedFileRow[] {
  return [...rows].sort((a, b) => fold(groupArtist(a)).localeCompare(fold(groupArtist(b)))
    || fold(a.album).localeCompare(fold(b.album)) || fold(a.title).localeCompare(fold(b.title))
    || a.trackId.localeCompare(b.trackId));
}

export const VERDICT_LABEL: Record<GridDamageVerdict, string> = {
  tolerated: 'Tolerated (grid kept)',
  refused: 'Too damaged',
  pending: 'Not judged yet',
};

export function clock(ms: number | null): string {
  if (ms == null) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// The damage in words, for the readable copy and the CSV's `damage` column.
export function damageText(r: DamagedFileRow): string {
  if (r.reason === 'truncated') {
    const gone = r.lostMs != null ? `${(r.lostMs / 1000).toFixed(1)} s` : 'the rest';
    const frames = r.lostFrames != null ? ` (${r.lostFrames} frame${r.lostFrames === 1 ? '' : 's'})` : '';
    return `audio ends at ${clock(r.atMs)}${r.endMs != null ? ` of ${clock(r.endMs)}` : ''}: ${gone}${frames} missing at the end`;
  }
  if (r.kind === 'tail') return `last frame, at ${clock(r.atMs)}`;
  const where = r.positionsMs.length ? r.positionsMs.map(clock).join(', ') : clock(r.atMs);
  if (r.lostFrames != null) {
    const frames = `${r.lostFrames} frame${r.lostFrames === 1 ? '' : 's'}${r.lostMs != null ? ` (${r.lostMs} ms)` : ''}`;
    return r.verdict === 'tolerated' ? `${frames} filled with silence at ${where}` : `${frames} lost, at ${where}`;
  }
  return `decoding stops at ${clock(r.atMs)}${r.endMs != null ? ` of ${clock(r.endMs)}` : ''}`;
}

export function summarise(rows: readonly DamagedFileRow[]) {
  const count = (v: GridDamageVerdict) => rows.filter((r) => r.verdict === v).length;
  return { total: rows.length, tolerated: count('tolerated'), refused: count('refused'), pending: count('pending') };
}

// The refusal's reason in words (blank for a kept file, or a refusal
// recorded before reasons were).
export const reasonText = (r: DamagedFileRow): string => (r.reason ? GRID_DAMAGE_REASONS[r.reason] : '');

// `reason` came last (B47 follow-up), so every earlier column keeps its place.
export const CSV_COLUMNS = [
  'status', 'error_kind', 'damage', 'first_error_s', 'positions_s', 'lost_frames', 'lost_ms',
  'artist', 'album_artist', 'album', 'title', 'duration_s', 'format', 'bitrate_kbps',
  'source', 'path', 'track_id', 'recorded_at', 'reason',
] as const;

// A spreadsheet runs a cell that opens with = + - @ as a formula: text is
// prefixed with ' (as era-review.ts csvField does). The path is the one field
// left exactly as the source reported it.
function cell(v: unknown, verbatim = false): string {
  let s = v == null ? '' : String(v);
  if (!verbatim && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const seconds = (ms: number | null) => (ms == null ? '' : (ms / 1000).toFixed(1));

export function damagedFilesCsv(rows: readonly DamagedFileRow[]): string {
  const lines = [CSV_COLUMNS.map((c) => cell(c)).join(',')];
  for (const r of rows) {
    lines.push([
      cell(VERDICT_LABEL[r.verdict]), cell(r.kind), cell(damageText(r)), cell(seconds(r.atMs)),
      cell(r.positionsMs.map((p) => seconds(p)).join(';')), cell(r.lostFrames ?? ''), cell(r.lostMs ?? ''),
      cell(r.artist), cell(r.albumArtist), cell(r.album), cell(r.title), cell(r.durationSec ?? ''),
      cell(r.format), cell(r.bitRate ?? ''), cell(r.sourceName), cell(r.path, true), cell(r.trackId), cell(r.recordedAt),
      cell(reasonText(r)),
    ].join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The readable copy: a standalone page grouped by artist then album, counts
// first, the CSV embedded as a download link. Every group's table has the
// same columns at the same widths (one <colgroup>, table-layout: fixed), the
// status first, so the statuses line up from group to group. The counts are
// toggle filters (B47 follow-up): each hides or shows its status's files,
// a heading goes when all its files are hidden, and a line says how many
// show. Inline style and script only, so it works opened from disk; without
// the script every file shows. Each artist section lays out only on screen
// (content-visibility: auto): a station's report runs to thousands of
// tables, and showing a hidden status again re-laid out every one (1.7 s
// for 4,921 files, 30 ms this way). Find in page still searches them.
export const HTML_COLUMNS = ['Status', 'Title', 'Damage', 'Length', 'Format', 'Path'] as const;
const COLGROUP = '<colgroup><col class="c-status"><col class="c-title"><col class="c-damage">'
  + '<col class="c-length"><col class="c-format"><col class="c-path"></colgroup>';

const FILTER_SCRIPT = `(function(){
var shown={tolerated:true,refused:true,pending:true};
var rows=[].slice.call(document.querySelectorAll('tr[data-verdict]'));
var boxes=[].slice.call(document.querySelectorAll('button[data-filter]'));
function apply(){
var n=0;
rows.forEach(function(r){var on=shown[r.getAttribute('data-verdict')]!==false;r.hidden=!on;if(on)n++;});
[].slice.call(document.querySelectorAll('[data-group]')).forEach(function(g){g.hidden=!g.querySelector('tr[data-verdict]:not([hidden])');});
boxes.forEach(function(b){b.setAttribute('aria-pressed',String(shown[b.getAttribute('data-filter')]!==false));});
var c=document.getElementById('shown-count');if(c)c.textContent=n+' of '+rows.length+' file'+(rows.length===1?'':'s')+' shown';
var all=document.getElementById('show-all');if(all)all.hidden=n===rows.length;
}
boxes.forEach(function(b){b.addEventListener('click',function(){var k=b.getAttribute('data-filter');shown[k]=shown[k]===false;apply();});});
var all=document.getElementById('show-all');
if(all)all.addEventListener('click',function(){Object.keys(shown).forEach(function(k){shown[k]=true;});apply();});
apply();
})();`;

export function damagedFilesHtml(rows: readonly DamagedFileRow[], opts: { generatedAt: Date; csvName: string; stationName?: string }): string {
  const s = summarise(rows);
  const csvHref = `data:text/csv;charset=utf-8;base64,${Buffer.from(damagedFilesCsv(rows), 'utf8').toString('base64')}`;
  const byArtist = new Map<string, Map<string, DamagedFileRow[]>>();
  for (const r of sortRows([...rows])) {
    const a = groupArtist(r);
    const albums = byArtist.get(a) ?? new Map<string, DamagedFileRow[]>();
    const album = r.album || 'Unknown album';
    albums.set(album, [...(albums.get(album) ?? []), r]);
    byArtist.set(a, albums);
  }
  const head = `<thead><tr>${HTML_COLUMNS.map((c) => `<th scope="col">${c}</th>`).join('')}</tr></thead>`;
  const body: string[] = [];
  for (const [artist, albums] of byArtist) {
    body.push(`<section class="artist" data-group="artist"><h2>${esc(artist)}</h2>`);
    for (const [album, list] of albums) {
      body.push(`<section class="album" data-group="album"><h3>${esc(album)} <span class="n">${list.length} file${list.length === 1 ? '' : 's'}</span></h3>`);
      body.push(`<table>${COLGROUP}${head}<tbody>`);
      for (const r of list) {
        const format = [r.format, r.bitRate ? `${r.bitRate} kbps` : ''].filter(Boolean).join(' ');
        const why = reasonText(r);
        body.push(`<tr class="${r.verdict}" data-verdict="${r.verdict}">`
          + `<td class="status"><span class="pill ${r.verdict}">${esc(VERDICT_LABEL[r.verdict])}</span></td>`
          + `<td>${esc(r.title || r.trackId)}${r.artist && r.artist !== artist ? `<div class="sub">${esc(r.artist)}</div>` : ''}</td>`
          + `<td>${esc(damageText(r))}${why ? `<div class="sub">${esc(why)}</div>` : ''}</td>`
          + `<td>${esc(clock(r.durationSec == null ? null : r.durationSec * 1000))}</td><td>${esc(format)}</td>`
          + `<td class="path">${r.path ? esc(r.path) : '<span class="sub">not reported by the source</span>'}<div class="sub">${esc(r.sourceName)} · ${esc(r.trackId)}</div></td></tr>`);
      }
      body.push('</tbody></table></section>');
    }
    body.push('</section>');
  }
  const box = (v: GridDamageVerdict, n: number, words: string) =>
    `<button type="button" class="count ${v}" data-filter="${v}" aria-pressed="true" title="Show or hide these files"><b>${n}</b>${words}</button>`;
  const when = opts.generatedAt.toISOString().replace('T', ' ').slice(0, 16);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Damaged files${opts.stationName ? ` · ${esc(opts.stationName)}` : ''}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{--fg:#1d1d1f;--muted:#6b6b70;--line:#dedee3;--ok:#2f7d4f;--bad:#b3261e;--wait:#8a6d1a}
@media (prefers-color-scheme:dark){:root{--fg:#ececf0;--muted:#a0a0a8;--line:#3a3a40;--ok:#6fcf97;--bad:#ff8a80;--wait:#e2c46b}body{background:#151518}}
body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);margin:2rem auto;max-width:1200px;padding:0 1rem}
h1{font-size:1.5rem;margin:0 0 .25rem}h2{font-size:1.15rem;margin:2rem 0 .25rem;border-bottom:1px solid var(--line);padding-bottom:.25rem}
h3{font-size:1rem;margin:1rem 0 .4rem}.n,.sub,.meta{color:var(--muted);font-weight:normal;font-size:.85em}
.counts{display:flex;gap:1rem;flex-wrap:wrap;margin:1rem 0 .5rem}
.count{font:inherit;color:inherit;text-align:left;background:transparent;cursor:pointer;border:2px solid var(--line);border-radius:8px;padding:.6rem 1rem;min-width:9rem;max-width:22rem}
.count b{display:block;font-size:1.6rem}
.count[aria-pressed="true"].tolerated{border-color:var(--ok)}.count[aria-pressed="true"].refused{border-color:var(--bad)}.count[aria-pressed="true"].pending{border-color:var(--wait)}
.count[aria-pressed="false"]{opacity:.5;border-style:dashed}.count[aria-pressed="false"] b{text-decoration:line-through}
.count:focus-visible,.reset:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
.filterline{display:flex;gap:1rem;align-items:baseline;color:var(--muted);font-size:.9em;margin-bottom:.5rem}
.reset{font:inherit;font-size:.9em;background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:.1rem .6rem;cursor:pointer}
[hidden]{display:none!important}
table{border-collapse:collapse;width:100%;margin-bottom:.5rem;table-layout:fixed}
col.c-status{width:10rem}col.c-title{width:22%}col.c-damage{width:28%}col.c-length{width:4.5rem}col.c-format{width:7.5rem}
th,td{text-align:left;vertical-align:top;padding:.35rem .5rem;border-bottom:1px solid var(--line);overflow-wrap:anywhere}th{font-size:.8em;color:var(--muted);font-weight:600}
td.path{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.8em;word-break:break-all}
.pill{white-space:nowrap;border-radius:999px;padding:.05rem .5rem;font-size:.8em;border:1px solid currentColor}
.pill.tolerated,.count.tolerated b{color:var(--ok)}.pill.refused,.count.refused b{color:var(--bad)}.pill.pending,.count.pending b{color:var(--wait)}
a.csv{display:inline-block;margin-top:.25rem}
section.artist{content-visibility:auto;contain-intrinsic-size:auto 12rem}
</style></head><body>
<h1>Damaged files${opts.stationName ? ` · ${esc(opts.stationName)}` : ''}</h1>
<div class="meta">${esc(when)} UTC · ${s.total} file${s.total === 1 ? '' : 's'} where the whole-track beat grid met a decode error · paths as the music source reports them</div>
<div class="counts" role="group" aria-label="Show or hide files by status">
${box('tolerated', s.tolerated, 'tolerated: grid kept (last frame, or a few frames filled with silence in place)')}
${box('refused', s.refused, 'too damaged: no grid until the file changes')}
${s.pending ? box('pending', s.pending, 'not judged yet: the next beat grid scan decides') : ''}
</div>
<div class="filterline"><span id="shown-count" aria-live="polite">${s.total} of ${s.total} file${s.total === 1 ? '' : 's'} shown</span>
<button type="button" class="reset" id="show-all" hidden>Show all</button><span>Click a count to hide or show its files.</span></div>
<a class="csv" download="${esc(opts.csvName)}" href="${csvHref}">Download the same list as CSV</a>
${s.total ? body.join('\n') : '<p>No damaged file recorded. A beat grid scan records every file whose decode meets an error.</p>'}
<script>${FILTER_SCRIPT}</script>
</body></html>
`;
}

// The report's file names in the state dir: dated, and matched by an anchored
// pattern so a later cleanup can only ever take files this command wrote.
export const DAMAGED_FILES_REPORT_RE = /^damaged-files-\d{4}-\d{2}-\d{2}-\d{6}\.(?:csv|html)$/;

export function damagedFilesReportName(at: Date, ext: 'csv' | 'html'): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `damaged-files-${at.getUTCFullYear()}-${p(at.getUTCMonth() + 1)}-${p(at.getUTCDate())}-`
    + `${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}.${ext}`;
}
