// Audio styles: the Discogs styles the analyzer guesses from a track's audio
// (the opt-in `styles` facet, MAEST), used as the LAST crowd tag source for
// tracks no person tags. Pinned here:
//   - who is measured (audio-styles-policy.audioStylesFallback): no Last.fm
//     and no Discogs tags; with Discogs on, only after a settled Discogs miss
//     (pending waits); with Discogs off, no Last.fm tags is enough; and the SQL
//     twin agrees with it row for row;
//   - which styles are kept (selectAudioStyles): p >= 0.30, at most three, the
//     top one at p >= 0.20 when none reaches 0.30, one style under two genres
//     once;
//   - the crowd merge: audio styles only while both human sources are empty,
//     alone, under their own label; the tagger's evidence line and the embed
//     text print them as "Styles guessed from the audio:", and a row without
//     them renders and hashes exactly as before;
//   - the storage: named columns, the facet row (ok / unmeasurable / failed
//     with its own attempts, a failure keeping a guess), the text vector marked
//     only when the crowd groups change, a replaced file clearing them;
//   - the planner: only on a positive capability, and only the tracks the
//     policy selects (`human-tags`, `discogs-pending`);
//   - the setting through a cold load, and the run log's wording.
//
// Run: npm test -- audio-styles

import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockRule } from '../src/music/blocklist-rules.js';
import { coldLoadSettings } from './test-utils/settings.js';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const stateDir = createTempDir(join(tmpdir(), 'subwave-audio-styles-'));
process.env.STATE_DIR = stateDir;
delete process.env.DISCOGS_TOKEN;
delete process.env.LASTFM_API_KEY;

const db = await import('../src/music/library-db.js');
const settings = await import('../src/settings.js');
const policy = await import('../src/music/audio-styles-policy.js');
const crowd = await import('../src/music/crowd-tags-policy.js');
const { audioStylesSkipFor, audioStylesContext, audioStylesOn } = await import('../src/music/audio-styles.js');
const { planAcoustics, planStateFacets } = await import('../src/music/acoustics-plan.js');
const { formatEvidence } = await import('../src/music/tagger-evidence.js');
const { formatTrackText } = await import('../src/music/embeddings.js');
const { tagInputFor, untaggableKey } = await import('../src/music/tag-library/tag-input.js');
const { trackAllTags } = await import('../src/music/show-filter.js');
const { compileRules, ruleMatches } = await import('../src/music/blocklist-rules.js');
const { parseFacetAnswer } = await import('../src/music/analyzer.js');
const F = await import('../src/music/run-log-format.js');
await settings.load();
await db.open({ embeddingDim: 8, adoptStoredDim: true });

after(async () => {
  db.close?.();
  await removeTempDir(stateDir);
});

beforeEach(() => {
  db.requireDb().exec('DELETE FROM tracks; DELETE FROM track_facet_status;');
});

const seed = (id: string) => db.upsertTrackMeta(id, { title: id, artist: 'A', album: 'L', year: 1999, genres: ['Electronic'], duration: 300 } as never);
const scores = (...s: Array<[string, number, string?]>) => s.map(([style, p, genre]) => ({ style, p, genre: genre ?? 'Electronic' }));
const answer = (...s: Array<[string, number, string?]>) => ({ version: 1, model: 'mtg-upf/discogs-maest-30s-pw-129e', scores: scores(...s) });

// ── who is measured ─────────────────────────────────────────────────────────

