// Discogs genres and styles as a crowd tag source: what a reply means, which
// result is the album (masters before releases, edition noise, "Various",
// featured artists), the merge every reader sees (Discogs first, Last.fm kept,
// additive), the client against a scripted Discogs (no stamp on a failure or a
// refused token), the album pass (one request per album, siblings copied, the
// pacer giving up), the opt-in setting through a cold load, and that with the
// setting off a run asks Discogs nothing.
//
// Run: npm test -- discogs-tags

import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockRule } from '../src/music/blocklist-rules.js';
import { coldLoadSettings } from './test-utils/settings.js';
import { removeTempDir } from './test-utils/temp-dir.js';

const stateDir = mkdtempSync(join(tmpdir(), 'subwave-discogs-tags-'));
process.env.STATE_DIR = stateDir;
delete process.env.DISCOGS_TOKEN;
delete process.env.LASTFM_API_KEY;
delete process.env.ADMIN_USER;
delete process.env.ADMIN_PASS;

const db = await import('../src/music/library-db.js');
const settings = await import('../src/settings.js');
const policy = await import('../src/music/discogs-tags-policy.js');
const crowd = await import('../src/music/crowd-tags-policy.js');
const { lookupDiscogsAlbumTags, discogsTagsEnabled } = await import('../src/music/discogs-tags.js');
const { forgetDiscogsRefusal, setDiscogsMinGapForTests } = await import('../src/music/discogs.js');
const { discogsTagScope, backfillDiscogsTags } = await import('../src/music/tag-library/discogs-tags-pass.js');
const { phaseEnrich } = await import('../src/music/tag-library/enrich.js');
const { createLastfmPacer } = await import('../src/music/lastfm-pacer.js');
const { formatEvidence } = await import('../src/music/tagger-evidence.js');
const { formatTrackText } = await import('../src/music/embeddings.js');
const { tagInputFor, untaggableKey } = await import('../src/music/tag-library/tag-input.js');
const { trackAllTags } = await import('../src/music/show-filter.js');
const { compileRules, ruleMatches } = await import('../src/music/blocklist-rules.js');
const F = await import('../src/music/run-log-format.js');
await settings.load();
await db.open({ embeddingDim: 8, adoptStoredDim: true });
setDiscogsMinGapForTests(0);

const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  db.close?.();
  await removeTempDir(stateDir);
});

// A scripted Discogs: replies in order, every request recorded.
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;
const replies: Reply[] = [];
const seen: Array<{ url: URL; headers: Headers }> = [];
const reply = (...r: Reply[]) => { replies.push(...r); };
beforeEach(() => {
  replies.length = 0;
  seen.length = 0;
  process.env.DISCOGS_TOKEN = 'tok-xyz';
  forgetDiscogsRefusal();
  db.requireDb().exec('DELETE FROM tracks;');
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    seen.push({ url, headers: new Headers(init?.headers) });
    if (url.hostname !== 'api.discogs.com') throw new Error(`unexpected request to ${url.hostname}`);
    const r = replies.shift();
    if (!r) throw new Error('no scripted reply left');
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status,
      headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
});

type Hit = { type: string; id: number; title: string; year?: string; genre?: string[]; style?: string[] };
const results = (...r: Hit[]) => ({ status: 200, body: { pagination: { items: r.length }, results: r } });
const none = results();
const master = (id: number, title: string, style: string[], genre: string[]): Hit => ({ type: 'master', id, title, style, genre, year: '1982' });
const release = (id: number, title: string, style: string[], genre: string[]): Hit => ({ type: 'release', id, title, style, genre, year: '1982' });

// ── what a reply is worth ───────────────────────────────────────────────────

test('only a readable 200 is an answer; refusals, rate limits and odd shapes are not', () => {
  assert.equal(policy.classifyDiscogsSearch(200, { results: [] }), 'answer', 'no results is still an answer');
  assert.equal(policy.classifyDiscogsSearch(200, { results: [{}] }), 'answer');
  assert.equal(policy.classifyDiscogsSearch(200, {}), 'transient', 'a 200 without results is not understood');
  assert.equal(policy.classifyDiscogsSearch(200, null), 'transient');
  assert.equal(policy.classifyDiscogsSearch(401, {}), 'refused');
  assert.equal(policy.classifyDiscogsSearch(403, {}), 'refused');
  assert.equal(policy.classifyDiscogsSearch(429, {}), 'rate-limited');
  for (const s of [404, 500, 502, 503]) assert.equal(policy.classifyDiscogsSearch(s, { results: [] }), 'transient', String(s));
});

