// The beat grid job controls follow whether whole-track grids are prepared at
// all, on air or in shadow, never the on-air switch alone: the controller takes
// a backfill in shadow (wholeBeatGridPrepareEnabled), and a shadow station had
// no button to start one. Rendered to static markup from a seeded query cache,
// because web has no DOM harness.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BeatGridAdvanced, preparesWholeGrids } from './BeatGridControls';

const base = { paused: false, pickTimeDevice: 'cpu', counts: { total: 10, whole: 4, legacy: 10 }, job: null };

function renderAdvanced(status: object): string {
  const client = new QueryClient();
  client.setQueryData(['library', 'beat-grids'], { ...base, ...status });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(BeatGridAdvanced, { adminFetch: (async () => new Response('{}')) as never, busy: false })));
}

// Whether the card's start button (its last <button>) carries the disabled
// attribute; its class names hold `disabled:` variants either way.
function startDisabled(html: string): boolean {
  const buttons = html.match(/<button[^>]*>.*?<\/button>/g) ?? [];
  const start = buttons.at(-1) ?? '';
  assert.match(start, /Prepare beat grids/);
  return /^<button[^>]*\sdisabled=""/.test(start);
}

test('preparesWholeGrids: on air or in shadow, never neither', () => {
  assert.equal(preparesWholeGrids(undefined), false);
  assert.equal(preparesWholeGrids({ enabled: false }), false);
  assert.equal(preparesWholeGrids({ enabled: false, shadow: false }), false);
  assert.equal(preparesWholeGrids({ enabled: false, shadow: true }), true);
  assert.equal(preparesWholeGrids({ enabled: true, shadow: false }), true);
});

test('a shadow station can start a beat grid job, and is told what mixes on it', () => {
  const html = renderAdvanced({ enabled: false, shadow: true });
  assert.equal(startDisabled(html), false);
  assert.match(html, /prepared for Hot Mix shows, which mix on them; other transitions do not use them/);
});

test('with whole-track grids neither on air nor in shadow, the job stays off', () => {
  const html = renderAdvanced({ enabled: false, shadow: false });
  assert.equal(startDisabled(html), true);
  assert.match(html, /Enable whole-track grids in .*Advanced settings.* before starting a batch/);
});

test('on air, the job can start as before', () => {
  assert.equal(startDisabled(renderAdvanced({ enabled: true, shadow: false })), false);
});