test('fallback: only tracks no person tags; Discogs pending waits, a settled miss or Discogs off goes', () => {
  const on = { discogsOn: true };
  const off = { discogsOn: false };
  const f = policy.audioStylesFallback;
  assert.deepEqual(f({ lastfmTags: ['house'] }, off), { wanted: false, why: 'human-tags' });
  assert.deepEqual(f({ discogsTags: ['deep house'], discogsTagsAt: 'x' }, on), { wanted: false, why: 'human-tags' });
  assert.deepEqual(f({ lastfmTags: null, discogsTags: null, discogsTagsAt: null }, on), { wanted: false, why: 'discogs-pending' });
  assert.deepEqual(f({ lastfmTags: [], discogsTags: null, discogsTagsAt: '2026-11-01T00:00:00Z' }, on), { wanted: true }, 'a settled Discogs miss');
  assert.deepEqual(f({ lastfmTags: null, discogsTags: null, discogsTagsAt: null }, off), { wanted: true }, 'Discogs off: no Last.fm tags is enough');
  assert.deepEqual(f({ lastfmTags: ['  ', ''] }, off), { wanted: true }, 'blank tags are no tags');
  assert.equal(policy.hasHumanCrowdTags({ lastfmTags: ['x'] }), true);
  assert.equal(policy.hasHumanCrowdTags({ audioStyles: ['techno'] } as never), false, 'a guess is not a person');
});

test('fallback: the SQL twin selects exactly the rows the JS rule does', () => {
  const rows: Array<[string, string[] | null, string[] | null, string | null]> = [
    ['p1', null, null, null], ['p2', ['house'], null, null], ['p3', null, ['techno'], '2026-01-01'],
    ['p4', [], null, '2026-01-01'], ['p5', null, null, '2026-01-01'], ['p6', ['  '], [], null],
    ['p7', null, [], '2026-01-01'],
  ];
  for (const [id, lastfm, discogs, at] of rows) {
    seed(id);
    db.requireDb().prepare('UPDATE tracks SET lastfm_tags = ?, discogs_tags = ?, discogs_tags_at = ? WHERE id = ?')
      .run(lastfm ? JSON.stringify(lastfm) : null, discogs ? JSON.stringify(discogs) : null, at, id);
  }
  db.requireDb().prepare(`UPDATE tracks SET lastfm_tags = 'not json' WHERE id = 'p7'`).run();
  for (const discogsOn of [true, false]) {
    const ctx = { discogsOn };
    const sql = (db.requireDb().prepare(`SELECT id FROM tracks t WHERE ${policy.audioStylesFallbackSql(ctx, 't.')} ORDER BY id`).all() as Array<{ id: string }>)
      .map((r) => r.id);
    const js = db.audioStylesPolicyRows().filter((r) => policy.audioStylesFallback(r, ctx).wanted).map((r) => r.id).sort();
    assert.deepEqual(sql, js, `discogsOn=${discogsOn}`);
  }
  assert.deepEqual(
    db.facetNeedsIds('styles', undefined, { audioStyles: { discogsOn: true } }),
    ['p4', 'p5', 'p7'],
    'the facet count uses the same rule',
  );
});

// ── which styles are kept ───────────────────────────────────────────────────

test('selection: p >= 0.30, at most three, the top one from 0.20, one style once', () => {
  const sel = policy.selectAudioStyles;
  assert.equal(policy.AUDIO_STYLES_KEEP_P, 0.3);
  assert.equal(policy.AUDIO_STYLES_TOP_FLOOR_P, 0.2);
  assert.deepEqual(sel(scores(['Techno', 0.57], ['Tech House', 0.31], ['Deep Techno', 0.29], ['Minimal', 0.12])), ['techno', 'tech house']);
  assert.deepEqual(sel(scores(['House', 0.94], ['Garage House', 0.83], ['Deep House', 0.72], ['Disco', 0.5])), ['house', 'garage house', 'deep house'], 'at most three');
  assert.deepEqual(sel(scores(['New Age', 0.27], ['Ambient', 0.22])), ['new age'], 'none at 0.30: the top one from 0.20');
  assert.deepEqual(sel(scores(['Blues Rock', 0.18])), [], 'below the floor: nothing');
  assert.deepEqual(sel(scores(['Parody', 0.45, 'Rock'], ['Parody', 0.58, 'Non-Music'], ['Punk', 0.37, 'Rock'])), ['parody', 'punk'], 'one style under two genres is one style');
  assert.deepEqual(sel([]), []);
  assert.equal(policy.audioStyleName('  Drum n  Bass '), 'drum n bass');
});