// ── which result is the album ───────────────────────────────────────────────

test('the album search: album artist first, Various for a compilation, featured acts dropped, placeholders never asked', () => {
  assert.deepEqual(policy.albumSearchFor({ artist: 'Ana Ray feat. Bo', albumArtist: '', album: 'Glass' }),
    { artist: 'Ana Ray', title: 'Glass', various: false });
  assert.deepEqual(policy.albumSearchFor({ artist: 'Ana Ray', albumArtist: 'Various Artists', album: 'Night Moves Vol. 2' }),
    { artist: 'Various', title: 'Night Moves Vol. 2', various: true });
  assert.equal(policy.albumSearchFor({ artist: 'Ana Ray', album: '' }), null);
  assert.equal(policy.albumSearchFor({ artist: '', albumArtist: '', album: 'Glass' }), null);
  assert.equal(policy.albumSearchFor({ artist: 'Ana Ray', album: '[non-album tracks]' }), null);
  assert.equal(policy.albumSearchFor({ artist: 'Ana Ray', album: 'Unknown Album' }), null);
});

test('edition noise is dropped from album titles', () => {
  const cases: Array<[string, string]> = [
    ['Harmony (Deluxe Edition)', 'Harmony'],
    ['Harmony [2011 Remaster]', 'Harmony'],
    ['Harmony - Remastered 2011', 'Harmony'],
    ['Harmony (Expanded) [Bonus Tracks]', 'Harmony'],
    ['Harmony CD1', 'Harmony'],
    ['Harmony (Disc 2)', 'Harmony'],
    ['Harmony: 40th Anniversary Edition', 'Harmony'],
    ['Songs - For Drella', 'Songs - For Drella'],
    ['(Untitled)', '(Untitled)'],
  ];
  for (const [raw, want] of cases) assert.equal(policy.cleanAlbumTitle(raw), want, raw);
  assert.equal(policy.albumTitleKey('Café & Bar'), policy.albumTitleKey('cafe and bar'));
});

test('a master is preferred to a release, each only when artist AND title match', () => {
  const want = { artist: 'The Lanterns', title: 'Harmony', various: false };
  const m = master(11, 'Lanterns, The - Harmony', ['New Wave'], ['Rock']);
  const r = release(22, 'The Lanterns - Harmony', ['Synth-pop'], ['Electronic']);
  assert.equal(policy.pickAlbumMatch([r, m], want), m, 'master wins even when listed second');
  assert.equal(policy.pickAlbumMatch([r], want), r, 'no master: the release');
  assert.equal(policy.pickAlbumMatch([master(1, 'Other Band - Harmony', [], [])], want), null, 'another act never answers');
  assert.equal(policy.pickAlbumMatch([master(1, 'The Lanterns - Harmony Live', [], [])], want), null, 'another record never answers');
  assert.equal(policy.pickAlbumMatch([{ type: 'artist', id: 5, title: 'The Lanterns' }], want), null, 'artist results carry no " - "');
  // Discogs disambiguates names ("(2)") and marks name variations ("*").
  assert.ok(policy.pickAlbumMatch([master(3, 'The Lanterns (2) - Harmony', [], [])], want));
  assert.ok(policy.pickAlbumMatch([master(4, 'Lanterns* - Harmony (Remastered)', [], [])], want), 'edition noise on their side too');
  // A deluxe edition in the library matches the plain master.
  assert.ok(policy.pickAlbumMatch([m], { ...want, title: policy.cleanAlbumTitle('Harmony (Deluxe Edition)') }));
  // A joint credit matches on its first act.
  assert.ok(policy.pickAlbumMatch([master(6, 'The Lanterns & Bo - Harmony', [], [])], want));
});

