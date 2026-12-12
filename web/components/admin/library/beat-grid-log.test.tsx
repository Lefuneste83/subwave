// Fork: the beat-grid run's live log on the Library page (BeatGridControls
// BeatGridLogLines). Rendered to static markup: web has no DOM harness.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BeatGridLogLines } from './BeatGridControls';
import { mergeRunLog } from './run-log';

const at = '2026-12-12T17:00:00.000Z';
const page = (entries: { seq: number; kind: 'info' | 'success' | 'warning' | 'error'; text: string }[], gap = false) => ({
  runId: 'beat-grids-x', entries: entries.map(e => ({ seq: e.seq, line: { kind: e.kind, text: e.text, at } })),
  nextSeq: entries.at(-1)?.seq ?? 0, gap, closed: false,
});

test('each line renders in its kind, oldest first, and a gap says so', () => {
  const log = mergeRunLog(null, page([
    { seq: 1, kind: 'info', text: '300 tracks to measure, 4 at a time.' },
    { seq: 2, kind: 'success', text: 'Ready · A – B · 2.1 s on CUDA' },
    { seq: 3, kind: 'error', text: 'Failed · C – D · mid-file decode error at 0:50 of 8:42: the file is damaged · 0.9 s' },
  ], true));
  const html = renderToStaticMarkup(createElement(BeatGridLogLines, { log }));
  assert.match(html, /earlier lines are no longer held here/);
  const order = ['300 tracks to measure', 'Ready · A – B', 'Failed · C – D'].map(s => html.indexOf(s));
  assert.ok(order.every(i => i > 0) && order[0]! < order[1]! && order[1]! < order[2]!, html);
  assert.match(html, /class="whitespace-pre-wrap text-emerald-500"[^>]*>.*Ready · A – B/);
  assert.match(html, /class="whitespace-pre-wrap text-vermilion font-semibold"[^>]*>.*the file is damaged/);
});

test('an empty or missing log says there is nothing yet', () => {
  assert.match(renderToStaticMarkup(createElement(BeatGridLogLines, { log: null })), /No lines yet\./);
  assert.match(renderToStaticMarkup(createElement(BeatGridLogLines, { log: mergeRunLog(null, page([])) })), /No lines yet\./);
});

test('a later page appends only the new lines', () => {
  const first = mergeRunLog(null, page([{ seq: 1, kind: 'info', text: 'one' }, { seq: 2, kind: 'info', text: 'two' }]));
  const next = mergeRunLog(first, page([{ seq: 2, kind: 'info', text: 'two' }, { seq: 3, kind: 'info', text: 'three' }]));
  const html = renderToStaticMarkup(createElement(BeatGridLogLines, { log: next }));
  assert.equal(html.split('two').length - 1, 1);
  assert.match(html, /three/);
});
