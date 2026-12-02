// The read-only Discogs dry run (scripts/discogs-tags-dryrun.mjs): its copy of
// the matcher and the merge agrees with the controller's policy modules, and a
// run against a scripted Discogs and a small library prints the table and the
// totals, never prints the token, and leaves the library file byte-identical.
//
// Run: npm test -- discogs-tags-dryrun

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { removeTempDir } from './test-utils/temp-dir.js';

const stateDir = mkdtempSync(join(tmpdir(), 'subwave-discogs-dryrun-'));
process.env.STATE_DIR = stateDir;

const dry = await import('./discogs-tags-dryrun.mjs');
const policy = await import('../src/music/discogs-tags-policy.js');
const crowd = await import('../src/music/crowd-tags-policy.js');
const { nameKey } = await import('../src/music/recency.js');
const { artistKey } = await import('../src/music/discogs.js');
const db = await import('../src/music/library-db.js');

after(async () => {
  await removeTempDir(stateDir);
});

const titles = [
  'Harmony', 'Harmony (Deluxe Edition)', 'Harmony [2011 Remaster]', 'Harmony - Remastered 2011',
  'Harmony: 40th Anniversary Edition', 'Harmony CD1', 'Café & Bar', '(Untitled)', 'Songs - For Drella',
  'Vol. 2 (Expanded) [Bonus Tracks]', 'Ünïcode Ålbum',
];
const artists = ['The Lanterns', 'Lanterns, The', 'Ana Ray feat. Bo', 'Ana Ray & Bo', 'Act (2)', 'Name*', 'Various Artists', 'Björk'];

test('the dry run matches exactly as the controller does', () => {
  for (const t of titles) {
    assert.equal(dry.cleanAlbumTitle(t), policy.cleanAlbumTitle(t), t);
    assert.equal(dry.albumTitleKey(t), policy.albumTitleKey(t), t);
  }
  for (const a of artists) {
    assert.equal(dry.artistKey(a), artistKey(a), a);
    for (const t of titles) {
      for (const albumArtist of [null, '', a]) {
        const row = { artist: a, albumArtist, album: t };
        assert.deepEqual(dry.albumSearchFor(row), policy.albumSearchFor(row), `${a} / ${t}`);
        assert.equal(dry.discogsAlbumKey(row), policy.discogsAlbumKey(row));
      }
    }
  }
  const results = [
    { type: 'release', id: 2, title: 'The Lanterns - Harmony', style: ['Synth-pop'], genre: ['Electronic'] },
    { type: 'master', id: 1, title: 'Lanterns, The - Harmony (Remastered)', style: ['New Wave', 'Post-Punk'], genre: ['Rock'] },
    { type: 'master', id: 3, title: 'Various - Night Moves', style: ['House'], genre: ['Electronic'] },
    { type: 'master', id: 4, title: 'Other - Harmony', style: [], genre: [] },
  ];
  for (const want of [
    { artist: 'The Lanterns', title: 'Harmony', various: false },
    { artist: 'Various', title: 'Night Moves', various: true },
    { artist: 'Other Act', title: 'Harmony', various: false },
  ]) {
    assert.deepEqual(dry.pickAlbumMatch(results, want), policy.pickAlbumMatch(results, want), JSON.stringify(want));
    assert.deepEqual(dry.pickAlbumMatch(results.slice(0, 1), want), policy.pickAlbumMatch(results.slice(0, 1), want));
  }
  for (const r of results) assert.deepEqual(dry.discogsTagList(r), policy.discogsTagList(r));
  for (const s of ['Post Punk', '  Rock\u2019n ROLL ', 'Ünï']) assert.equal(dry.nameKey(s), nameKey(s));
  for (const [dg, lf] of [[['new wave', 'rock'], ['Rock', '80s']], [[], ['Rock', 'rock']], [['house'], []]] as Array<[string[], string[]]>) {
    assert.deepEqual(dry.mergedTags(dg, lf), crowd.crowdTags({ discogsTags: dg, lastfmTags: lf }) ?? []);
  }
});

