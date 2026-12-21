// Settings → Beat grids (BeatGridsSection): the Playback card (BeatGridCard)
// with the six audio.* beat-grid switches, moved off Broadcast & mixer, the
// Hot Mix readiness card, and the documentation and Scanning cards inside a
// Documentation disclosure. Rendered to static markup,
// because web has no DOM harness; the toggle is driven through the same
// updater the Seg calls, then through each page's save payload.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BEAT_GRID_FIELDS, BeatGridCard, withBeatGridSwitch } from './BeatGridCard';
import { BeatGridsSection } from './BeatGridsSection';
import TransitionsView from '../library/TransitionsView';
import BeatGridReadinessCard from './BeatGridReadinessCard';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TABS } from '../library/types';
import { settingsForm } from './form-state';
import { beatGridsSavePayload, dangerSavePayload, stemsSavePayload } from './save-payload';
import { dirtyPaths, ownsErrorPath } from './form-diff';
import { rebaselineSavedPatch } from './form-reconciliation';
import { BEAT_GRID_FORM_KEYS, SECTIONS, SETTINGS_INDEX, isAdvancedCard, sectionById } from './registry';
import { cardAnchor } from '../ui';
import { SectionChromeProvider } from './section-chrome';
import type { FormState } from './shared';

const IDS = ['barsOnMainSegment', 'barsFromKicks', 'beatThisTempo', 'unknownTempoTiming', 'percussionPhaseStored', 'wholeTrackGridShadow'] as const;

function render(form: FormState): string {
  return renderToStaticMarkup(createElement(BeatGridCard, { form, setForm: () => {} }));
}

function renderPage(form: FormState, saved?: Partial<Record<(typeof IDS)[number], boolean>>): string {
  return renderToStaticMarkup(createElement(BeatGridsSection, {
    form, setForm: () => {}, busy: false, saveSettings: async () => true, fieldErrors: {}, saved,
    // The page passes BeatGridReadinessCard (it reads through the query
    // client); the view it renders, before its first count, stands in here.
    readinessCard: createElement(TransitionsView, { readiness: null }),
  }));
}

// The pressed segment of the toggle group labelled by one switch's label.
function stateOf(html: string, id: string): 'on' | 'off' {
  const group = html.match(new RegExp(`<div[^>]*aria-labelledby="beat-grid-${id}-label"[^>]*>(.*?)</div>`));
  assert.ok(group, `no toggle group for ${id}`);
  const body = group[1] ?? '';
  const on = body.match(/<button[^>]*data-state="on"[^>]*>([^<]*)</);
  assert.ok(on, `no pressed segment for ${id}`);
  return (on[1] ?? '').trim().toLowerCase() as 'on' | 'off';
}

test('hydration: only a stored true is on, absent and malformed are off', () => {
  const absent = settingsForm({});
  for (const id of IDS) assert.equal(absent.transitions[id], false, id);
  const junk = settingsForm({ audio: { barsOnMainSegment: 'yes', barsFromKicks: 1, percussionPhaseStored: null } as never });
  for (const id of IDS) assert.equal(junk.transitions[id], false, id);
  const prod = settingsForm({ audio: { barsOnMainSegment: true, barsFromKicks: true, percussionPhaseStored: false } });
  assert.equal(prod.transitions.barsOnMainSegment, true);
  assert.equal(prod.transitions.barsFromKicks, true);
  assert.equal(prod.transitions.percussionPhaseStored, false);
});

test('the Playback card renders the six switches, each reflecting the saved value, with its help', () => {
  const html = render(settingsForm({ audio: { barsOnMainSegment: true, barsFromKicks: true, percussionPhaseStored: false } }));
  assert.match(html, /data-card="playback"/);
  assert.deepEqual(BEAT_GRID_FIELDS.map(f => f.id), [...IDS]);
  for (const { id, label } of BEAT_GRID_FIELDS) {
    assert.ok(html.includes(`id="beat-grid-${id}-label"`), `${id}: label id`);
    assert.ok(html.includes(label), `${id}: label text`);
    assert.ok(html.includes(`id="beat-grid-${id}-description"`), `${id}: help text`);
    assert.ok(html.includes(`aria-describedby="beat-grid-${id}-description"`), `${id}: described by its help`);
  }
  assert.equal(stateOf(html, 'barsOnMainSegment'), 'on');
  assert.equal(stateOf(html, 'barsFromKicks'), 'on');
  assert.equal(stateOf(html, 'percussionPhaseStored'), 'off');
  const off = render(settingsForm({}));
  for (const id of IDS) assert.equal(stateOf(off, id), 'off', id);
  // The operator-approved label and the caveats: the commands, Hot Mix, the default.
  assert.ok(html.includes('Line up the drums from stored measurements'));
  assert.match(html, /npm run grid-apply/);
  assert.match(html, /npm run analyze -- --facets structure/);
  assert.match(html, /npm run perc-phase/);
  assert.match(html, /On Hot Mix shows/);
  assert.equal((html.match(/Off by default/g) ?? []).length, 6);
});

