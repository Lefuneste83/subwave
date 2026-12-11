'use client';

// Settings → Beat grids → "Hot Mix transitions": how many tracks can take each
// Hot Mix transition (phrase mix, beat mix, safe transition, not in Hot Mix),
// for the whole library and per Hot Mix show. It was the Library's Transitions
// tab until the Library gained Albums, Artists and Mixes: it shows counts, not
// listings, so it sits with the grid documentation and switches it reports on.
//
// The controller counts in the background and answers with its last snapshot
// (null before the first), so the card polls: quickly until the first count
// lands, then once a minute, which is as often as the controller recounts.
// The view is presentational (library/TransitionsView.tsx); the read is here.

import { transitionReadinessResponseSchema, type TransitionReadiness } from '../../../lib/schemas.generated';
import TransitionsView from '../library/TransitionsView';
import { libraryKeys } from '../library/queries';
import { useAdminQuery } from '../library/useAdminQuery';

export default function BeatGridReadinessCard() {
  const q = useAdminQuery<TransitionReadiness | null>({
    key: libraryKeys.transitions(),
    path: '/library/transitions',
    toastOnError: true,
    refetchInterval: query => (query.state.data ? 60_000 : 3_000),
    parse: raw => {
      const r = transitionReadinessResponseSchema.safeParse(raw);
      if (!r.success) throw new Error('The controller sent transition counts this page cannot read.');
      return r.data.readiness;
    },
  });
  return <TransitionsView readiness={q.data ?? null} />;
}