test('a compilation matches only Discogs\' "Various"', () => {
  const want = { artist: 'Various', title: 'Night Moves Vol. 2', various: true };
  assert.ok(policy.pickAlbumMatch([master(7, 'Various - Night Moves Vol. 2', ['House'], ['Electronic'])], want));
  assert.equal(policy.pickAlbumMatch([master(8, 'Some DJ - Night Moves Vol. 2', [], [])], want), null);
});

test('the stored list: styles first, then genres, lower-cased, each once', () => {
  assert.deepEqual(
    policy.discogsTagList({ style: ['New Wave', 'Post-Punk', ' Synth-pop '], genre: ['Electronic', 'Rock', 'new wave'] }),
    ['new wave', 'post-punk', 'synth-pop', 'electronic', 'rock'],
  );
  assert.deepEqual(policy.discogsTagList({}), []);
  assert.deepEqual(policy.discogsTagList({ style: 'x', genre: [3, null, 'Jazz'] }), ['jazz']);
});

test('an album key keeps two acts\' same-named albums apart, and uses the track artist without an album artist', () => {
  const a = policy.discogsAlbumKey({ artist: 'A', albumArtist: null, album: 'Greatest Hits' });
  const b = policy.discogsAlbumKey({ artist: 'B', albumArtist: null, album: 'Greatest Hits' });
  assert.notEqual(a, b);
  assert.equal(
    policy.discogsAlbumKey({ artist: 'Guest', albumArtist: 'Various Artists', album: 'Mix' }),
    policy.discogsAlbumKey({ artist: 'Other', albumArtist: 'various artists ', album: 'Mix' }),
  );
});

// ── the merge every reader sees ─────────────────────────────────────────────

test('crowd tags: Discogs first, Last.fm kept, each tag once by the blocklist fold', () => {
  const t = { discogsTags: ['new wave', 'post-punk', 'rock'], lastfmTags: ['Post-Punk', '80s', 'Rock', 'british'] };
  assert.deepEqual(crowd.crowdTags(t), ['new wave', 'post-punk', 'rock', '80s', 'british']);
  assert.deepEqual(crowd.crowdTagGroups(t), [
    { label: 'Discogs', tags: ['new wave', 'post-punk', 'rock'] },
    { label: 'Last.fm', tags: ['80s', 'british'] },
  ]);
});

test('crowd tags are additive: every Last.fm tag still matches, by the same fold', () => {
  const lastfm = ['Post-Punk', '80s', 'Rock'];
  const merged = crowd.crowdTags({ discogsTags: ['post-punk', 'rock'], lastfmTags: lastfm })!;
  const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const tag of lastfm) assert.ok(merged.some(m => fold(m) === fold(tag)), tag);
});

test('without Discogs tags the list is the stored Last.fm list, untouched', () => {
  const lastfm = ['Rock', 'rock', 'Indie'];
  assert.deepEqual(crowd.crowdTags({ lastfmTags: lastfm }), lastfm, 'not even deduped');
  assert.deepEqual(crowd.crowdTags({ lastfmTags: lastfm, discogsTags: [] }), lastfm);
  assert.equal(crowd.crowdTags({ lastfmTags: null }), null);
  assert.equal(crowd.crowdTags({ lastfmTags: [] }), null);
  assert.equal(crowd.crowdTags({}), null);
  assert.deepEqual(crowd.crowdTags({ discogsTags: ['house'], lastfmTags: null }), ['house']);
});

// ── text surfaces: off is byte-identical ────────────────────────────────────

test('the evidence line and the embed text: no change without Discogs, a labelled line with it', () => {
  const lastfmOnly = { lastfmTags: ['shoegaze', 'dream pop'] };
  assert.deepEqual(formatEvidence(lastfmOnly), { sound: null, discogs: null, lastfm: 'Last.fm: shoegaze, dream pop' });
  const both = { lastfmTags: ['shoegaze', 'Dream Pop', '90s'], discogsTags: ['dream pop', 'rock'] };
  assert.deepEqual(formatEvidence(both), { sound: null, discogs: 'Discogs: dream pop, rock', lastfm: 'Last.fm: shoegaze, 90s' });

  const song = { title: 'T', artist: 'A', album: 'L', year: 1991, genres: ['Rock'] };
  assert.equal(formatTrackText(song, lastfmOnly), 'A — T · L (1991) [Rock]\nLast.fm: shoegaze, dream pop');
  assert.equal(formatTrackText(song, both), 'A — T · L (1991) [Rock]\nDiscogs: dream pop, rock\nLast.fm: shoegaze, 90s');
});

