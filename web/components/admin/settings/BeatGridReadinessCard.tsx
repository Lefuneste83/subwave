'use client';

// Settings → Beat grids → "Hot Mix transitions": how many tracks can take each
// Hot Mix transition (phrase mix, beat mix, safe transition, not in Hot Mix),
// for the whole library and per Hot Mix show. It was the Library's Transitions
// tab until the Library gained Albums, Artists and Mixes: it shows counts, not
// listings, so it sits with the grid documentation and switches it reports on.
//
// The read goes through the shared admin-query bridge with the Settings page's
// own adminFetch, never library/useAdminQuery: that one binds to the Library
// page's context (useLibrary) and throws outside <LibraryProvider>. The key
// stays the Library's transitions key, so the cached snapshot is one resource.
//
// The controller counts in the background and answers with its last snapshot
// (null before the first), so the card polls: quickly until the first count
// lands, then once a minute, which is as often as the controller recounts.
// The view is presentational (library/TransitionsView.tsx); the read is here.

import { transitionReadinessResponseSchema, type TransitionReadiness } from '../../../lib/schemas.generated';
import { adminJson, useAdminQuery, type AdminFetch } from '../../../lib/admin-query';
import TransitionsView from '../library/TransitionsView';
import { libraryKeys } from '../library/queries';

export default function BeatGridReadinessCard({ adminFetch, enabled = true }: { adminFetch: AdminFetch; enabled?: boolean }) {
  const q = useAdminQuery<TransitionReadiness | null>({
    key: libraryKeys.transitions(),
    adminFetch,
    enabled,
    toastOnError: true,
    refetchInterval: query => (query.state.data ? 60_000 : 3_000),
    request: async (fetcher, signal) => {
      const raw = await adminJson<unknown>(fetcher, '/library/transitions', undefined, signal);
      const r = transitionReadinessResponseSchema.safeParse(raw);
      if (!r.success) throw new Error('The controller sent transition counts this page cannot read.');
      return r.data.readiness;
    },
  });
  return <TransitionsView readiness={q.data ?? null} />;
}
