'use client';

// Settings → Broadcast & mixer → "Beat grid & seam alignment": the three
// station-wide switches behind a Hot Mix seam's bar lines and drum timing.
// They live in `audio.*` (controller settings/defaults.ts, all off by default)
// and, like the stem cache, the form keeps them under `transitions` and the
// section's save posts them back to `audio` (save-payload.ts
// dangerSavePayload, form-diff.ts FORM_KEY_ALIASES).
//
// What a flip does, from the controller (keep the copy in step with it):
// - barsOnMainSegment (music/grid-policy.ts main-segment case, read through
//   grid-policy-options.ts, updated on every settings save): off refuses the
//   structures it let in at once (`barsRevoked`); on trusts nothing new until
//   `npm run grid-apply` writes the bars and the structure facet measures them.
// - barsFromKicks (music/bar-phase-policy.ts, the kick case): off ignores the
//   stored verdicts at once; on needs the analyzer image with kick masks and
//   the grid-apply / analyze --facets structure passes (docs/internals/music.md).
// - percussionPhaseStored (music/percussion-phase-policy.ts): read by the
//   queue when it plans a Hot Mix seam, so it applies from the next seam; it
//   only has values for tracks `npm run perc-phase` measured.

import type { ReactNode } from 'react';
import { Label } from '../../ui/label';
import { fieldAria } from '../../../lib/form';
import { Card, Seg } from '../ui';
import type { FormState, FormUpdater } from './shared';

export type BeatGridSwitch = 'barsOnMainSegment' | 'barsFromKicks' | 'percussionPhaseStored';

export const BEAT_GRID_FIELDS: readonly { id: BeatGridSwitch; label: string; hint: ReactNode }[] = [
  {
    id: 'barsOnMainSegment',
    label: 'Bars from the steady main section',
    hint: (
      <>
        Trusts a track&rsquo;s bar lines when its main section holds a clean, steady beat, even if
        breakdowns or stray hits pull its overall beat score down, so more tracks can take a
        phrase mix. Off by default. After switching it on, run <code>npm run grid-apply</code>,
        then <code>npm run analyze -- --facets structure</code>; nothing changes on air before
        that. Switching it off stops using those bars at once; <code>npm run grid-apply</code> then
        puts the earlier ones back.
      </>
    ),
  },
  {
    id: 'barsFromKicks',
    label: 'Find beat 1 from the kick drum',
    hint: (
      <>
        For tracks with a clean beat but an unclear first beat of the bar, places the bar line
        where the kick drum comes back after a break, and leaves the bars untrusted when the
        kicks don&rsquo;t agree. Off by default. An older analyzer image decides only some of these
        tracks. After switching
        it on, run <code>npm run grid-apply</code> and{' '}
        <code>npm run analyze -- --facets structure</code> in turn, twice each, then{' '}
        <code>npm run grid-apply</code> once more. Switching it off goes back to the
        analyzer&rsquo;s own bar lines at once; <code>npm run grid-apply</code> then tidies the
        stored bars.
      </>
    ),
  },
  {
    id: 'percussionPhaseStored',
    label: 'Stored drum timing at seams',
    hint: (
      <>
        When the live check at a seam can&rsquo;t tell where the drums sit against the beat, uses
        each track&rsquo;s stored measurement instead and nudges the incoming track by 5&ndash;45&nbsp;ms.
        Hot Mix shows only, and only tracks measured by <code>npm run perc-phase</code>. Off by
        default; takes effect from the next seam planned.
      </>
    ),
  },
];

/** The form with one switch set: what the card's Seg writes. */
export function withBeatGridSwitch(form: FormState, id: BeatGridSwitch, on: boolean): FormState {
  return { ...form, transitions: { ...form.transitions, [id]: on } };
}

export function BeatGridCard({ form, setForm }: { form: FormState; setForm: FormUpdater }) {
  return (
    <Card title="Beat grid & seam alignment" sub="bar lines and drum timing for Hot Mix seams">
      <div className="field-hint">
        Which bar lines and drum timings a Hot Mix show trusts when it beat-matches two tracks.
        Switching one off applies at once. The two bar switches reach the air only after the
        commands named under them have run. Applies live; no mixer restart.
      </div>
      <div className="grid gap-3">
        {BEAT_GRID_FIELDS.map(({ id, label, hint }) => {
          const aria = fieldAria(`beat-grid-${id}`, undefined, { hasDescription: true });
          return (
            <div className="field" key={id}>
              <Label {...aria.labelledByProps}>{label}</Label>
              <div className="flex items-center gap-2">
                <Seg
                  {...aria.groupProps}
                  options={[
                    { id: 'on', label: 'On' },
                    { id: 'off', label: 'Off' },
                  ]}
                  value={form.transitions[id] ? 'on' : 'off'}
                  onChange={v => setForm(f => withBeatGridSwitch(f, id, v === 'on'))}
                />
              </div>
              <div {...aria.descriptionProps} className="field-hint">{hint}</div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