// ── the crowd merge and its labels ──────────────────────────────────────────

test('crowd: audio styles only while both human sources are empty, alone and labelled', () => {
  const g = crowd.crowdTagGroups;
  assert.deepEqual(g({ audioStyles: ['techno', 'tech house'] }), [{ label: 'Audio styles', tags: ['techno', 'tech house'] }]);
  assert.deepEqual(g({ lastfmTags: ['80s'], audioStyles: ['techno'] }), [{ label: 'Last.fm', tags: ['80s'] }], 'never beside a Last.fm tag');
  assert.deepEqual(g({ discogsTags: ['house'], audioStyles: ['techno'] }), [{ label: 'Discogs', tags: ['house'] }], 'never beside a Discogs tag');
  assert.deepEqual(g({ lastfmTags: [], discogsTags: null, audioStyles: [] }), []);
  assert.deepEqual(crowd.crowdTags({ audioStyles: ['techno'] }), ['techno'], 'the merged list matchers read');
  assert.equal(crowd.crowdTags({ lastfmTags: ['x'], audioStyles: ['techno'] })!.includes('techno'), false);
  assert.equal(crowd.crowdTagLineLabel('Audio styles'), 'Styles guessed from the audio');
  assert.equal(crowd.crowdTagLineLabel('Discogs'), 'Discogs');
});

test('the tagger evidence line: a labelled audio line, absent when a person tags the track', () => {
  assert.deepEqual(formatEvidence({ audioStyles: ['techno', 'tech house'] }),
    { sound: null, discogs: null, lastfm: null, audio: 'Styles guessed from the audio: techno, tech house' });
  assert.deepEqual(formatEvidence({ lastfmTags: ['80s'], audioStyles: ['techno'] }), { sound: null, discogs: null, lastfm: 'Last.fm: 80s' });
  assert.deepEqual(formatEvidence({}), { sound: null, discogs: null, lastfm: null }, 'no audio key at all without audio styles');
});

test('the embed text: a labelled line for an untagged track, nothing when a person tags it', () => {
  const song = { title: 'T', artist: 'A', album: 'L', year: 1999, genres: ['Electronic'] };
  assert.equal(formatTrackText(song, { audioStyles: ['techno'] }), 'A — T · L (1999) [Electronic]\nStyles guessed from the audio: techno');
  assert.equal(formatTrackText(song, { lastfmTags: ['80s'], audioStyles: ['techno'] }), 'A — T · L (1999) [Electronic]\nLast.fm: 80s');
  assert.equal(formatTrackText(song, {}), 'A — T · L (1999) [Electronic]');
});

test('the tagger input carries them; the untaggable key moves only when a guess is read', () => {
  seed('k1');
  const before = untaggableKey(tagInputFor(db.getTrack('k1')!), 'p', 'm');
  db.writeAudioStylesResult('k1', { styles: answer(['Techno', 0.6]) });
  const input = tagInputFor(db.getTrack('k1')!);
  assert.deepEqual(input.audioStyles, ['techno']);
  assert.notEqual(untaggableKey(input, 'p', 'm'), before, 'the guess is new evidence');
  // A row with human tags hashes as it did without the guess.
  seed('k2');
  db.upsertTrackEnrichment('k2', { lastfmTags: ['80s'], lyricExcerpt: null });
  const human = untaggableKey(tagInputFor(db.getTrack('k2')!), 'p', 'm');
  db.writeAudioStylesResult('k2', { styles: answer(['Techno', 0.6]) });
  assert.equal(untaggableKey(tagInputFor(db.getTrack('k2')!), 'p', 'm'), human, 'unread guess, same question');
});

