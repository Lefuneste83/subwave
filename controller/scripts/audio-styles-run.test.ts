// The audio styles step of a regular run (the GUI's Start tagging / Analyze
// audio, analyze.ts runAudioStylesStep), against a stub analyzer.
//
// Pinned here:
//   - with the setting off a run sends no styles request, prints no step and
//     its stats carry no audioStyles figures (byte-identical to before);
//   - on, with an analyzer that reports the facet, a new untagged track is
//     analysed and then asked for its styles alone; a track Last.fm tags is
//     never asked; the run log says "Audio styles for N tracks (fallback)";
//     the guess is stored and read as the track's crowd tags, labelled; a
//     second run asks for nothing;
//   - an analyzer that cannot (a lean image) or that failed to load the model
//     gets nothing asked, and the step says why;
//   - a failed answer is stamped on the facet's own row and the run completes.
// Real better-sqlite3 in a temp STATE_DIR; the analyzer and Navidrome are a
// local HTTP stub. Run: `npm test -- audio-styles-run`.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const requests: Array<Record<string, unknown>> = [];
// What /health reports for the facet (undefined: the key is absent).
let stylesCapable: boolean | undefined = true;
let stylesError: string | undefined;
let stylesFails = false;

const STYLES = {
  styles_version: 1, model: 'mtg-upf/discogs-maest-30s-pw-129e', windows: 3, decoded_s: 340,
  styles: [
    { label: 'Electronic---Minimal', genre: 'Electronic', style: 'Minimal', p: 0.67 },
    { label: 'Electronic---Tech House', genre: 'Electronic', style: 'Tech House', p: 0.63 },
    { label: 'Electronic---Techno', genre: 'Electronic', style: 'Techno', p: 0.37 },
    { label: 'Electronic---Deep House', genre: 'Electronic', style: 'Deep House', p: 0.12 },
  ],
};

function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.url?.startsWith('/health')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      ok: true, engines: ['analyze'], analyze_audio_capable: false, analyze_vocal_capable: false,
      analyze_facets_capable: true, analyze_whole_file_capable: true, analyze_tail_loudness_curve_capable: true,
      analyze_grid_capable: false, analyze_structure_capable: false,
      ...(stylesCapable === undefined ? {} : { analyze_styles_capable: stylesCapable }),
      ...(stylesError === undefined ? {} : { analyze_styles_error: stylesError }),
    }));
    return;
  }
  if (req.url?.startsWith('/analyze')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const r = JSON.parse(body);
      requests.push(r);
      const fs: string[] = r.facets ?? [];
      const facets: Record<string, unknown> = {};
      if (fs.includes('head')) facets.head = { status: 'ok', data: { bpm: 120, key: 'Am', intro_ms: 0, confidence: 0.9 } };
      if (fs.includes('edges')) facets.edges = { status: 'ok', data: { edge_lead_ms: 0, edge_tail_ms: 20_000, decoded_duration_ms: 340_000 } };
      if (fs.includes('loudness')) facets.loudness = { status: 'ok', data: { loudness_lufs: -12, peak_db: -1, sample_peak_db: -1.2, lra_lu: 6, loudness_version: 2, loudness_curve_unavailable: 'no-frames' } };
      if (fs.includes('tail')) {
        const tw = r.tail_window as { end_ms: number; duration_ms: number } | undefined;
        const end = tw ? tw.end_ms : 340_000;
        facets.tail = {
          status: 'ok',
          data: {
            ...(tw ? { tail_window: 'edges', tail_silence_ms: tw.duration_ms - tw.end_ms, tail_start_ms: tw.end_ms } : { tail_silence_ms: 400, tail_start_ms: 339_600 }),
            outro: { startMs: end - 6000, ending: 'cold', bpm: 120, beats: [end - 2000, end - 1500], loudnessCurve: { startMs: end - 6000, stepMs: 500, lufs: [-12, -14] } },
          },
        };
      }
      if (fs.includes('styles')) {
        facets.styles = stylesFails ? { status: 'failed', reason: 'styles decode failed: Connection refused' } : { status: 'ok', data: STYLES };
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, facets, source: { kind: fs.every((f) => f === 'styles') ? 'whole-file' : 'path', duration_s: 340, complete: true } }));
    });
    return;
  }
  res.setHeader('Content-Type', 'audio/flac');
  res.end(Buffer.alloc(1024, 1));
}

