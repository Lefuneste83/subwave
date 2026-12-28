// `npm run copy-structures`: the older per-bar structures into the table Hot Mix
// reads, wherever they were counted on today's bar line (structure-copy.ts).
//   --dry-run     counts, writes nothing
//   --ids <file>  only these tracks (one id per line)
//   --undo        deletes the copied rows again
import * as db from './library-db.js';
import * as embeddings from './embeddings.js';
import * as settings from '../settings.js';
import { readIdsFile } from './grid-apply-cli.js';
import { copyStructures, undoCopies } from './structure-copy.js';

const n = (v: number) => v.toLocaleString('en-GB');

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const at = args.indexOf('--ids');
  if (at >= 0 && (!args[at + 1] || args[at + 1].startsWith('--'))) throw new Error('--ids needs a file path');
  await settings.load();
  await db.open({ embeddingDim: embeddings.resolveEmbeddingDim(), adoptStoredDim: true });
  try {
    if (args.includes('--undo')) {
      console.log(`[copy-structures] ${dryRun ? 'would delete' : 'deleted'} ${n(undoCopies(dryRun))} copied structures`);
      return;
    }
    let said = 0;
    const r = await copyStructures({
      dryRun, ids: at >= 0 ? readIdsFile(args[at + 1]) : undefined,
      onProgress: (p, total) => {
        if (p.looked - said < 5000) return;
        said = p.looked;
        console.log(`[copy-structures] ${n(p.looked)} / ${n(total)} read, ${n(p.copied)} ${dryRun ? 'to copy' : 'copied'}`);
      },
    });
    console.log(`[copy-structures] ${dryRun ? 'would copy' : 'copied'} ${n(r.copied)} of ${n(r.looked)} older structures, ${n(r.phases)} with their percussion phase`);
    for (const [why, count] of Object.entries(r.left).sort((a, b) => b[1] - a[1])) console.log(`[copy-structures]   left: ${n(count)} ${why}`);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
