// What a regular run (GUI tagger / Analyze audio) plans when the whole-file
// lane is on: music/regular-run-plan.ts. The end-to-end order (lane 1 first,
// placed tails, convergence) is pinned in tail-placement.test.ts.
//
// Run: npm test -- regular-run-plan

import assert from 'node:assert/strict';
import test from 'node:test';
import { FACET_VERSIONS, type Facet, type FacetCell } from '../src/music/library-db/facets.js';
import { leadIds, planRegularRun, regularRunFacets } from '../src/music/regular-run-plan.js';

const ok = (f: Facet, version = FACET_VERSIONS[f]): [Facet, FacetCell] => [f, { status: 'ok', version, attempts: 0, reason: null }];
const unm = (f: Facet, reason: string, version = FACET_VERSIONS[f]): [Facet, FacetCell] =>
  [f, { status: 'unmeasurable', version, attempts: 0, reason }];
const caps = { clap: true, demucs: true, tailVocal: true, wholeFile: true };
const none = { clap: false, vocal: false };

// A fully analysed track with placed tail and whole-file facets.
const done = (): Map<Facet, FacetCell> => new Map([ok('head'), ok('loudness'), ok('edges'), ok('tail')]);

test('the model lane: head before tail, the opt-ins after, never the whole-file facets', () => {
  assert.deepEqual(regularRunFacets(none), ['head', 'tail']);
  assert.deepEqual(regularRunFacets({ clap: true, vocal: true }), ['head', 'tail', 'clap', 'vocal']);
});

test('a new track gets its head and tail in one item; a converged track nothing', () => {
  const state = new Map([['new', new Map()], ['done', done()]]);
  const plan = planRegularRun({ ids: ['new', 'done'], state, wants: none, capabilities: caps });
  assert.deepEqual(plan.items.map(i => [i.id, i.facets]), [['new', ['head', 'tail']]]);
});

test('an outdated tail is planned again once the edges can place it, never before', () => {
  const placeable = done();
  placeable.set('tail', { status: 'unmeasurable', version: FACET_VERSIONS.tail - 1, attempts: 0, reason: 'capped-download' });
  const v1 = done();
  v1.set('tail', { status: 'ok', version: 1, attempts: 0, reason: null });
  const noEdges = new Map([ok('head'), ok('loudness'), unm('tail', 'capped-download', FACET_VERSIONS.tail - 1)]);
  const state = new Map([['placeable', placeable], ['v1', v1], ['no-edges', noEdges]]);
  const plan = planRegularRun({ ids: ['placeable', 'v1', 'no-edges'], state, wants: none, capabilities: caps });
  assert.deepEqual(plan.items.map(i => [i.id, i.facets]), [['placeable', ['tail']], ['v1', ['tail']]]);
  const tail = plan.byFacet.find(c => c.facet === 'tail')!;
  assert.deepEqual([tail.matched, tail.planned, tail.skipped['no-edges']], [3, 2, 1],
    'a re-read without edges would give the same window, due again on every run');
  // ...and lane 1 is asked for that track's edges first.
  assert.deepEqual(leadIds(['placeable', 'v1', 'no-edges'], state), ['placeable', 'v1', 'no-edges']);
});

test('lead ids: only the tracks the model lane reads with head or tail due', () => {
  const clapOnly = done(); // head and tail done, CLAP missing
  const state = new Map([['new', new Map()], ['clap-only', clapOnly], ['done', done()]]);
  assert.deepEqual(leadIds(['new', 'clap-only', 'done'], state), ['new']);
});

test('the run\'s limit caps the plan, and says what it left', () => {
  const state = new Map([['a', new Map()], ['b', new Map()], ['c', new Map()]]);
  const plan = planRegularRun({ ids: ['a', 'b', 'c'], state, wants: none, capabilities: caps, limit: 2 });
  assert.deepEqual(plan.items.map(i => i.id), ['a', 'b']);
  assert.equal(plan.byFacet.find(c => c.facet === 'head')!.skipped.limit, 1);
});