test('Discogs tags reach the tagger input and its untaggable key', () => {
  db.upsertTrackMeta('k1', { title: 'T', artist: 'A', album: 'L', year: 1991, genres: ['Rock'], duration: 200 });
  const before = untaggableKey(tagInputFor(db.getTrack('k1')!), 'p', 'm');
  db.recordDiscogsTags(['k1'], { tags: ['post-punk'], ref: 'master/1' });
  const input = tagInputFor(db.getTrack('k1')!);
  assert.deepEqual(input.discogsTags, ['post-punk']);
  assert.notEqual(untaggableKey(input, 'p', 'm'), before, 'new evidence is a new question');
});

// ── a never-play `tag` rule ─────────────────────────────────────────────────

test('a `tag` rule matches a Discogs style, and still matches its Last.fm tag', () => {
  db.upsertTrackMeta('r1', { title: 'T', artist: 'A', album: 'L', year: 1991, genres: ['Rock'], duration: 200 });
  db.upsertTrackEnrichment('r1', { lastfmTags: ['80s'], lyricExcerpt: null });
  const blocks = (value: string) => ruleMatches(
    compileRules([{ id: 'r', field: 'tag', values: [value], showIds: [], addedAt: '2026-01-01' } as unknown as BlockRule])[0],
    db.getTrack('r1')!,
    null,
  );
  assert.equal(blocks('post-punk'), false, 'red before: no Discogs tags yet');
  assert.equal(blocks('80s'), true);
  db.recordDiscogsTags(['r1'], { tags: ['post-punk', 'rock'], ref: 'master/9' });
  assert.equal(blocks('Post-Punk'), true);
  assert.equal(blocks('80s'), true, 'additive');
  assert.ok(trackAllTags(db.getTrack('r1')).includes('post-punk'));
  const rows = db.ruleMatchRows().find(r => r.id === 'r1')!;
  assert.deepEqual(rows.discogsTags, ['post-punk', 'rock'], 'the blocklist listing reads them too');
});

// ── the client ──────────────────────────────────────────────────────────────

const want = { artist: 'The Lanterns', title: 'Harmony', various: false };

test('client: a master answers in one request, token in the header and never the URL', async () => {
  reply(results(master(11, 'The Lanterns - Harmony', ['New Wave', 'Post-Punk'], ['Electronic', 'Rock'])));
  assert.deepEqual(await lookupDiscogsAlbumTags(want), {
    kind: 'found', ref: 'master/11', title: 'The Lanterns - Harmony',
    tags: ['new wave', 'post-punk', 'electronic', 'rock'], requests: 1,
  });
  assert.equal(seen.length, 1);
  const q = Object.fromEntries(seen[0].url.searchParams);
  assert.deepEqual(q, { type: 'master', artist: 'The Lanterns', release_title: 'Harmony', per_page: '50' });
  assert.equal(seen[0].headers.get('authorization'), 'Discogs token=tok-xyz');
  assert.ok(!seen[0].url.href.includes('tok-xyz'));
});

test('client: no master, then a release; nothing at all is a settled miss', async () => {
  reply(none, results(release(22, 'The Lanterns - Harmony', ['Synth-pop'], ['Electronic'])));
  const got = await lookupDiscogsAlbumTags(want);
  assert.equal(got.kind, 'found');
  assert.equal((got as { ref: string }).ref, 'release/22');
  assert.equal(seen[1].url.searchParams.get('type'), 'release');
  reply(none, none);
  assert.deepEqual(await lookupDiscogsAlbumTags(want), { kind: 'not-found', requests: 2 });
});