const server = createServer(handler);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as AddressInfo).port;
const stateDir = createTempDir(join(tmpdir(), 'subwave-audio-styles-run-'));
process.env.STATE_DIR = stateDir;
process.env.ANALYZE_URL = `http://127.0.0.1:${port}`;
process.env.NAVIDROME_URL = `http://127.0.0.1:${port}`;
process.env.NAVIDROME_USER = 'u';
process.env.NAVIDROME_PASS = 'p';
delete process.env.ANALYZE_AUDIO_EMBEDDING;
delete process.env.ANALYZE_VOCAL_ACTIVITY;
delete process.env.ANALYZE_WHOLE_FILE;
delete process.env.DISCOGS_TOKEN;

const db = await import('../src/music/library-db.js');
const analyzer = await import('../src/music/analyzer.js');
const settings = await import('../src/settings.js');
const { runAnalysisPass } = await import('../src/music/analyze.js');
const { crowdTagGroups } = await import('../src/music/crowd-tags-policy.js');
const { config } = await import('../src/config.js');
await db.open({ embeddingDim: 8, adoptStoredDim: true });

before(async () => {
  await settings.load();
});

after(async () => {
  analyzer.shutdown();
  db.close();
  await new Promise<void>((r) => server.close(() => r()));
  await removeTempDir(stateDir);
});

async function audioStyles(on: boolean) {
  await settings.update({ embedding: { enrichment: { audioStyles: on } } } as never);
}

const fresh = (id: string) => db.upsertTrackMeta(id, { title: id, artist: 'A', album: 'B', duration: 340 } as never);
const of = (id: string) => (q: Record<string, unknown>) => JSON.stringify(q).includes(`"${id}"`) || JSON.stringify(q).includes(`id=${id}`);
const asks = (q: Record<string, unknown>, f: string) => Array.isArray(q.facets) && (q.facets as string[]).includes(f);
const at = (id: string, f: string) => requests.findIndex((q) => of(id)(q) && asks(q, f));
const header = (title: RegExp) => (l: string) => new RegExp(`^▶ \\[\\d+/\\d+\\] ${title.source}`).test(l);
const skipLine = (title: RegExp) => (l: string) => new RegExp(`^▷ \\[\\d+/\\d+\\] ${title.source}.* — skipped: `).test(l);
const STEP = /Guess styles from the audio for untagged tracks/;

async function regularRun(): Promise<{ stats: Awaited<ReturnType<typeof runAnalysisPass>>; lines: string[] }> {
  await analyzer.refreshCapabilities();
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  (config.analyzer as { wholeFile: boolean }).wholeFile = true;
  requests.length = 0;
  try {
    return { stats: await runAnalysisPass({ vocalBackfill: false, audioBackfill: false }), lines };
  } finally {
    (config.analyzer as { wholeFile: boolean }).wholeFile = false;
    console.log = log;
  }
}

test('with the setting off a run asks no styles, prints no step, reports no figures', async () => {
  await audioStyles(false);
  stylesCapable = true;
  fresh('off1');
  const { stats, lines } = await regularRun();
  assert.ok(at('off1', 'head') >= 0, 'the track was analysed');
  assert.ok(!requests.some((q) => asks(q, 'styles')), JSON.stringify(requests));
  assert.ok(!('audioStyles' in stats), JSON.stringify(stats));
  assert.ok(!lines.some((l) => /styles from the audio|Audio styles/i.test(l)), lines.join('\n'));
  assert.equal(db.getTrack('off1')!.audioStyles, null);
});