test('the Beat grids page: Playback, Hot Mix readiness, then the Documentation disclosure, each switch from the form', () => {
  const form = settingsForm({ audio: { barsOnMainSegment: false, barsFromKicks: true, percussionPhaseStored: true } });
  const html = renderPage(form, { barsFromKicks: true, percussionPhaseStored: true });
  const order = ['playback', 'hot-mix-transitions', 'how-beat-grids-work', 'scanning'].map(a => html.indexOf(`data-card="${a}"`));
  for (const i of order) assert.ok(i >= 0, 'every card renders');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'cards in order');
  assert.equal(stateOf(html, 'barsOnMainSegment'), 'off');
  assert.equal(stateOf(html, 'barsFromKicks'), 'on');
  assert.equal(stateOf(html, 'percussionPhaseStored'), 'on');
  // The header counts the SAVED switches.
  assert.match(html, /2 of 6/);
  assert.match(renderPage(form, {}), /0 of 6/);
  // The documentation names what the operator needs, in plain words.
  const doc = html.slice(order[2], order[3]);
  for (const words of [
    'Bar line', 'Phrase-ready', 'Hot Mix · Phrase', 'Hot Mix · Beat', 'Hot Mix · Safe',
    'npm run grid-apply', 'npm run analyze -- --facets grid', 'npm run analyze -- --facets structure',
    'npm run perc-phase', '--dry-run', '--ids &lt;file&gt;', '--report &lt;csv&gt;',
    'Hot Mix transitions (the card at the top)', 'Library → History', 'npm run grid-apply -- --revert', 'Pair-aware transitions',
  ]) assert.ok(doc.includes(words), `doc: ${words}`);
  // Scanning says there is no switch, and where the model comes from.
  const scan = html.slice(order[3]);
  for (const words of ['no station-wide switch', 'ANALYZE_GRID_MODEL', 'small0', 'final0', 'WITH_BEAT_GRID=1']) {
    assert.ok(scan.includes(words), `scanning: ${words}`);
  }
  // The reading matter sits in a disclosure named Documentation, after the cards with controls.
  const docRow = html.indexOf('>Documentation<');
  assert.ok(docRow > order[1]! && docRow < order[2]!, 'Documentation row before the doc cards');
  assert.equal(isAdvancedCard('beatgrids', 'how-beat-grids-work'), true, 'a search opens it');
  assert.equal(isAdvancedCard('beatgrids', 'scanning'), true);
  assert.equal(isAdvancedCard('beatgrids', 'playback'), false);
  // One control per switch on the whole page.
  for (const id of IDS) assert.equal(html.split(`id="beat-grid-${id}-label"`).length - 1, 1, id);
});

test('in the Settings panel the Documentation disclosure starts closed, the switches and counts showing', () => {
  const form = settingsForm({});
  const closed = renderToStaticMarkup(createElement(SectionChromeProvider, {
    value: { saveSlot: null, reportDirty: () => {}, advOpen: false, setAdvOpen: () => {} },
  }, createElement(BeatGridsSection, {
    form, setForm: () => {}, busy: false, saveSettings: async () => true, fieldErrors: {},
    readinessCard: createElement(TransitionsView, { readiness: null }),
  })));
  assert.match(closed, /data-card="playback"/);
  assert.match(closed, /data-card="hot-mix-transitions"/);
  assert.match(closed, />Documentation</);
  assert.match(closed, /aria-expanded="false"/);
  assert.doesNotMatch(closed, /data-card="how-beat-grids-work"/);
  assert.doesNotMatch(closed, /data-card="scanning"/);
});

test('a toggle dirties Beat grids only, and its save posts exactly the six switches under audio', () => {
  const baseline = settingsForm({ audio: { barsOnMainSegment: true, barsFromKicks: true, stemCache: true, stemCacheGb: 20 } });
  const grids = sectionById('beatgrids')!.formKeys;
  const broadcast = sectionById('broadcast')!.formKeys;
  const stems = sectionById('stems')!.formKeys;
  const form = withBeatGridSwitch(baseline, 'percussionPhaseStored', true);
  assert.deepEqual(dirtyPaths(form, baseline, grids), ['transitions.percussionPhaseStored']);
  assert.deepEqual(dirtyPaths(form, baseline, broadcast), []);
  assert.deepEqual(dirtyPaths(form, baseline, stems), []);
  const { patch, fieldErrors } = beatGridsSavePayload(form);
  assert.deepEqual(patch, { audio: { barsOnMainSegment: true, barsFromKicks: true, beatThisTempo: false, unknownTempoTiming: false, percussionPhaseStored: true, wholeTrackGridShadow: false } });
  assert.deepEqual(fieldErrors, {});
  // Switching one off posts false (the controller's patch registry takes a boolean).
  assert.equal(beatGridsSavePayload(withBeatGridSwitch(baseline, 'barsFromKicks', false)).patch.audio.barsFromKicks, false);
  // Neither other page's save carries them: Broadcast & mixer posts no audio
  // at all, Stems only its own keys (the cache pair, and since #2598 the
  // pick-time Beat Grid device).
  assert.equal('audio' in dangerSavePayload(form).patch, false);
  assert.deepEqual(Object.keys(stemsSavePayload(form).patch.audio).sort(), ['beatGridPickTimeDevice', 'stemCache', 'stemCacheGb']);
  // After the save the baseline adopts the switch, so the page is clean again
  // and an unsaved Stems edit beside it stays unsaved.
  const withStemEdit: FormState = { ...form, transitions: { ...form.transitions, stemCacheGb: '30' } };
  const saved = rebaselineSavedPatch(baseline, withStemEdit, beatGridsSavePayload(withStemEdit).patch);
  assert.equal(saved.transitions.percussionPhaseStored, true);
  assert.deepEqual(dirtyPaths(withStemEdit, saved, grids), []);
  assert.deepEqual(dirtyPaths(withStemEdit, saved, stems), ['transitions.stemCacheGb']);
});

