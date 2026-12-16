'use client';

// Settings → Beat grids: the station-wide side of Hot Mix's beat grids, on one
// page like Stems. In order: the four audio.* switches (Playback,
// BeatGridCard, moved here from Broadcast & mixer), how many tracks can take
// each Hot Mix transition (readiness, the former Library Transitions tab,
// passed in as `readinessCard` so this section still renders without a query
// client), then a Documentation disclosure, closed by default (the section's
// Advanced disclosure under another name; registry.ts ADVANCED_CARDS lets a
// search open it), holding what a grid is and how to run the passes (no
// controls) and what measures them (Scanning, no station-wide control: the
// passes follow the shows, and the model is the analyzer's ANALYZE_GRID_MODEL).
//
// The page's save posts exactly those five switches (save-payload.ts
// beatGridsSavePayload); Stems posts its own audio.* keys and Broadcast &
// mixer none, so no save commits or marks clean another page's edit. Per-show
// Hot Mix fields (hotMix.phraseMix, preferPhraseReady, phraseBars) stay in the
// show editor; the copy only says where they are.
//
// Keep the copy in step with docs/internals/music.md (the beat grid, the
// structure, Hot Mix) and the CLI headers (grid-apply-cli.ts,
// percussion-phase-cli.ts).

import type { ReactNode } from 'react';
import { Card } from '../ui';
import { BeatGridCard, BEAT_GRID_FIELDS } from './BeatGridCard';
import { beatGridsSavePayload } from './save-payload';
import { BEAT_GRID_FORM_KEYS } from './registry';
import { Advanced } from './section-chrome';
import { SectionHeader, SaveBar, type FormState, type FormUpdater, type SaveSettings, type SettingsFieldErrors } from './shared';

