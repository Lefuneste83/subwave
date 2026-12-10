// Settings → Broadcast & mixer → "Beat grid & seam alignment" (BeatGridCard):
// the three audio.* beat-grid switches. Rendered to static markup, because web
// has no DOM harness; the toggle is driven through the same updater the Seg
// calls, then through the section's save payload.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BEAT_GRID_FIELDS, BeatGridCard, withBeatGridSwitch } from './BeatGridCard';
import { settingsForm } from './form-state';
import { dangerSavePayload, stemsSavePayload } from './save-payload';
import { dirtyPaths, ownsErrorPath } from './form-diff';
import { rebaselineSavedPatch } from './form-reconciliation';
import { BEAT_GRID_FORM_KEYS, SETTINGS_INDEX, sectionById } from './registry';
import type { FormState } from './shared';

const IDS = ['barsOnMainSegment', 'barsFromKicks', 'percussionPhaseStored'] as const;

function render(form: FormState): string {
  return renderToStaticMarkup(createElement(BeatGridCard, { form, setForm: () => {} }));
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

test('the card renders the three switches, each reflecting the saved value, with its help', () => {
  const html = render(settingsForm({ audio: { barsOnMainSegment: true, barsFromKicks: true, percussionPhaseStored: false } }));
  assert.match(html, /data-card="beat-grid-seam-alignment"/);
  assert.match(html, /Beat grid &amp; seam alignment/);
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
  // The caveats the operator needs: the commands, Hot Mix, the default.
  assert.match(html, /npm run grid-apply/);
  assert.match(html, /npm run analyze -- --facets structure/);
  assert.match(html, /npm run perc-phase/);
  assert.match(html, /Hot Mix shows only/);
  assert.equal((html.match(/Off by default/g) ?? []).length, 3);
});

test('a toggle dirties Broadcast & mixer and its save posts exactly that switch under audio', () => {
  const baseline = settingsForm({ audio: { barsOnMainSegment: true, barsFromKicks: true } });
  const broadcast = sectionById('broadcast')!.formKeys;
  const stems = sectionById('stems')!.formKeys;
  const form = withBeatGridSwitch(baseline, 'percussionPhaseStored', true);
  assert.deepEqual(dirtyPaths(form, baseline, broadcast), ['transitions.percussionPhaseStored']);
  assert.deepEqual(dirtyPaths(form, baseline, stems), []);
  const { patch } = dangerSavePayload(form);
  assert.deepEqual(patch.audio, { barsOnMainSegment: true, barsFromKicks: true, percussionPhaseStored: true });
  // Switching one off posts false (the controller's patch registry takes a boolean).
  const off = dangerSavePayload(withBeatGridSwitch(baseline, 'barsFromKicks', false)).patch;
  assert.equal(off.audio.barsFromKicks, false);
  // The Stems save never carries them.
  for (const id of IDS) assert.equal(id in stemsSavePayload(form).patch.audio, false, id);
  // After the save the baseline adopts the switch, so the section is clean again.
  const saved = rebaselineSavedPatch(baseline, form, patch);
  assert.equal(saved.transitions.percussionPhaseStored, true);
  assert.deepEqual(dirtyPaths(form, saved, broadcast), []);
});

test('their server errors route to the Broadcast save bar, and search finds the card', () => {
  for (const id of IDS) {
    assert.equal(ownsErrorPath(BEAT_GRID_FORM_KEYS, `audio.${id}`), true, id);
    assert.equal(ownsErrorPath(sectionById('stems')!.formKeys, `audio.${id}`), false, id);
  }
  const entries = SETTINGS_INDEX.filter(e => e.card === 'Beat grid & seam alignment');
  assert.deepEqual(entries.map(e => e.label), BEAT_GRID_FIELDS.map(f => f.label));
  for (const e of entries) assert.equal(e.section, 'broadcast');
});