test('their server errors route to the Beat grids save bar, never Broadcast or Stems', () => {
  assert.deepEqual([...sectionById('beatgrids')!.formKeys], [...BEAT_GRID_FORM_KEYS]);
  for (const id of IDS) {
    assert.equal(ownsErrorPath(sectionById('beatgrids')!.formKeys, `audio.${id}`), true, id);
    assert.equal(ownsErrorPath(sectionById('broadcast')!.formKeys, `audio.${id}`), false, id);
    assert.equal(ownsErrorPath(sectionById('stems')!.formKeys, `audio.${id}`), false, id);
  }
  for (const key of BEAT_GRID_FORM_KEYS) {
    const owners = SECTIONS.filter(s => (s.formKeys as readonly string[]).includes(key)).map(s => s.id);
    assert.deepEqual(owners, ['beatgrids'], key);
  }
});

test('the page sits beside Stems with its own icon, and search finds each switch there', () => {
  const ids = SECTIONS.map(s => s.id as string);
  assert.equal(ids.indexOf('beatgrids'), ids.indexOf('stems') + 1);
  const spec = sectionById('beatgrids')!;
  assert.equal(spec.group, 'operations');
  assert.equal(spec.label, 'Beat grids');
  assert.equal(SECTIONS.filter(s => s.icon === spec.icon).length, 1, 'icon used by one section');
  const playback = SETTINGS_INDEX.filter(e => e.card === 'Playback');
  assert.deepEqual(playback.map(e => e.label), BEAT_GRID_FIELDS.map(f => f.label));
  for (const e of playback) assert.equal(e.section, 'beatgrids');
  assert.equal(SETTINGS_INDEX.some(e => e.card === 'Beat grid & seam alignment'), false, 'old card gone');
  for (const label of BEAT_GRID_FIELDS.map(f => f.label)) {
    assert.deepEqual(SETTINGS_INDEX.filter(e => e.label === label).map(e => e.section), ['beatgrids'], label);
  }
  // Each search entry's card is one the page renders.
  const html = renderPage(settingsForm({}));
  for (const e of SETTINGS_INDEX.filter(x => x.section === 'beatgrids')) {
    assert.ok(html.includes(`data-card="${cardAnchor(e.card)}"`), e.card);
  }
  const find = (q: string) => SETTINGS_INDEX.filter(e => `${e.label} ${e.card} ${e.keywords ?? ''}`.toLowerCase().includes(q));
  // Upstream's whole-track Beat This grids (#2496) keep their own card on the
  // Library page, which a 'beat this' search finds too; nothing else may.
  const upstreamWholeTrack = (e: { section: string; card: string }) => e.section === 'library' && e.card === 'Whole-track grids (Beat This)';
  for (const q of ['perc-phase', 'grid-apply', 'beat this', 'phrase ready']) {
    assert.ok(find(q).some(e => e.section === 'beatgrids') && find(q).every(e => e.section === 'beatgrids' || upstreamWholeTrack(e)), q);
  }
});

test('Hot Mix readiness lives on the Beat grids page, no longer as a Library tab', () => {
  assert.equal((TABS as readonly string[]).includes('transitions'), false, 'the Library has no Transitions tab');
  const entry = SETTINGS_INDEX.find(e => e.label === 'Hot Mix transitions');
  assert.ok(entry, 'settings search finds it');
  assert.equal(entry.section, 'beatgrids');
  assert.equal(cardAnchor(entry.card), 'hot-mix-transitions');
});

test('the readiness card renders on the Settings page, outside the Library page\'s provider', () => {
  // The Settings page has a query client but no <LibraryProvider>: a read bound
  // to the Library's context threw "useLibrary must be used inside <LibraryProvider>".
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const adminFetch = async () => new Response('{}', { status: 200 });
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(BeatGridReadinessCard, { adminFetch, enabled: false })));
  assert.match(html, /data-card="hot-mix-transitions"/);
});