test('show filters and never-play `tag` rules read a guess only on an untagged track', () => {
  seed('r1');
  const blocks = (id: string, value: string) => ruleMatches(
    compileRules([{ id: 'r', field: 'tag', values: [value], showIds: [], addedAt: '2026-01-01' } as unknown as BlockRule])[0],
    db.getTrack(id)!,
    null,
  );
  assert.equal(blocks('r1', 'tech house'), false, 'red before: no guess yet');
  db.writeAudioStylesResult('r1', { styles: answer(['Tech House', 0.7]) });
  assert.equal(blocks('r1', 'Tech House'), true);
  assert.ok(trackAllTags(db.getTrack('r1')).includes('tech house'));
  assert.deepEqual(db.ruleMatchRows().find((r) => r.id === 'r1')!.audioStyles, ['tech house'], 'the blocklist listing reads them');
  // A person's tag arrives: the guess stays stored, and no reader sees it.
  db.upsertTrackEnrichment('r1', { lastfmTags: ['minimal'], lyricExcerpt: null });
  assert.equal(blocks('r1', 'tech house'), false);
  assert.deepEqual(db.getTrack('r1')!.audioStyles, ['tech house'], 'kept');
  assert.ok(!trackAllTags(db.getTrack('r1')).includes('tech house'));
});

// ── the storage ─────────────────────────────────────────────────────────────

test('schema: the columns exist by name', () => {
  const have = new Set((db.requireDb().pragma('table_info(tracks)') as Array<{ name: string }>).map((c) => c.name));
  for (const [c] of db.AUDIO_STYLES_COLUMNS) assert.ok(have.has(c), c);
  for (const c of ['audio_styles', 'audio_styles_json', 'audio_styles_model', 'audio_styles_at']) assert.ok(have.has(c), c);
});

test('the facet row: ok, unmeasurable, failures on their own attempts, a failure keeps a guess', () => {
  seed('f1');
  const row = () => db.requireDb().prepare(`SELECT status, version, reason, attempts FROM track_facet_status WHERE track_id = 'f1' AND facet = 'styles'`).get() as
    { status: string; version: number; reason: string | null; attempts: number } | undefined;
  assert.equal(row(), undefined, 'never attempted: no row');
  db.writeAudioStylesResult('f1', { failed: 'decode failed' });
  assert.deepEqual(row(), { status: 'failed', version: 1, reason: 'decode failed', attempts: 1 });
  db.writeAudioStylesResult('f1', { failed: 'again' });
  assert.equal(row()!.attempts, 2);
  assert.deepEqual(db.requireDb().prepare(`SELECT analyze_fail_count AS n, analyze_error AS e FROM tracks WHERE id = 'f1'`).get(),
    { n: null, e: null }, "never the track's analysis failure");
  const { kept } = db.writeAudioStylesResult('f1', { styles: answer(['Techno', 0.57], ['Tech House', 0.22]) });
  assert.deepEqual(kept, ['techno']);
  assert.deepEqual(row(), { status: 'ok', version: 1, reason: null, attempts: 0 });
  const t = db.getTrack('f1')!;
  assert.deepEqual(t.audioStyles, ['techno']);
  assert.equal(t.audioStylesModel, 'mtg-upf/discogs-maest-30s-pw-129e');
  assert.ok(t.audioStylesAt);
  assert.deepEqual(db.parseStoredAudioStyleScores((db.requireDb().prepare(`SELECT audio_styles_json AS j FROM tracks WHERE id = 'f1'`).get() as { j: string }).j),
    scores(['techno', 0.57], ['tech house', 0.22]), 'the scores are stored for a later re-selection');
  db.writeAudioStylesResult('f1', { failed: 'blip' });
  assert.equal(row()!.status, 'ok', 'a failure keeps the guess');
  assert.deepEqual(db.getTrack('f1')!.audioStyles, ['techno']);
  db.writeAudioStylesResult('f1', { unmeasurable: 'too-short', version: 1 });
  assert.deepEqual(row(), { status: 'unmeasurable', version: 1, reason: 'too-short', attempts: 0 });
  assert.equal(db.getTrack('f1')!.audioStyles, null);
  // A guess with nothing past the cut-off is a settled answer with no styles.
  db.writeAudioStylesResult('f1', { styles: answer(['Blues Rock', 0.18]) });
  assert.equal(row()!.status, 'ok');
  assert.equal(db.getTrack('f1')!.audioStyles, null);
  // Opt-in: never a Needs-you row nor the analysis fan-out.
  assert.ok(db.OPT_IN_FACETS.includes('styles'));
  assert.equal(db.FACET_VERSIONS.styles, 1);
});

