#!/usr/bin/env node
// Discogs genres and styles, dry run: what turning on
// `embedding.enrichment.discogsTags` would give a sample of this library's
// albums, read-only, before any library-wide pass.
//
// Takes N albums at random (seeded, so a re-run asks the same ones), asks
// Discogs about each the way the controller's album pass does (masters first,
// then releases, artist + album title checked on the answer), and prints one
// row per album: the Last.fm tags the tracks carry today, the record Discogs
// matched, its styles and genres, and the merged list every reader would see
// (Discogs first, then the Last.fm tags it did not already say). Then totals:
// matched %, via master / release, no match, errors, requests, time.
//
// It writes NOTHING: the library is opened read-only (SQLite's own -wal/-shm
// index files, which the running controller already holds, are the only files
// a reader touches), no file of its own is created, and the token is never
// printed (only where it came from).
//
// Self-contained on purpose: plain `node`, no tsx, no build, so it runs inside
// the production controller image before the feature is deployed. Its matcher
// mirrors src/music/discogs-tags-policy.ts (album search, edition noise,
// master-then-release pick, tag list) and src/music/crowd-tags-policy.ts (the
// merge); scripts/discogs-tags-dryrun.test.ts checks the two agree.
//
// Usage (inside the controller container):
//   node discogs-tags-dryrun.mjs [--n 30] [--seed 1] [--db /var/sub-wave/library.db]
//        [--secrets /var/sub-wave/secrets.env] [--format md|tsv]
// Token: DISCOGS_TOKEN from the environment, else from the secrets file.
// Pace: one request every 1.1 s (Discogs allows 60 a minute per token, shared
// with the controller's own Discogs lookups); 30 albums take about 1-2 minutes.

import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USER_AGENT = 'subwave/1.0 +https://github.com/perminder-klair/subwave';

// ── matching (mirrors discogs-tags-policy.ts) ───────────────────────────────

const VARIOUS = /^(various(\s+artists?)?|va|v\/a|v\.\s*a\.?)$/i;
const PLACEHOLDER_ALBUM = /^(unknown( album)?|\[?non[- ]album( tracks?)?\]?|singles?|\[?unknown\]?)$/i;
const EDITION = /\b(remaster(ed)?|deluxe|edition|expanded|anniversary|bonus|reissue|re-issue|version|mono|stereo|special|collector'?s|legacy|definitive|super|disc|cd|lp|vinyl|digital)\b/i;

export function stripTitleNoise(title) {
  let t = (title ?? '').trim();
  for (;;) {
    const next = t.replace(/\s*[([][^()[\]]*[)\]]$/, '').trim();
    if (next === t || !next) break;
    t = next;
  }
  return t;
}

export function primaryArtist(artist) {
  const cut = (artist ?? '').split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+|\s*[,&]\s*|\s+x\s+/i)[0];
  return (cut || artist || '').trim();
}

