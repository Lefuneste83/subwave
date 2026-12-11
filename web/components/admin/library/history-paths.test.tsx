// Library → History's "Show file paths" (operator, 11 Dec): off by default,
// remembered in this browser, and when on each row carries its track's full
// path on its own line (or says why it has none).
// Run: npm test -- history-paths

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HISTORY_PATHS_KEY, HistoryPathLine, readShowPaths, writeShowPaths } from './historyPaths';

function memoryStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
}

test('the switch is off by default and remembers the last choice', () => {
  const s = memoryStore();
  assert.equal(readShowPaths(s), false, 'nothing stored: off');
  writeShowPaths(true, s);
  assert.equal(s.m.get(HISTORY_PATHS_KEY), '1');
  assert.equal(readShowPaths(s), true);
  writeShowPaths(false, s);
  assert.equal(readShowPaths(s), false);
  assert.equal(readShowPaths(null), false, 'no storage: off');
  const refusing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.equal(readShowPaths(refusing), false, 'a storage that throws reads as off');
  assert.doesNotThrow(() => writeShowPaths(true, refusing));
});

test('a row\'s path line: the full path, or why there is none', () => {
  const path = '/music/DISCOTHEQUE/Artist/Album (2024)/01 - Song 1.flac';
  const html = renderToStaticMarkup(createElement(HistoryPathLine, { filePath: path, trackId: 't1' }));
  assert.match(html, /data-history-path/);
  assert.ok(html.includes(path.replace(/&/g, '&amp;')));
  assert.match(renderToStaticMarkup(createElement(HistoryPathLine, { filePath: null, trackId: 't2' })), /no path in the library/);
  assert.match(renderToStaticMarkup(createElement(HistoryPathLine, { trackId: null })), /no track id recorded for this play/);
});

test('the History rows render the line only while the switch is on', () => {
  // HistoryTab pulls the tagging panel's CSS modules, which node cannot load:
  // the wiring is read from its source.
  const src = readFileSync(join(import.meta.dirname, 'HistoryTab.tsx'), 'utf8');
  assert.match(src, /\{showPaths && <HistoryPathLine filePath=\{p\.filePath\} trackId=\{p\.trackId\} \/>\}/);
  assert.match(src, /showPaths=\{showPaths\}/);
  assert.match(src, /aria-pressed=\{showPaths\}/);
});