function Terms({ items }: { items: readonly { term: ReactNode; text: ReactNode }[] }) {
  return (
    <dl className="grid gap-2">
      {items.map((it, i) => (
        <div key={i} className="grid gap-0.5">
          <dt className="text-[13px] font-bold">{it.term}</dt>
          <dd className="field-hint m-0">{it.text}</dd>
        </div>
      ))}
    </dl>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="text-[11px] font-bold tracking-[0.16em] uppercase">{children}</h3>;
}

export function BeatGridDocCard() {
  return (
    <Card title="How beat grids work" sub="what is measured, what Hot Mix does with it, what to run">
      <div className="grid gap-4">
        <div className="grid gap-2">
          <Heading>What is measured</Heading>
          <Terms
            items={[
              {
                term: 'Beat grid',
                text: (
                  <>
                    Where every beat of a track falls, and its tempo, measured over the whole track by
                    the analyzer&rsquo;s Beat This! model. One grid per track, stored in the library.
                  </>
                ),
              },
              {
                term: 'Bar line',
                text: (
                  <>
                    The first beat of each bar (beat 1). Phrases of 8 or 16 bars are counted from it, so
                    a bar line two beats off puts a phrase mix two beats off. The station uses a
                    grid&rsquo;s tempo when most beats sit on it and the tempo holds steady, and its bar
                    lines only when the model&rsquo;s beat 1s agree, or a clear drop settles which beat
                    is 1. Otherwise the bars are held: the track can still be beat-matched, but not
                    placed on its phrases.
                  </>
                ),
              },
              {
                term: 'Structure',
                text: (
                  <>
                    Measured bar by bar on trusted bar lines: kick, bass, mids and highs. It gives each
                    track&rsquo;s full sections, its first big kick and its last big kick.
                  </>
                ),
              },
              {
                term: 'Phrase-ready',
                text: (
                  <>
                    A track with a structure measured on its current grid, a full section, and an intro
                    or ending the phrase mix can use. A phrase mix needs both tracks phrase-ready; one
                    unmeasured track costs the seam into it and the seam out of it.
                  </>
                ),
              },
            ]}
          />
        </div>

        <div className="grid gap-2">
          <Heading>What a Hot Mix show airs</Heading>
          <Terms
            items={[
              {
                term: 'Hot Mix · Phrase',
                text: (
                  <>
                    Beat-matched and placed on the phrases: the old track leaves after its last big kick,
                    and the new one&rsquo;s first big kick lands as the old one is cut. Needs both tracks
                    phrase-ready and the show&rsquo;s Phrase mix on.
                  </>
                ),
              },
              {
                term: 'Hot Mix · Beat',
                text: (
                  <>
                    Beat-matched on the two grids, the bass swapped on a downbeat, but where the blend
                    falls in each track is searched, not placed on the phrases. Needs a trusted tempo on
                    both tracks.
                  </>
                ),
              },
              {
                term: 'Hot Mix · Safe',
                text: (
                  <>
                    The two tracks could not be beat-matched (tempos too far apart, no trusted grid): the
                    old track&rsquo;s bass is cut on a bar line and the new one starts at full on its
                    downbeat, so two unsynced kicks never overlap.
                  </>
                ),
              },
              {
                term: 'Hot Mix · Crossfade',
                text: <>Nothing better was possible: a plain crossfade.</>,
              },
            ]}
          />
          <div className="field-hint">
            Hot Mix itself, the phrase length, Phrase mix and Phrase-ready picks are set per show, in
            the show editor (Shows). Hot Mix seams also need Pair-aware transitions on (Settings &rarr;
            Stems, on by default).
          </div>
        </div>

        <div className="grid gap-2">
          <Heading>What to run, in order</Heading>
          <div className="field-hint">
            In the controller container, for example{' '}
            <code>docker exec subwave-controller npm run grid-apply</code>.
          </div>
          <ol className="field-hint m-0 grid list-decimal gap-1 pl-5">
            <li>
              Measure. A tagging run (Library &rarr; Start tagging, or the schedule) measures grids, then
              structures, while a show has Hot Mix on. By hand:{' '}
              <code>npm run analyze -- --facets grid</code>, then{' '}
              <code>npm run analyze -- --facets structure</code>.
            </li>
            <li>
              After switching on <em>Bars from the steady main section</em>:{' '}
              <code>npm run grid-apply</code>, then <code>npm run analyze -- --facets structure</code>.
            </li>
            <li>
              After switching on <em>Find beat 1 from the kick drum</em>: <code>npm run grid-apply</code>{' '}
              and <code>npm run analyze -- --facets structure</code> in turn, twice each, then{' '}
              <code>npm run grid-apply</code> once more.
            </li>
            <li>
              Once structures are measured: <code>npm run perc-phase</code> measures the drum timing of
              each phrase-ready track (CPU only, a second or two a track), then switch on{' '}
              <em>Line up the drums from stored measurements</em>. Run it again after new tracks become
              phrase-ready; tracks already measured are skipped.
            </li>
          </ol>
          <div className="field-hint">
            <code>grid-apply</code> and <code>perc-phase</code> both take <code>--dry-run</code> (count
            what a run would do, write nothing), <code>--ids &lt;file&gt;</code> (only the track ids
            listed, one per line) and <code>--report &lt;csv&gt;</code> (one row per track).{' '}
            <code>npm run grid-report</code> reports what the grids change without writing anything.
          </div>
        </div>

        <div className="grid gap-2">
          <Heading>Where to see the effect</Heading>
          <Terms
            items={[
              {
                term: 'Library, tagging',
                text: <>The Beat grid and Track structure rows: how many tracks are measured and how many are due.</>,
              },
              {
                term: 'Hot Mix transitions (the card at the top)',
                text: (
                  <>
                    How many tracks can take a phrase mix, a beat mix or only the safe transition, for the
                    whole library and per Hot Mix show, and why the others cannot.
                  </>
                ),
              },
              {
                term: 'Library → History',
                text: (
                  <>
                    Each Hot Mix seam&rsquo;s label (Phrase, Beat, Safe, Crossfade) and, short of a phrase
                    mix, why: Bars unsure, No structure, Short intro, Tempo gap and the like.
                  </>
                ),
              },
              {
                term: 'Booth log',
                text: (
                  <>
                    One line per seam, for example{' '}
                    <code>Hot Mix: phrase mix not used for &ldquo;A&rdquo; &rarr; &ldquo;B&rdquo; (why)</code>,
                    and <code>phase source stored</code>, <code>live</code> or <code>none</code> for the
                    drum timing.
                  </>
                ),
              },
            ]}
          />
        </div>

        <div className="grid gap-2">
          <Heading>Rolling back</Heading>
          <div className="field-hint">
            Switching any of the five switches off applies at once. After a bar or tempo switch goes off,{' '}
            <code>npm run grid-apply</code> writes the earlier bars or tempo back; what was measured under it is
            kept, unused, and read again if the switch comes back on. The drum timing needs nothing more.{' '}
            <code>npm run grid-apply -- --revert</code> puts the basic analysis&rsquo;s own tempo and bars
            back on every track a grid was written over, until the next <code>npm run grid-apply</code>.
          </div>
        </div>
      </div>
    </Card>
  );
}

export function BeatGridScanningCard() {
  return (
    <Card title="Scanning" sub="what measures the grids and structures">
      <div className="grid gap-3">
        <div className="field-hint">
          There is no station-wide switch for scanning: it follows the shows.
        </div>
        <Terms
          items={[
            {
              term: 'When',
              text: (
                <>
                  A tagging run measures beat grids, then structures, only while at least one show has Hot
                  Mix on, the tracks it has just analysed first. With no Hot Mix show neither is measured.
                  <code> npm run analyze -- --facets grid</code> or <code>structure</code> measures them at
                  any time.
                </>
              ),
            },
            {
              term: 'What it needs',
              text: (
                <>
                  Beat grids need the heavy analyzer image built with <code>WITH_BEAT_GRID=1</code>; the
                  structure needs a current analyzer image. The Library page says when the analyzer
                  cannot measure one of them.
                </>
              ),
            },
            {
              term: 'Model',
              text: (
                <>
                  The analyzer runs Beat This!&rsquo;s <code>final0</code> model on a GPU and{' '}
                  <code>small0</code> on a CPU (smaller and faster, as accurate on the station&rsquo;s
                  benchmark). The analyzer&rsquo;s <code>ANALYZE_GRID_MODEL</code> environment variable
                  picks another; it is not a setting on this page.
                </>
              ),
            },
          ]}
        />
      </div>
    </Card>
  );
}

export interface BeatGridsSectionProps {
  form: FormState;
  setForm: FormUpdater;
  busy: boolean;
  saveSettings: SaveSettings;
  fieldErrors: SettingsFieldErrors;
  /** The saved switches, for the header (never the unsaved form). */
  saved?: Partial<Record<(typeof BEAT_GRID_FIELDS)[number]['id'], boolean>>;
  /** The Hot Mix readiness card (BeatGridReadinessCard), after the switches. */
  readinessCard?: ReactNode;
}

export function BeatGridsSection({ form, setForm, busy, saveSettings, fieldErrors, saved, readinessCard }: BeatGridsSectionProps) {
  const on = BEAT_GRID_FIELDS.filter(f => saved?.[f.id] === true).length;
  return (
    <>
      <SectionHeader
        eyebrow="beat grids"
        title="Bar lines and drum timing for Hot Mix."
        sub="How the station finds each track's beats and bars, what measures them, and which of them a Hot Mix seam trusts. Everything here applies live; no mixer restart."
        metrics={[
          { n: `${on} of ${BEAT_GRID_FIELDS.length}`, l: 'switches on', accent: on > 0 },
        ]}
      />
      {/* The switches first, then the readiness counts; the reading matter
          folds away, closed by default (operator, 12 Dec). */}
      <BeatGridCard form={form} setForm={setForm} />
      {readinessCard}
      <Advanced label="Documentation" note="how beat grids work, and what scans them">
        <BeatGridDocCard />
        <BeatGridScanningCard />
      </Advanced>
      <SaveBar
        note="The beat-grid switches apply live: switching one off at once, the bar switches on after the commands under them."
        busy={busy}
        onSave={() => { void saveSettings(beatGridsSavePayload(form).patch); }}
        saveLabel="Save beat grids"
        errors={fieldErrors}
        ownedKeys={BEAT_GRID_FORM_KEYS}
      />
    </>
  );
}