test('on: an untagged track is analysed, then asked for its styles alone; a tagged one never', async () => {
  await audioStyles(true);
  stylesCapable = true;
  fresh('znew1');
  fresh('tagged1');
  db.upsertTrackEnrichment('tagged1', { lastfmTags: ['house'], lyricExcerpt: null });
  const { stats, lines } = await regularRun();
  const head = at('znew1', 'head');
  const styles = at('znew1', 'styles');
  assert.ok(head >= 0 && styles > head, `head ${head}, styles ${styles}`);
  assert.deepEqual(requests[styles].facets, ['styles'], 'its own request');
  assert.equal(at('tagged1', 'styles'), -1, 'a track Last.fm tags is never asked');
  assert.ok(at('off1', 'styles') >= 0, 'the backlog of untagged tracks is asked too');
  assert.ok(at('znew1', 'styles') < at('off1', 'styles'), "the run's new tracks go first");
  assert.ok(lines.some(header(STEP)), lines.join('\n'));
  assert.ok(lines.some((l) => /Audio styles for 2 tracks \(fallback\)/.test(l)), lines.join('\n'));
  assert.deepEqual(stats.audioStyles, { analyzed: 2, failed: 0, scope: 2, guessed: 2 }, JSON.stringify(stats));
  const t = db.getTrack('znew1')!;
  assert.deepEqual(t.audioStyles, ['minimal', 'tech house', 'techno']);
  assert.deepEqual(crowdTagGroups(t), [{ label: 'Audio styles', tags: ['minimal', 'tech house', 'techno'] }]);

  const again = await regularRun();
  assert.ok(!requests.some((q) => asks(q, 'styles')), JSON.stringify(requests));
  assert.ok(!('audioStyles' in again.stats), 'nothing measured: no figures');
  assert.ok(again.lines.some(skipLine(STEP)), again.lines.join('\n'));
});

test('an analyzer without the facet gets nothing asked, and the step says why', async () => {
  await audioStyles(true);
  stylesCapable = false;
  fresh('lean1');
  const { lines } = await regularRun();
  assert.equal(at('lean1', 'styles'), -1);
  const skipped = lines.filter(skipLine(STEP));
  assert.equal(skipped.length, 1, lines.join('\n'));
  assert.match(skipped[0], /heavy analyzer/);

  stylesCapable = undefined;
  const unknown = await regularRun();
  assert.equal(at('lean1', 'styles'), -1, 'an analyzer that has not said is asked nothing');
  assert.ok(unknown.lines.some(skipLine(STEP)));

  stylesCapable = false;
  stylesError = 'model weights could not be downloaded (the heavy analyzer fetches them from huggingface.co on first use)';
  const failed = await regularRun();
  assert.ok(failed.lines.some((l) => skipLine(STEP)(l) && /MAEST failed to load/.test(l)), failed.lines.join('\n'));
  assert.ok(failed.lines.some((l) => /MAEST/.test(l) && /huggingface/.test(l)), 'the load error is named once');
  stylesError = undefined;
});

test('a failed answer is stamped on the facet row alone, and the run completes', async () => {
  await audioStyles(true);
  stylesCapable = true;
  stylesFails = true;
  try {
    const { stats } = await regularRun();
    assert.ok(at('lean1', 'styles') >= 0);
    const row = db.requireDb().prepare(`SELECT status, attempts FROM track_facet_status WHERE track_id = 'lean1' AND facet = 'styles'`).get() as { status: string; attempts: number };
    assert.deepEqual(row, { status: 'failed', attempts: 1 });
    assert.equal((db.requireDb().prepare(`SELECT analyze_fail_count AS n FROM tracks WHERE id = 'lean1'`).get() as { n: number | null }).n, null,
      "never the track's analysis failure count");
    assert.equal(stats.audioStyles?.failed, 1, JSON.stringify(stats));
  } finally {
    stylesFails = false;
  }
});