test('client: a 5xx, a timeout or a 429 after its retry are errors, never a miss', async () => {
  reply({ status: 500 });
  assert.equal((await lookupDiscogsAlbumTags(want)).kind, 'error');
  reply(new TypeError('fetch failed'));
  assert.equal((await lookupDiscogsAlbumTags(want)).kind, 'error');
  reply({ status: 429, headers: { 'Retry-After': '0' } }, { status: 429, headers: { 'Retry-After': '0' } });
  const rl = await lookupDiscogsAlbumTags(want);
  assert.equal(rl.kind, 'error');
  assert.equal((rl as { rateLimited: boolean }).rateLimited, true);
  reply({ status: 200, body: { message: 'odd' } });
  assert.equal((await lookupDiscogsAlbumTags(want)).kind, 'error', 'an unreadable 200');
  // A 429 whose retry answers is an answer.
  reply({ status: 429, headers: { 'Retry-After': '0' } }, results(master(11, 'The Lanterns - Harmony', [], ['Rock'])));
  assert.equal((await lookupDiscogsAlbumTags(want)).kind, 'found');
});

test('client: a refused token takes no part, and is not asked again', async () => {
  reply({ status: 401 });
  assert.equal((await lookupDiscogsAlbumTags(want)).kind, 'skipped');
  assert.equal(discogsTagsEnabled({ discogsTags: true }), false, 'the gate closes on a refused token');
  assert.equal((await lookupDiscogsAlbumTags(want)).kind, 'skipped');
  assert.equal(seen.length, 1, 'no second request');
  delete process.env.DISCOGS_TOKEN;
  assert.deepEqual(await lookupDiscogsAlbumTags(want), { kind: 'skipped', requests: 0 });
});

test('client: a spent minute budget holds the next request for the window', async () => {
  setDiscogsMinGapForTests(0, 300);
  try {
    reply({ status: 200, body: { results: [] }, headers: { 'X-Discogs-Ratelimit-Remaining': '0' } }, none);
    reply(results(master(11, 'The Lanterns - Harmony', [], ['Rock'])));
    const t0 = Date.now();
    await lookupDiscogsAlbumTags(want);
    const second = Date.now() - t0;
    assert.ok(second >= 280, `the release search waited out the window (${second} ms)`);
    await lookupDiscogsAlbumTags(want);
    assert.ok(Date.now() - t0 - second < 250, 'a budget left (no header) adds no wait');
  } finally {
    setDiscogsMinGapForTests(0);
  }
});

// ── the album pass ──────────────────────────────────────────────────────────

function seedAlbum(prefix: string, n: number, artist: string, album: string, albumArtist: string | null = null) {
  for (let i = 0; i < n; i++) {
    db.upsertTrackMeta(`${prefix}${i}`, {
      title: `Song ${i}`, artist, album, year: 1982, genres: ['Rock'], duration: 200,
      ...(albumArtist ? { albumArtist } : {}),
    });
  }
}
const inOrder = <T,>(xs: T[]) => xs;
const fastPacer = () => createLastfmPacer({ minGapMs: 0, failureBackoffMs: 1, rateLimitBackoffMs: 1, maxConsecutiveFailures: 3 });

test('pass: twelve tracks of one album cost one request, and a new track later costs none', async () => {
  seedAlbum('a', 12, 'The Lanterns', 'Harmony (Deluxe Edition)');
  const scope = discogsTagScope(db.discogsAlbumRows(), { reEnrich: false, ids: [], limit: Infinity, order: inOrder });
  assert.equal(scope.albums.length, 1);
  assert.equal(scope.albums[0].ids.length, 12);
  assert.equal(scope.albums[0].search.title, 'Harmony');
  reply(results(master(11, 'The Lanterns - Harmony', ['New Wave'], ['Rock'])));
  const stats = await backfillDiscogsTags(scope, fastPacer());
  assert.equal(seen.length, 1);
  assert.deepEqual({ albums: stats.albums, matched: stats.matched, tracks: stats.tracks }, { albums: 1, matched: 1, tracks: 12 });
  for (let i = 0; i < 12; i++) {
    const t = db.getTrack(`a${i}`)!;
    assert.deepEqual(t.discogsTags, ['new wave', 'rock']);
    assert.equal(t.discogsRef, 'master/11');
    assert.ok(t.discogsTagsAt);
  }
  // A track added to the answered album takes the answer without a request.
  db.upsertTrackMeta('a99', { title: 'Bonus', artist: 'The Lanterns', album: 'Harmony (Deluxe Edition)', year: 1982, genres: [], duration: 200 });
  const next = discogsTagScope(db.discogsAlbumRows(), { reEnrich: false, ids: [], limit: Infinity, order: inOrder });
  assert.equal(next.albums.length, 0);
  assert.deepEqual(next.copies, [{ ids: ['a99'], tags: ['new wave', 'rock'], ref: 'master/11' }]);
  await backfillDiscogsTags(next, fastPacer());
  assert.equal(seen.length, 1, 'no request for the copy');
  assert.deepEqual(db.getTrack('a99')!.discogsTags, ['new wave', 'rock']);
});

