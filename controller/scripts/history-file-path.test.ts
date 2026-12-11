// Library → History shows each track's file path (operator, 11 Dec): the
// listing joins the library's file_path for the track of each play.
//
// Pinned here:
//   - a play of a track the library holds lists that track's path, as it is
//     NOW (a later walk that moved the file is what the row shows);
//   - a play with no track id, or of a track gone from the library, lists null;
//   - the join changes neither the page (limit/offset) nor the order, newest first.
// Run: npm test -- history-file-path

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const dir = createTempDir(join(tmpdir(), 'subwave-history-path-'));
process.env.STATE_DIR = dir;
const db = await import('../src/music/library-db.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });
after(async () => {
  db.close();
  await removeTempDir(dir);
});

const d = db.getDb()!;
const addTrack = (id: string, path: string | null) =>
  d.prepare('INSERT INTO tracks (id, title, artist, file_path) VALUES (?, ?, ?, ?)').run(id, `Song ${id}`, 'Artist', path);
const at = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString();
const play = (trackId: string | null, minsAgo: number) => db.recordPlay({
  trackId, title: trackId ? `Song ${trackId}` : 'Stream', artist: 'Artist', album: null,
  playedAt: at(minsAgo), source: 'ai', requestedBy: null, showId: null, showName: null,
});

test('each History row carries its track\'s file path, read when listed', () => {
  addTrack('a', '/music/DISCOTHEQUE/Artist/Album (2024)/01 - Song a.flac');
  addTrack('b', '/music/DISCOTHEQUE/Artist/Album (2024)/02 - Song b.flac');
  play('a', 30);
  play('b', 20);
  play(null, 10);            // no track id: a stream or a legacy row
  play('gone', 5);           // a track no longer in the library

  const { total, rows } = db.listPlays({ limit: 50 });
  assert.equal(total, 4);
  assert.deepEqual(rows.map(r => r.trackId), ['gone', null, 'b', 'a'], 'newest first, as before');
  assert.deepEqual(rows.map(r => r.filePath), [
    null, null,
    '/music/DISCOTHEQUE/Artist/Album (2024)/02 - Song b.flac',
    '/music/DISCOTHEQUE/Artist/Album (2024)/01 - Song a.flac',
  ]);

  // A walk that moved the file: the row shows where it is now.
  d.prepare('UPDATE tracks SET file_path = ? WHERE id = ?').run('/music/NEW/Song a.flac', 'a');
  assert.equal(db.listPlays({ limit: 50 }).rows.find(r => r.trackId === 'a')?.filePath, '/music/NEW/Song a.flac');
});

test('the join keeps the page: limit and offset still count plays, not tracks', () => {
  const page = db.listPlays({ limit: 2, offset: 1 });
  assert.equal(page.total, 4);
  assert.deepEqual(page.rows.map(r => r.trackId), [null, 'b']);
  assert.equal(page.rows[1]?.filePath, '/music/DISCOTHEQUE/Artist/Album (2024)/02 - Song b.flac');
});
