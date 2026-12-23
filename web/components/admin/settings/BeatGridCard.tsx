'use client';

// Settings → Beat grids → "Playback": the station-wide switches over
// the library's tempos and bar lines and Hot Mix's whole-track grids (moved off Broadcast & mixer with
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
// - wholeTrackGridShadow (controller music/whole-beat-grid.ts
//   hotMixGridsEnabled): prepares whole-track grids and lets Hot Mix read
//   them, while ordinary transitions keep their timing.
// Hot Mix reads only whole-track grids and always applies its own bar rules,
// so the first two switches no longer reach a Hot Mix seam. The station's
// percussionPhaseStored, hotMixTrustedBarsOnly and hotMixFourBeatBarsOnly do
// nothing here and are not shown; the controller keeps their stored values.

import type { ReactNode } from 'react';
import { Label } from '../../ui/label';
import { fieldAria } from '../../../lib/form';
import { Card, Seg } from '../ui';
import type { FormState, FormUpdater } from './shared';

export type BeatGridSwitch = 'barsOnMainSegment' | 'barsFromKicks' | 'beatThisTempo' | 'unknownTempoTiming' | 'wholeTrackGridShadow';

export const BEAT_GRID_FIELDS: readonly { id: BeatGridSwitch; label: string; hint: ReactNode }[] = [
  {
    id: 'barsOnMainSegment',
    label: 'Bars from the steady main section',
    hint: (
      <>
        Trusts a track&rsquo;s bar lines when its main section holds a clean, steady beat, even if
        breakdowns or stray hits pull its overall beat score down. This is for the track&rsquo;s
        stored bars; Hot Mix always applies this rule to its own whole-track grids. Off by default. After switching it on, run <code>npm run grid-apply</code>,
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
        kicks don&rsquo;t agree. This is for the track&rsquo;s stored bars; Hot Mix always applies this
        rule to its own whole-track grids. Off by default. An older analyzer image decides only some of these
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
        the track&rsquo;s beats and bars stay as they are, and Hot Mix judges its own whole-track grid. Off by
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
    id: 'wholeTrackGridShadow',
    label: 'Whole-track grids for Hot Mix',
    hint: (
      <>
        Prepares whole-track beat grids and lets Hot Mix shows mix on them. Other transitions keep
        their timing; turn on Beat This whole-track grids in Library tagger settings to time those too.
        With both off, Hot Mix trusts no tempo: it picks nothing by tempo and airs only safe
        transitions. Off by default; applies at once.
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
    <Card title="Playback" sub="tempos, bar lines and Hot Mix grids">
      <div className="field-hint mb-4">
        Which tempos and bar lines the library stores, and whether Hot Mix has grids to mix on. The
        bar and tempo switches reach the library only after the commands named under them have run.
        Applies live; no mixer restart. Hot Mix itself, Phrase mix and Phrase-ready picks are set per
        show, in the show editor.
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
