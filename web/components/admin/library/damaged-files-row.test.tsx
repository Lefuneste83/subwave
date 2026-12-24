// Fork (B47 follow-up): the Library page's Damaged files report row lights up
// like the "to look at by hand" row (the To do tone) while a file is too
// damaged, is fine once none is refused or waiting for a scan, and stays the
// plain automatic row otherwise. The download stays.
// Run: npm test -- damaged-files-row
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DamagedFilesRow } from './LibraryCounts';
import { StatusRow } from './StatusRow';

const render = (gridDamage?: { refused: number; tolerated: number; pending: number } | null, reporting = false) =>
  renderToStaticMarkup(createElement(DamagedFilesRow, { gridDamage, reporting, onDownload: () => {} }));

test('a file too damaged: the To do row, with the count', () => {
  const html = render({ refused: 3, tolerated: 12, pending: 0 });
  assert.match(html, /class="lib-status-row lib-status-row--todo"/);
  assert.match(html, /<span class="lib-status-title"><span class="mono-num">3 files<\/span> too damaged<\/span>/);
  assert.match(html, /Damaged files report lists each one/);
  assert.match(html, /Download report/);
  assert.match(render({ refused: 1, tolerated: 0, pending: 0 }), /<span class="mono-num">1 file<\/span> too damaged/);
});

test('it is the same row component and tone as the "to look at by hand" row', () => {
  const todo = renderToStaticMarkup(createElement(StatusRow, { tone: 'todo', title: 'x' }));
  const cls = (h: string) => h.match(/<li class="([^"]+)"/)![1];
  assert.equal(cls(render({ refused: 2, tolerated: 0, pending: 0 })), cls(todo));
});

test('none too damaged and none waiting: the fine row, the download kept', () => {
  for (const g of [{ refused: 0, tolerated: 0, pending: 0 }, { refused: 0, tolerated: 5, pending: 0 }]) {
    const html = render(g);
    assert.match(html, /class="lib-status-row lib-status-row--ok"/);
    assert.match(html, /Download report/);
  }
});

test('some waiting for a scan, none known, or an older controller: the neutral row, the download kept', () => {
  for (const g of [{ refused: 0, tolerated: 5, pending: 2 }, null, undefined]) {
    const html = render(g);
    assert.match(html, /class="lib-status-row lib-status-row--auto"/);
    assert.match(html, /Damaged files report/);
    assert.doesNotMatch(html, /too damaged<\/span>/);
    assert.doesNotMatch(html, /<span class="mono-num">/, 'no count on the neutral row');
    assert.match(html, /Download report/);
  }
  assert.match(render(null, true), /Preparing…/);
});
