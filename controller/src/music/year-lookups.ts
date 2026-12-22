// The daily original-year run (#2681): the lookups that are due now, at most
// YEAR_JOB_LIMIT tracks, and nothing else: no walk, no LLM call, no embedding,
// no analysis. Spawned by broadcast/tagger.ts startYearLookups as the `years`
// mode of the one library-run slot, so it never runs beside a tag, analyse or
// Reconcile run and stops like them. What is due is original-year.dueYearIds,
// the same rule and the same daily cap those runs use, and every request goes
// through the lookup modules' own spacing. A track whose year moves has its
// text vector marked, and the next tag run re-embeds it.

import * as db from './library-db.js';
import * as settings from '../settings.js';
import * as embeddings from './embeddings.js';
import { applyWizardOverlay } from './tag-library/flags.js';
import { dueYearIds, runYearLookups, yearSources } from './original-year.js';
import { YEAR_JOB_LIMIT } from './year-job-policy.js';
import { acquireStandaloneLock, installPidfileCleanup } from './tagger-lock.js';
// Fork: reports through the run log (run-log.ts), like every other library run.
import * as runlog from './run-log.js';
import * as F from './run-log-format.js';

process.on('exit', () => {
  try { if (db.isOpen()) db.close(); } catch { /* best-effort */ }
});

async function main() {
  if (acquireStandaloneLock('years', process.argv.slice(2))) installPidfileCleanup();
  await applyWizardOverlay();
  await settings.load();
  await db.open({ embeddingDim: embeddings.resolveEmbeddingDim(), adoptStoredDim: true });
  runlog.runLog.plan('Original-year lookups', [{ id: 'years', title: F.STEP_TITLE.years }], [yearSources()]);
  const ids = dueYearIds({ limit: YEAR_JOB_LIMIT });
  const step = runlog.step('years', F.STEP_TITLE.years);
  let headline = 'no original year is due';
  if (ids.length === 0) step.skip(headline);
  else {
    step.start({ runsOn: yearSources(), scope: F.scopeMissing({ missing: ids.length, pool: db.trackCount(), what: 'an original release year' }) });
    const years = await runYearLookups(ids, { automatic: true });
    step.done({ summary: F.yearsSummary(years) });
    headline = `original years: ${years.found} found, ${years.notFound} not found, ${years.errors} errors`;
  }
  runlog.runLog.finish({ headline, library: '' });
  process.exit(0);
}

main().catch((err) => {
  console.error(`[error] original-year lookups failed: ${err?.message || err}`);
  process.exit(1);
});
