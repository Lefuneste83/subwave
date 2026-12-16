'use client';

// Settings → Beat grids → "Playback": the four station-wide switches behind
// a Hot Mix seam's bar lines and drum timing (moved off Broadcast & mixer with
// the Beat grids page, BeatGridsSection.tsx). They live in `audio.*`
// (controller settings/defaults.ts, all off by default) and, like the stem
// cache, the form keeps them under `transitions` and the page's save posts
// them back to `audio` (save-payload.ts beatGridsSavePayload, form-diff.ts
// FORM_KEY_ALIASES).
//
// What a flip does, from the controller (keep the copy in step with it):
// - barsOnMainSegment (music/grid-policy.ts main-segment case, read through
//   grid-policy-options.ts, updated on every settings save): off refuses the
//   structures it let in at once (`barsRevoked`); on trusts nothing new until
//   `npm run grid-apply` writes the bars and the structure facet measures them.
// - barsFromKicks (music/bar-phase-policy.ts, the kick case): off ignores the
//   stored verdicts at once; on needs the analyzer image with kick masks and
//   the grid-apply / analyze --facets structure passes (docs/internals/music.md).
// - beatThisTempo (music/beat-this-tempo-policy.ts): the tempo alone of a
//   held grid; nothing changes until `npm run grid-apply` writes it, and off
//   then writes the head's tempo back.
// - unknownTempoTiming (music/timing-tempo-policy.ts): read at air time, so a
//   flip applies at once with no grid-apply.
// - percussionPhaseStored (music/percussion-phase-policy.ts): read by the
//   queue when it plans a Hot Mix seam, so it applies from the next seam; it
//   only has values for tracks `npm run perc-phase` measured.
// - wholeTrackGridShadow (fork I45, controller music/whole-grid-shadow.ts):
//   prepares whole-track grids and logs each Hot Mix seam planned again on
//   them; nothing airs from it.

import type { ReactNode } from 'react';
import { Label } from '../../ui/label';
import { fieldAria } from '../../../lib/form';
import { Card, Seg } from '../ui';
import type { FormState, FormUpdater } from './shared';

export type BeatGridSwitch = 'barsOnMainSegment' | 'barsFromKicks' | 'beatThisTempo' | 'unknownTempoTiming' | 'percussionPhaseStored' | 'wholeTrackGridShadow';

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
    id: 'beatThisTempo',
    label: 'Tempo from the whole track',
    hint: (
      <>
        For a track whose beat grid is not trusted for its bars, takes the tempo the beat grid
        measured over the whole track instead of the one read from its first 40 seconds, when the
        two agree within 10&nbsp;% or the first is double the grid&rsquo;s. Only the tempo changes:
        the track&rsquo;s beats and bars stay as they are, and Hot Mix still leaves it out. Off by
        default. After switching it on or off, run <code>npm run grid-apply</code>; nothing changes
        before that.
      </>
    ),
  },
  {
    id: 'unknownTempoTiming',
    label: 'Unknown tempo for untrusted tracks',
    hint: (
      <>
        For a track whose tempo nothing confirms (the beat grid found no steady pulse, or measured
        a tempo unrelated to the one read from its first 40 seconds), on-air timing treats the
        tempo as unknown: crossfades keep their time-based length instead of snapping to bars,
        effects use their fixed timing, no stem blend, and the seam is judged on the key alone.
        The shown tempo, search and picks are unchanged. Off by default; applies at once.
      </>
    ),
  },
  {
    id: 'percussionPhaseStored',
    label: 'Line up the drums from stored measurements',
    hint: (
      <>
        On Hot Mix shows, the station nudges the incoming track by a few milliseconds so both
        tracks&rsquo; hi-hats and snares hit together. Today it can only do this when it manages to
        measure the drums during the transition, and it gives up on roughly one transition in six,
        which then airs slightly flammed (a faint &ldquo;double beat&rdquo;). With this on, those
        transitions use a measurement taken in advance for each track instead (a nudge of
        5&ndash;45&nbsp;ms); transitions it already handles are never changed. Needs{' '}
        <code>npm run perc-phase</code> to have measured the tracks. Off by default; takes effect
        from the next transition.
      </>
    ),
  },
  {
    id: 'wholeTrackGridShadow',
    label: 'Compare transitions on whole-track grids (test)',
    hint: (
      <>
        Prepares whole-track beat grids (the Backfill below, and the Beat This model the analyzer
        has) and, on every Hot Mix transition, plans it a second time on them and logs how the two
        plans differ (<code>hotMix.shadowSeam</code> in the event log). Nothing on air changes:
        transitions still use today&rsquo;s grids. Off by default; switching it off stops it at once.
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
    <Card title="Playback" sub="bar lines and drum timing for Hot Mix seams">
      <div className="field-hint">
        Which bar lines and drum timings a Hot Mix show trusts when it beat-matches two tracks.
        Switching one off applies at once. The two bar switches reach the air only after the
        commands named under them have run. Applies live; no mixer restart. Hot Mix itself, Phrase
        mix and Phrase-ready picks are set per show, in the show editor.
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