test('the text vector is marked only when the crowd groups change', () => {
  const dirty = (id: string) => (db.requireDb().prepare('SELECT text_vector_dirty AS d FROM tracks WHERE id = ?').get(id) as { d: number }).d;
  const vec = Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0));
  for (const id of ['v1', 'v2']) {
    seed(id);
    db.upsertTrackVector(id, vec, null);
    db.requireDb().prepare('UPDATE tracks SET text_vector_dirty = 0 WHERE id = ?').run(id);
  }
  db.writeAudioStylesResult('v1', { styles: answer(['Techno', 0.6]) });
  assert.equal(dirty('v1'), 1, 'a read guess changes the embed text');
  db.requireDb().prepare(`UPDATE tracks SET text_vector_dirty = 0 WHERE id = 'v1'`).run();
  db.writeAudioStylesResult('v1', { styles: answer(['Techno', 0.61]) });
  assert.equal(dirty('v1'), 0, 'the same kept styles: no re-embed');
  db.upsertTrackEnrichment('v2', { lastfmTags: ['80s'], lyricExcerpt: null });
  db.requireDb().prepare(`UPDATE tracks SET text_vector_dirty = 0 WHERE id = 'v2'`).run();
  db.writeAudioStylesResult('v2', { styles: answer(['Techno', 0.6]) });
  assert.equal(dirty('v2'), 0, 'an unread guess changes no text');
});

test('a replaced file clears the guess; a re-derive leaves tracks without one untouched', () => {
  seed('c1');
  seed('c2');
  db.writeAudioStylesResult('c1', { styles: answer(['Techno', 0.6]) });
  const before = db.requireDb().prepare(`SELECT facet, status, version FROM track_facet_status WHERE track_id = 'c2' ORDER BY facet`).all();
  db.resyncAllFacets(db.requireDb());
  assert.deepEqual(db.requireDb().prepare(`SELECT facet, status, version FROM track_facet_status WHERE track_id = 'c2' ORDER BY facet`).all(), before);
  assert.equal((db.requireDb().prepare(`SELECT status FROM track_facet_status WHERE track_id = 'c1' AND facet = 'styles'`).get() as { status: string }).status, 'ok');
  db.clearTrackAudio('c1');
  const t = db.getTrack('c1')!;
  assert.equal(t.audioStyles, null);
  assert.equal(t.audioStylesModel, null);
  assert.equal(db.requireDb().prepare(`SELECT 1 FROM track_facet_status WHERE track_id = 'c1' AND facet = 'styles'`).get(), undefined);
});

// ── the analyzer's answer ───────────────────────────────────────────────────

test("the analyzer's answer: parsed strictly, styles lower-cased", () => {
  const a = parseFacetAnswer({
    facets: {
      styles: {
        status: 'ok',
        data: {
          styles_version: 1, model: 'mtg-upf/discogs-maest-30s-pw-129e', windows: 3, decoded_s: 200,
          styles: [{ label: 'Electronic---Tech House', genre: 'Electronic', style: 'Tech House', p: 0.53 }],
        },
      },
    },
  } as never);
  assert.deepEqual(a.facets.styles!.styles, { version: 1, model: 'mtg-upf/discogs-maest-30s-pw-129e', scores: [{ style: 'tech house', genre: 'Electronic', p: 0.53 }] });
  const bad = parseFacetAnswer({ facets: { styles: { status: 'ok', data: { styles_version: 1, styles: [{ style: 'x', p: 2 }] } } } } as never);
  assert.equal(bad.facets.styles!.styles, null, 'a p outside [0, 1] is malformed');
});