export function artistKey(s) {
  return s
    .replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\*+$/, '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

export function cleanAlbumTitle(album) {
  let t = (album ?? '').trim();
  for (;;) {
    let next = stripTitleNoise(t);
    const dash = next.match(/^(.*\S)(?:\s+[-–—]|\s*:)\s+([^-–—:]+)$/);
    if (dash && EDITION.test(dash[2])) next = dash[1].trim();
    next = next.replace(/\s+(cd|disc|disk)\s*\d+$/i, '').trim();
    if (!next || next === t) break;
    t = next;
  }
  return t;
}

export function albumTitleKey(title) {
  return cleanAlbumTitle(title)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export function albumSearchFor(row) {
  const album = (row.album ?? '').trim();
  const credited = ((row.albumArtist ?? '').trim() || (row.artist ?? '').trim());
  if (!album || !credited || PLACEHOLDER_ALBUM.test(album)) return null;
  const various = VARIOUS.test(credited);
  const title = cleanAlbumTitle(album);
  if (!title) return null;
  return { artist: various ? 'Various' : primaryArtist(credited), title, various };
}

const sqliteFold = (s) => (s ?? '').replace(/^ +| +$/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
export function discogsAlbumKey(row) {
  return `${sqliteFold((row.albumArtist ?? '').trim() || row.artist)}\u0000${sqliteFold(row.album)}`;
}

function artistKeys(artist) {
  return new Set([artistKey(artist), artistKey(primaryArtist(artist))].filter(Boolean));
}

export function pickAlbumMatch(results, want) {
  const wantArtists = want.various ? new Set(['various']) : artistKeys(want.artist);
  const wantTitle = albumTitleKey(want.title);
  if (!wantTitle || wantArtists.size === 0) return null;
  const qualifies = (r) => {
    const full = typeof r.title === 'string' ? r.title : '';
    const cut = full.indexOf(' - ');
    if (cut <= 0) return false;
    const theirs = artistKeys(full.slice(0, cut));
    if (![...theirs].some((k) => wantArtists.has(k))) return false;
    return albumTitleKey(full.slice(cut + 3)) === wantTitle;
  };
  for (const type of ['master', 'release']) {
    const hit = results.find((r) => r?.type === type && r.id != null && qualifies(r));
    if (hit) return hit;
  }
  return null;
}

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
function tagList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of strings(list)) {
    const tag = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    if (tag && !seen.has(tag)) { seen.add(tag); out.push(tag); }
  }
  return out;
}
export function discogsTagList(result) {
  return tagList([...strings(result.style), ...strings(result.genre)]);
}

// ── the merge (mirrors crowd-tags-policy.ts, folding like recency.nameKey) ──

export const nameKey = (s) => String(s ?? '').normalize('NFC').toLowerCase().replace(/[‘’ʼ´`]/g, "'")
  .replace(/\s+/g, ' ').trim();
export function mergedTags(discogs, lastfm) {
  if (!discogs.length) return [...lastfm];
  const seen = new Set();
  return [...discogs, ...lastfm].filter((t) => {
    const k = nameKey(t);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── asking ─────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { n: 30, seed: 1, db: '/var/sub-wave/library.db', secrets: '/var/sub-wave/secrets.env', format: 'md', gapMs: 1100, api: 'https://api.discogs.com' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === '--n') out.n = Math.max(1, parseInt(v(), 10) || 30);
    else if (a === '--seed') out.seed = parseInt(v(), 10) || 1;
    else if (a === '--db') out.db = v();
    else if (a === '--secrets') out.secrets = v();
    else if (a === '--format') out.format = v() === 'tsv' ? 'tsv' : 'md';
    else if (a === '--gap-ms') out.gapMs = Math.max(0, parseInt(v(), 10) || 0);
    else if (a === '--api') out.api = v().replace(/\/+$/, '');
    else if (a === '-h' || a === '--help') out.help = true;
  }
  return out;
}

// DISCOGS_TOKEN from the environment, else from the secrets file (KEY=value,
// optionally quoted). Returns the source only for printing.
function readToken(secretsPath) {
  const env = (process.env.DISCOGS_TOKEN ?? '').trim();
  if (env) return { token: env, source: 'environment' };
  if (secretsPath && existsSync(secretsPath)) {
    for (const line of readFileSync(secretsPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?DISCOGS_TOKEN\s*=\s*(.*)$/);
      if (!m) continue;
      let v = m[1].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (v) return { token: v, source: secretsPath };
    }
  }
  return { token: '', source: null };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function openDb(path) {
  const require = createRequire(existsSync('/app/package.json') ? '/app/package.json' : import.meta.url);
  const Database = require(process.env.BETTER_SQLITE3_PATH || 'better-sqlite3');
  return new Database(path, { readonly: true, fileMustExist: true });
}

function readAlbums(dbPath) {
  const d = openDb(dbPath);
  try {
    const cols = new Set(d.prepare('PRAGMA table_info(tracks)').all().map((c) => c.name));
    const sel = ['id', 'artist', 'album', 'lastfm_tags',
      cols.has('album_artist') ? 'album_artist' : 'NULL AS album_artist',
      cols.has('discogs_tags') ? 'discogs_tags' : 'NULL AS discogs_tags'];
    const albums = new Map();
    let tracks = 0;
    for (const r of d.prepare(`SELECT ${sel.join(', ')} FROM tracks WHERE TRIM(COALESCE(album, '')) <> ''`).iterate()) {
      tracks += 1;
      const row = { id: r.id, artist: r.artist, albumArtist: r.album_artist, album: r.album };
      const search = albumSearchFor(row);
      if (!search) continue;
      const key = discogsAlbumKey(row);
      let g = albums.get(key);
      if (!g) albums.set(key, (g = { key, search, album: r.album, artist: (r.album_artist || r.artist), ids: [], lastfm: [], storedDiscogs: null }));
      g.ids.push(r.id);
      let lf = [];
      try { lf = strings(JSON.parse(r.lastfm_tags ?? '[]')); } catch { lf = []; }
      for (const t of lf) if (!g.lastfm.includes(t)) g.lastfm.push(t);
      if (r.discogs_tags && !g.storedDiscogs) {
        try { g.storedDiscogs = strings(JSON.parse(r.discogs_tags)); } catch { /* ignore */ }
      }
    }
    return { albums: [...albums.values()], tracks };
  } finally {
    d.close();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient({ api, token, gapMs }) {
  let last = 0;
  let hold = 0;
  let requests = 0;
  async function get(params) {
    const url = new URL(`${api}/database/search`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = Math.max(last + gapMs, hold) - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      requests += 1;
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Authorization: `Discogs token=${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      const left = res.headers.get('x-discogs-ratelimit-remaining');
      if (left != null && /^\s*\d+\s*$/.test(left) && Number(left) <= 0) hold = Date.now() + 60_000;
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        const ra = res.headers.get('retry-after');
        await sleep(Math.min(60_000, ra && /^\d+$/.test(ra.trim()) ? Number(ra) * 1000 : 5_000));
        continue;
      }
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      return { status: res.status, body };
    }
    return { status: 429, body: null };
  }
  async function album(want) {
    for (const type of ['master', 'release']) {
      const { status, body } = await get({ type, artist: want.artist, release_title: want.title, per_page: '50' });
      if (status === 401 || status === 403) return { kind: 'refused', status };
      if (status !== 200 || !Array.isArray(body?.results)) return { kind: 'error', reason: `HTTP ${status}${status === 200 ? ' (unreadable reply)' : ''}` };
      const hit = pickAlbumMatch(body.results, want);
      if (hit && hit.type === type) {
        return { kind: 'found', ref: `${hit.type}/${hit.id}`, title: String(hit.title ?? ''), styles: tagList(hit.style), genres: tagList(hit.genre) };
      }
    }
    return { kind: 'not-found' };
  }
  return { album, get requests() { return requests; } };
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const cell = (s) => String(s ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ');

export async function main(argv = process.argv.slice(2), out = (s) => console.log(s)) {
  const o = parseArgs(argv);
  if (o.help) {
    out('node discogs-tags-dryrun.mjs [--n 30] [--seed 1] [--db PATH] [--secrets PATH] [--format md|tsv]');
    return 0;
  }
  const { token, source } = readToken(o.secrets);
  if (!token) {
    out(`✖ No Discogs token: set DISCOGS_TOKEN, or save it under Settings → Library → Enrichment (it lands in ${o.secrets}).`);
    return 2;
  }
  let lib;
  try {
    lib = readAlbums(o.db);
  } catch (err) {
    out(`✖ Cannot read the library at ${o.db} (${err.message}). Pass --db with the path of library.db.`);
    return 2;
  }
  const rand = mulberry32(o.seed);
  const pool = [...lib.albums].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const sample = pool.slice(0, o.n);
  out(`▶ Discogs genres and styles, dry run (nothing is written)`);
  out(`  Runs on : Discogs API at ${new URL(o.api).host}, one request every ${(o.gapMs / 1000).toFixed(1)} s · token from ${source}`);
  out(`  Scope   : ${sample.length} albums picked at random (seed ${o.seed}), out of ${lib.albums.length} albums (${lib.tracks} tracks with an album) in the library`);
  out('');

  const client = makeClient({ api: o.api, token, gapMs: o.gapMs });
  const rows = [];
  const started = Date.now();
  let streak = 0;
  let stopped = null;
  for (const g of sample) {
    let r;
    try {
      r = await client.album(g.search);
    } catch (err) {
      r = { kind: 'error', reason: err?.name === 'TimeoutError' ? 'timeout' : String(err?.message ?? err) };
    }
    if (r.kind === 'refused') { stopped = `Discogs refused the token (HTTP ${r.status}): check it with Test token under Settings → Library → Enrichment.`; break; }
    rows.push({ g, r });
    streak = r.kind === 'error' ? streak + 1 : 0;
    if (streak >= 5) { stopped = `Discogs failed 5 times in a row (last: ${r.reason}); stopped early. Try again later.`; break; }
  }
  const secs = Math.round((Date.now() - started) / 1000);

  const head = ['#', 'album', 'artist', 'tracks', 'Last.fm now (first 6)', 'Discogs match', 'styles', 'genres', 'after (merged, first 8)'];
  const lines = rows.map(({ g, r }, i) => {
    const lf = g.lastfm.slice(0, 6).join(', ') || '—';
    if (r.kind !== 'found') {
      return [i + 1, g.album, g.artist, g.ids.length, lf, r.kind === 'not-found' ? 'no match' : `error: ${r.reason}`, '', '', lf === '—' ? '—' : lf];
    }
    const merged = mergedTags([...r.styles, ...r.genres], g.lastfm).slice(0, 8).join(', ');
    return [i + 1, g.album, g.artist, g.ids.length, lf, `${r.ref} ${r.title}`, r.styles.join(', ') || '—', r.genres.join(', ') || '—', merged];
  });
  if (o.format === 'tsv') {
    out(head.join('\t'));
    for (const l of lines) out(l.map(cell).join('\t'));
  } else {
    const widths = [3, 28, 20, 6, 34, 40, 30, 20, 50];
    const fmt = (l) => `| ${l.map((c, i) => cut(cell(c), widths[i])).join(' | ')} |`;
    out(fmt(head));
    out(`|${head.map(() => '---').join('|')}|`);
    for (const l of lines) out(fmt(l));
  }

  const asked = rows.length;
  const found = rows.filter((x) => x.r.kind === 'found');
  const viaMaster = found.filter((x) => x.r.ref.startsWith('master/')).length;
  const misses = rows.filter((x) => x.r.kind === 'not-found').length;
  const errors = rows.filter((x) => x.r.kind === 'error').length;
  const answered = asked - errors;
  const pct = (n, d) => (d ? `${Math.round((100 * n) / d)} %` : '—');
  const tracksAsked = rows.reduce((n, x) => n + x.g.ids.length, 0);
  const tracksMatched = found.reduce((n, x) => n + x.g.ids.length, 0);
  const noLastfm = rows.filter((x) => x.g.lastfm.length === 0);
  const noLastfmMatched = noLastfm.filter((x) => x.r.kind === 'found' && (x.r.styles.length + x.r.genres.length) > 0).length;
  out('');
  out(`${errors || stopped ? '⚠' : '✔'} ${asked} albums asked: ${found.length} matched (${pct(found.length, answered)} of those answered; ${viaMaster} on a master, ${found.length - viaMaster} on a release), ${misses} no match, ${errors} error${errors === 1 ? '' : 's'} · ${client.requests} requests · ${secs} s`);
  out(`  Tracks: ${tracksMatched} of ${tracksAsked} sampled tracks would get Discogs tags`);
  out(`  Albums with no Last.fm tags today: ${noLastfm.length}, of which ${noLastfmMatched} would get Discogs tags`);
  const perAlbum = asked ? client.requests / asked : 0;
  if (asked && answered) {
    const albumsLeft = lib.albums.length;
    // At Discogs' 60 a minute (the controller's pass spaces requests 1.1 s).
    const minutes = Math.ceil((albumsLeft * perAlbum * 1.1) / 60);
    const span = minutes < 90 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
    out(`  Whole library at this rate: about ${albumsLeft} albums × ${perAlbum.toFixed(2)} requests ≈ ${span} (one request every 1.1 s)`);
  }
  if (stopped) out(`⚠ ${stopped}`);
  return stopped ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(`✖ ${err?.stack ?? err}`); process.exitCode = 1; });
}