test('a dry run prints the table and totals, hides the token and writes nothing', async () => {
  await db.open({ embeddingDim: 8, adoptStoredDim: true });
  const seed = (id: string, artist: string, album: string, lastfm: string[] | null) => {
    db.upsertTrackMeta(id, { title: `Song ${id}`, artist, album, year: 1982, genres: [], duration: 200 });
    if (lastfm) db.upsertTrackEnrichment(id, { lastfmTags: lastfm, lyricExcerpt: null });
  };
  seed('a1', 'The Lanterns', 'Harmony (Deluxe Edition)', ['80s', 'Post-Punk']);
  seed('a2', 'The Lanterns', 'Harmony (Deluxe Edition)', ['80s', 'Post-Punk']);
  seed('b1', 'Nobody Known', 'Lost Tapes', null);
  seed('c1', 'Flaky Act', 'Bad Luck', null);
  seed('d1', 'Single Act', 'Small Press EP', null);
  db.close();
  const dbPath = join(stateDir, 'library.db');
  const hash = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
  const before = hash();
  const filesBefore = readdirSync(stateDir).sort();

  const asked: URLSearchParams[] = [];
  const auth: string[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    asked.push(u.searchParams);
    auth.push(String(req.headers.authorization ?? ''));
    const artist = u.searchParams.get('artist');
    const type = u.searchParams.get('type');
    res.setHeader('content-type', 'application/json');
    if (artist === 'Flaky Act') { res.statusCode = 500; return res.end('{}'); }
    const results = artist === 'The Lanterns' && type === 'master'
      ? [{ type: 'master', id: 11, title: 'The Lanterns - Harmony', style: ['New Wave', 'Post-Punk'], genre: ['Electronic', 'Rock'] }]
      : artist === 'Single Act' && type === 'release'
        ? [{ type: 'release', id: 22, title: 'Single Act - Small Press EP', style: ['Synth-pop'], genre: ['Electronic'] }]
        : [];
    res.end(JSON.stringify({ results }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  process.env.DISCOGS_TOKEN = 'secret-tok-777';
  const out: string[] = [];
  try {
    const code = await dry.main(['--n', '10', '--seed', '3', '--db', dbPath, '--gap-ms', '0', '--api', `http://127.0.0.1:${port}`], (s: string) => out.push(s));
    assert.equal(code, 0);
  } finally {
    delete process.env.DISCOGS_TOKEN;
    server.close();
  }
  const text = out.join('\n');
  assert.ok(!text.includes('secret-tok-777'), 'the token is never printed');
  assert.ok(auth.every((a) => a === 'Discogs token=secret-tok-777'), 'sent in the header');
  assert.match(text, /token from environment/);
  assert.match(text, /4 albums picked at random \(seed 3\), out of 4 albums/);
  assert.match(text, /master\/11 The Lanterns - Harmony/);
  assert.match(text, /new wave, post-punk, electronic, rock, 80s/, 'merged: Discogs first, Last.fm after, each once');
  assert.match(text, /release\/22 Single Act - Small Press EP/);
  assert.match(text, /no match/);
  assert.match(text, /error: HTTP 500/);
  assert.match(text, /4 albums asked: 2 matched \(67 % of those answered; 1 on a master, 1 on a release\), 1 no match, 1 error · 6 requests/);
  assert.match(text, /Tracks: 3 of 5 sampled tracks would get Discogs tags/);
  assert.equal(asked.filter((q) => q.get('artist') === 'The Lanterns').length, 1, 'one request for a two-track album');
  assert.equal(hash(), before, 'the library file is unchanged');
  // SQLite's own WAL index files appear beside a WAL database for any reader
  // (the running controller always has them); nothing else may, and the
  // write-ahead log stays empty.
  const created = readdirSync(stateDir).filter((f) => !filesBefore.includes(f));
  assert.deepEqual(created.filter((f) => f !== 'library.db-shm' && f !== 'library.db-wal'), [], 'no file of its own');
  if (existsSync(join(stateDir, 'library.db-wal'))) assert.equal(readFileSync(join(stateDir, 'library.db-wal')).length, 0, 'nothing logged to write');
});

test('without a token the dry run says how to set one, and asks nothing', async () => {
  delete process.env.DISCOGS_TOKEN;
  const out: string[] = [];
  const code = await dry.main(['--db', join(stateDir, 'library.db'), '--secrets', join(stateDir, 'none.env')], (s: string) => out.push(s));
  assert.equal(code, 2);
  assert.match(out.join('\n'), /No Discogs token/);
});
