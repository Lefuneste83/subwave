'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { adminJson } from '../../../lib/admin-query';
import { useLibrary } from './LibraryContext';
import { libraryKeys } from './queries';
import { mergeRunLog, orphanRunLog, type RunLogPage, type RunLogView } from './run-log';

const POLL_MS = 2_000;

// Fork: the beat-grid backfill's live log (GET /library/beat-grids/log), read
// by sequence number like the tagger's (useTaggerRunLog), so a run that logs
// faster than the poll still shows every line. Polls only while the box is
// open and the run is going, then once more until the log says closed.
export function useBeatGridRunLog(open: boolean, running: boolean) {
  const { adminFetch, ready } = useLibrary();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: libraryKeys.beatGridLog(),
    queryFn: async ({ signal }) => {
      const prev = qc.getQueryData<RunLogView | null>(libraryKeys.beatGridLog());
      const after = prev?.nextSeq ?? 0;
      const run = prev?.runId ? `&run=${encodeURIComponent(prev.runId)}` : '';
      const j = await adminJson<{ log?: RunLogPage | null }>(
        adminFetch, `/library/beat-grids/log?after=${after}${run}`, undefined, signal,
      );
      return j.log ? mergeRunLog(prev, j.log) : orphanRunLog(prev);
    },
    enabled: ready && open,
    staleTime: 0,
    refetchInterval: (q) => (running || (q.state.data && !q.state.data.closed) ? POLL_MS : false),
  });
  return query.data ?? null;
}