// ── the planner ─────────────────────────────────────────────────────────────

test('planner: only on a positive capability, and only the tracks the policy selects', () => {
  for (const id of ['n1', 'n2', 'n3', 'n4']) seed(id);
  db.upsertTrackEnrichment('n2', { lastfmTags: ['house'], lyricExcerpt: null });
  db.recordDiscogsTags(['n4'], { tags: [], ref: null }); // a settled Discogs miss
  const ids = ['n1', 'n2', 'n3', 'n4'];
  const state = db.loadFacetState(planStateFacets(['styles']));
  const plan = (styles: boolean | null, discogsOn: boolean) => planAcoustics({
    ids, facets: ['styles'], where: { kind: 'needs' }, state,
    capabilities: { clap: null, demucs: null, tailVocal: null, styles },
    audioStylesSkip: audioStylesSkipFor({ discogsOn }),
  });
  assert.deepEqual(plan(null, false).items, [], 'unknown capability: nothing');
  assert.equal(plan(false, false).byFacet[0].skipped['no-styles'], 4);
  const off = plan(true, false);
  assert.deepEqual(off.items.map((i) => i.id), ['n1', 'n3', 'n4'], 'Discogs off: every track with no Last.fm tags');
  assert.equal(off.byFacet[0].skipped['human-tags'], 1);
  const on = plan(true, true);
  assert.deepEqual(on.items.map((i) => i.id), ['n4'], 'Discogs on: only the settled miss');
  assert.equal(on.byFacet[0].skipped['discogs-pending'], 2);
  assert.ok(on.warnings.some((w) => w.startsWith('styles:')), 'the dry run says what it is');
  // Measured once: a second plan asks for nothing.
  db.writeAudioStylesResult('n4', { styles: answer(['Techno', 0.6]) });
  assert.deepEqual(planAcoustics({
    ids, facets: ['styles'], where: { kind: 'needs' }, state: db.loadFacetState(['styles']),
    capabilities: { clap: null, demucs: null, tailVocal: null, styles: true }, audioStylesSkip: audioStylesSkipFor({ discogsOn: true }),
  }).items, []);
});

// ── the setting and the run log ─────────────────────────────────────────────

test('setting: off by default, survives a cold load, malformed reads off', async () => {
  assert.equal((await coldLoadSettings({})).embedding.enrichment.audioStyles, false, 'absent = off');
  assert.equal(audioStylesOn(), false);
  assert.equal((await coldLoadSettings({ embedding: { enrichment: { audioStyles: true } } })).embedding.enrichment.audioStyles, true);
  assert.equal(audioStylesOn(), true);
  assert.equal((await coldLoadSettings({ embedding: { enrichment: { audioStyles: 'yes' } } })).embedding.enrichment.audioStyles, false, 'malformed = off');
  await coldLoadSettings({});
  await settings.update({ embedding: { enrichment: { audioStyles: true } } });
  assert.equal(settings.get().embedding.enrichment.audioStyles, true);
  assert.deepEqual(audioStylesContext(), { discogsOn: false }, 'Discogs needs its token');
  await coldLoadSettings({});
});

test('run log wording', () => {
  assert.equal(F.audioStylesSummary({ done: 40, failed: 0, guessed: 40 }), 'Audio styles for 40 tracks (fallback)');
  assert.equal(F.audioStylesSummary({ done: 40, failed: 2, guessed: 37 }), 'Audio styles for 37 tracks (fallback) · 2 failed, 3 with no style past the cut-off');
  assert.equal(F.STEP_TITLE.styles, 'Guess styles from the audio for untagged tracks (MAEST)');
  assert.equal(F.PRODUCT.styles, 'audio styles');
});