test('pass: a miss is stamped as answered-empty; a failure stamps nothing', async () => {
  seedAlbum('m', 2, 'Nobody Known', 'Lost Tapes');
  seedAlbum('f', 2, 'Flaky Act', 'Bad Luck');
  const scope = discogsTagScope(db.discogsAlbumRows(), { reEnrich: false, ids: [], limit: Infinity, order: inOrder });
  const order = scope.albums.map(a => a.search.artist);
  // Lost Tapes: master none, release none = miss. Bad Luck: 503 twice = error.
  for (const artist of order) {
    if (artist === 'Nobody Known') reply(none, none);
    else reply({ status: 503, headers: { 'Retry-After': '0' } }, { status: 503, headers: { 'Retry-After': '0' } });
  }
  const stats = await backfillDiscogsTags(scope, fastPacer());
  assert.deepEqual({ matched: stats.matched, missed: stats.missed, errors: stats.errors }, { matched: 0, missed: 1, errors: 1 });
  assert.equal(db.getTrack('m0')!.discogsTags, null);
  assert.ok(db.getTrack('m0')!.discogsTagsAt, 'a miss is an answer');
  assert.equal(db.getTrack('f0')!.discogsTagsAt, null, 'a failure leaves the album owed');
  const again = discogsTagScope(db.discogsAlbumRows(), { reEnrich: false, ids: [], limit: Infinity, order: inOrder });
  assert.deepEqual(again.albums.map(a => a.search.artist), ['Flaky Act']);
});

test('pass: a run of failures ends it, and an outage marks nothing done', async () => {
  for (const n of [1, 2, 3, 4, 5]) seedAlbum(`o${n}-`, 1, `Act ${n}`, `Record ${n}`);
  const scope = discogsTagScope(db.discogsAlbumRows(), { reEnrich: false, ids: [], limit: Infinity, order: inOrder });
  for (let i = 0; i < 5; i++) reply({ status: 500 });
  const stats = await backfillDiscogsTags(scope, fastPacer());
  assert.equal(stats.gaveUp, true);
  assert.equal(stats.errors, 3, 'stops after three in a row');
  assert.equal(seen.length, 3);
  const stamped = db.requireDb().prepare('SELECT COUNT(*) AS n FROM tracks WHERE discogs_tags_at IS NOT NULL').get() as { n: number };
  assert.equal(stamped.n, 0);
});

test('pass: a refused token ends the pass at once', async () => {
  seedAlbum('x', 1, 'Act X', 'Rec X');
  seedAlbum('y', 1, 'Act Y', 'Rec Y');
  const scope = discogsTagScope(db.discogsAlbumRows(), { reEnrich: false, ids: [], limit: Infinity, order: inOrder });
  reply({ status: 403 });
  const stats = await backfillDiscogsTags(scope, fastPacer());
  assert.equal(stats.refused, true);
  assert.equal(seen.length, 1);
  assert.equal(db.getTrack('x0')!.discogsTagsAt, null);
});

test('scope: the run\'s own albums first, --limit caps albums, --re-enrich re-asks answered ones', () => {
  seedAlbum('s', 3, 'Act S', 'Rec S');
  seedAlbum('t', 3, 'Act T', 'Rec T');
  seedAlbum('u', 1, 'Act U', 'Rec U');
  const rows = db.discogsAlbumRows();
  const s = discogsTagScope(rows, { reEnrich: false, ids: ['u0'], limit: Infinity, order: inOrder });
  assert.equal(s.albums[0].search.artist, 'Act U');
  assert.equal(discogsTagScope(rows, { reEnrich: false, ids: [], limit: 2, order: inOrder }).albums.length, 2);
  db.recordDiscogsTags(['s0', 's1', 's2'], { tags: ['house'], ref: 'master/5' });
  const later = db.discogsAlbumRows();
  assert.ok(!discogsTagScope(later, { reEnrich: false, ids: ['s0'], limit: Infinity }).albums.some(a => a.search.artist === 'Act S'));
  assert.ok(discogsTagScope(later, { reEnrich: true, ids: ['s0'], limit: Infinity }).albums.some(a => a.search.artist === 'Act S'));
});

