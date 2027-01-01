// A listener request's spoken intro keeps to the persona's length, whatever the
// model wrote: 'concise' aired 166 words when only the prompt asked for less.
//
// Run: npm test -- request-intro-length

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { capIntroLength, lengthPhrase } = await import('../src/llm/dj.js');
const { generateQueuedRequestIntro } = await import('../src/broadcast/request-intro.js');

const words = (t: string) => t.split(/\s+/).length;
const LONG = 'Here is the one you asked for. The title is a frequency, students, the one at which you might, in principle, '
  + 'listen for something that is listening back. I have made a note of the irony. Footnote: the opening is a slow, low, '
  + 'patient thing, which is the only honest way to open a prophecy. Structure: three sections, a long threshold, then the '
  + 'argument. It is already sounding. I am listening. Grade: withheld pending the second hearing. And do send more.';

test('an intro over the ceiling keeps its first whole sentences', () => {
  const out = capIntroLength(LONG, { scriptLength: 'concise' });
  assert.ok(words(LONG) > 35 && words(out) <= 35, `${words(out)} words`);
  assert.ok(LONG.startsWith(out) && out.endsWith('listening back.'), out);
});

test('each length has its own ceiling, and the prompt names it', () => {
  const text = Array.from({ length: 60 }, (_, i) => `This is line number ${i}.`).join(' ');
  for (const [scriptLength, most] of [['one-liner', 20], ['concise', 35], ['extended', 60], ['storyteller', 100]] as const) {
    assert.equal(words(capIntroLength(text, { scriptLength })), most, scriptLength);
    assert.match(lengthPhrase('intro', { scriptLength }), new RegExp(`\\b${most} words at most`));
  }
});

test('a line that fits is untouched, and one with nowhere to cut is kept, never dropped', () => {
  assert.equal(capIntroLength('Short and sweet, for you.', { scriptLength: 'concise' }), 'Short and sweet, for you.');
  const unbroken = Array.from({ length: 70 }, () => 'word').join(' ');
  assert.equal(capIntroLength(unbroken, { scriptLength: 'concise' }), unbroken);
});

test('the direct request path cuts the line it queues', async () => {
  const out = await generateQueuedRequestIntro({ track: { title: 'T', artist: 'A' } }, 'play something slow', async () => LONG);
  assert.ok(out.introScript && words(out.introScript) <= 35, String(out.introScript));
});

test('the request agent cuts its line before it reaches the host stamp and the queue', () => {
  const src = readFileSync(new URL('../src/broadcast/dj-agent.ts', import.meta.url), 'utf8');
  assert.match(src, /capIntroLength\(guarded\.script, requestSpeech\.persona\)[\s\S]{0,200}finalizeAutomaticHostSpeech\(capped, requestSpeech\)/);
});

test('the request agent is told the length beside the request, above its final line', () => {
  const src = readFileSync(new URL('../src/broadcast/dj-agent.ts', import.meta.url), 'utf8');
  assert.match(src, /lengthPhrase\('intro', requestSpeech\.persona\)\}\\n\$\{tail\}`/);
});
