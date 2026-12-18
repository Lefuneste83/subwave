// `npm run damaged-files -- [--seed-events]`: the Damaged files report
// (damaged-files-report.ts) written into the station's state dir as
// damaged-files-<UTC date>-<hhmmss>.html and .csv, and both paths printed.
// Read-only on library.db, except with --seed-events: it first records the
// files the events log already knows (each track's latest whole-track grid
// event carrying a decode error, from runs before the record existed), and
// only for tracks with no record yet: a grid kept past a decode error as
// tolerated, a mid-file refusal as pending (the next scan judges it with the
// tolerant decode; pending holds nothing). The events log keeps 14 days.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR } from '../config.js';
import * as settings from '../settings.js';
import { loadSetupConfig } from '../setup/config.js';
import { readSelection } from '../setup/music-source.js';
import * as db from './library-db.js';
import * as embeddings from './embeddings.js';
import { hasGridDamageTable, recordGridDamage } from './beat-grid-damage.js';
import { decodeErrorOf } from './beat-grid-damage-policy.js';
import {
  damagedFileRows, damagedFilesCsv, damagedFilesHtml, damagedFilesReportName, musicSourceName, summarise,
} from './damaged-files-report.js';

// The latest whole-track grid event per track that carries a decode error.
export function latestDecodeEvents(logDir: string): Map<string, { outcome: string; decodeError: unknown }> {
  const latest = new Map<string, { outcome: string; decodeError: unknown }>();
  if (!existsSync(logDir)) return latest;
  for (const name of readdirSync(logDir).filter((n) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
    for (const line of readFileSync(join(logDir, name), 'utf8').split('\n')) {
      if (!line.includes('"beatGrid.backfillTrack"') && !line.includes('"beatGrid.backgroundFinished"')) continue;
      try {
        const e = JSON.parse(line) as { type?: string; trackId?: unknown; outcome?: unknown; decodeError?: unknown };
        if (typeof e.trackId !== 'string' || typeof e.outcome !== 'string') continue;
        if (e.outcome === 'conflict' || e.outcome === 'reused' || e.outcome === 'missing') continue;
        latest.set(e.trackId, { outcome: e.outcome, decodeError: e.decodeError ?? null });
      } catch {
        // a partial line
      }
    }
  }
  return latest;
}

export function seedFromEvents(d: ReturnType<typeof db.requireDb>, logDir: string): number {
  if (!hasGridDamageTable(d)) return 0;
  const known = d.prepare('SELECT 1 FROM whole_track_grid_damage WHERE track_id = ?');
  const track = d.prepare(`SELECT t.id, g.source_bytes AS gridBytes FROM tracks t
    LEFT JOIN whole_track_beat_grids g ON g.track_id = t.id WHERE t.id = ?`);
  let seeded = 0;
  d.transaction(() => {
    for (const [id, e] of latestDecodeEvents(logDir)) {
      const decodeError = decodeErrorOf(e.decodeError);
      if (!decodeError || known.get(id)) continue;
      const row = track.get(id) as { id: string; gridBytes: number | null } | undefined;
      if (!row) continue;
      if (e.outcome === 'measured') {
        recordGridDamage(d, id, 'tolerated', decodeError, { bytes: row.gridBytes });
      } else if (e.outcome === 'failed' && decodeError.kind === 'mid') {
        recordGridDamage(d, id, 'pending', decodeError, null);
      } else continue;
      seeded++;
    }
  })();
  return seeded;
}

async function main() {
  const args = process.argv.slice(2);
  await settings.load();
  await db.open({ embeddingDim: embeddings.resolveEmbeddingDim(), adoptStoredDim: true });
  const d = db.requireDb();
  if (args.includes('--seed-events')) {
    const n = seedFromEvents(d, join(STATE_DIR, 'logs'));
    console.log(`recorded ${n} file${n === 1 ? '' : 's'} from the events log`);
  }
  const source = musicSourceName(readSelection(await loadSetupConfig().catch(() => null)));
  const rows = damagedFileRows(d, source);
  const at = new Date();
  const csvName = damagedFilesReportName(at, 'csv');
  const htmlName = damagedFilesReportName(at, 'html');
  const csvPath = join(STATE_DIR, csvName);
  const htmlPath = join(STATE_DIR, htmlName);
  writeFileSync(csvPath, damagedFilesCsv(rows));
  writeFileSync(htmlPath, damagedFilesHtml(rows, { generatedAt: at, csvName, stationName: settings.get().station }));
  const s = summarise(rows);
  console.log(`${s.total} damaged file${s.total === 1 ? '' : 's'}: ${s.tolerated} tolerated, ${s.refused} too damaged`
    + (s.pending ? `, ${s.pending} not judged yet` : ''));
  console.log(htmlPath);
  console.log(csvPath);
  db.close();
}

if (process.argv[1] && /damaged-files-cli\.[tj]s$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