test('a changed list marks the text vector; an unchanged one does not', () => {
  seedAlbum('v', 1, 'Act V', 'Rec V');
  db.upsertTrackVector('v0', Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0)), null);
  const dirty = () => (db.requireDb().prepare('SELECT text_vector_dirty AS d FROM tracks WHERE id = ?').get('v0') as { d: number }).d;
  // As a finished embed pass leaves it.
  db.requireDb().prepare('UPDATE tracks SET text_vector_dirty = 0 WHERE id = ?').run('v0');
  assert.equal(dirty(), 0);
  const missChanged = db.recordDiscogsTags(['v0'], { tags: [], ref: null });
  assert.equal(dirty(), 0, 'a miss on a row with none marks nothing');
  assert.equal(missChanged, 0, 'and counts no change');
  assert.equal(db.recordDiscogsTags(['v0'], { tags: ['house'], ref: 'master/1' }), 1);
  assert.equal(dirty(), 1);
});

// ── the setting ─────────────────────────────────────────────────────────────

test('setting: off by default, survives a cold load, and needs a token', async () => {
  assert.equal((await coldLoadSettings({})).embedding.enrichment.discogsTags, false, 'absent = off');
  assert.equal((await coldLoadSettings({ embedding: { enrichment: { discogsTags: true } } })).embedding.enrichment.discogsTags, true);
  assert.equal((await coldLoadSettings({ embedding: { enrichment: { discogsTags: 'yes' } } })).embedding.enrichment.discogsTags, false, 'malformed = off');
  await coldLoadSettings({});
  await settings.update({ embedding: { enrichment: { discogsTags: true } } });
  assert.equal(settings.get().embedding.enrichment.discogsTags, true);
  assert.equal(discogsTagsEnabled(settings.get().embedding.enrichment), true);
  delete process.env.DISCOGS_TOKEN;
  assert.equal(discogsTagsEnabled(settings.get().embedding.enrichment), false, 'no token, no lookups');
  await coldLoadSettings({});
});

test('enrich step: with the setting off Discogs is never asked; on, it fills the albums', async () => {
  seedAlbum('e', 2, 'The Lanterns', 'Harmony');
  await coldLoadSettings({ embedding: { enrichment: { lastfmTags: false, lyrics: false, originalYear: false } } });
  await phaseEnrich(['e0', 'e1'], false);
  assert.equal(seen.length, 0, 'off: no request');
  assert.equal(db.getTrack('e0')!.discogsTagsAt, null, 'off: nothing written');

  await coldLoadSettings({ embedding: { enrichment: { lastfmTags: false, lyrics: false, originalYear: false, discogsTags: true } } });
  reply(results(master(11, 'The Lanterns - Harmony', ['New Wave'], ['Rock'])));
  await phaseEnrich([], false);
  assert.equal(seen.length, 1);
  assert.deepEqual(db.getTrack('e1')!.discogsTags, ['new wave', 'rock']);
  await coldLoadSettings({});
});

test('run log wording', () => {
  assert.equal(F.enrichTitle({ lastfm: false, lyrics: true, years: false, discogs: true }), 'Fetch Discogs genres and styles and lyrics');
  assert.equal(
    F.enrichScope({ lastfm: false, lyrics: false, years: false, discogs: true, metaTracks: 0, trackTags: 0, yearTracks: 0, pool: 900, discogsAlbums: 3, discogsTracks: 30 }),
    '30 tracks on 3 albums for Discogs genres and styles, out of 900 in the library',
  );
  assert.equal(
    F.enrichSummary({ lastfm: false, lyrics: false, years: false, tracks: 0, tagsFound: 0, lyricsFound: 0,
      yearLookups: { asked: 0, found: 0, errors: 0 }, discogsLookups: { albums: 3, matched: 2, errors: 1 } }),
    'Discogs genres and styles for 2 of 3 albums (1 lookups failed, retried next run)',
  );
});
