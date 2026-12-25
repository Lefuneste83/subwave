// broadcast/link-clock-policy.ts: a link is dropped when its seam moves only if
// its words may state a time. A miss here airs a wrong time, so every wording
// below must count; a line with no number and no clock word must not.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const root = createTempDir(join(tmpdir(), 'subwave-link-clock-policy-'));
process.env.STATE_DIR = root;
const { mayStateClock } = await import('../src/broadcast/link-clock-policy.js');
const { queue } = await import('../src/broadcast/queue.js');

const q = queue as any;
after(async () => { q.upcoming = []; await removeTempDir(root); });

const speaks = (language: string, alsoSpeaks = '') => ({ id: 'p', name: 'Host', language, alsoSpeaks });

test('a line that states a time counts, in every wording and language known', () => {
  const lines: Array<[string, string[]]> = [
    ['English', ['It is 18:38 here.', 'Twenty to seven, and here is Air.', 'Eighteen thirty-eight on the dot.', 'Just past noon.',
      'Coming up to midnight.', 'Around one, with Moby.', 'Ten o\u2019clock.', 'Eight p.m. and warm.', 'Half past.']],
    ['French', ['Il est 14h05.', 'Il est quatorze heures.', 'Il est une heure.', 'Bient\u00f4t midi.', 'Pass\u00e9 minuit.', 'Six heures et quart.',
      'Sept heures et demie.', 'Il est 2010 h.', 'Dans dix minutes, Moby.']],
    ['Greek', ['Είναι 12:08.', 'Δώδεκα και οκτώ.', 'Στις τρεις και μισή.', 'Στη μία ακριβώς.', 'Μία η ώρα.', 'Κοντεύουν μεσάνυχτα.',
      'Λίγο μετά το μεσημέρι.', 'Πέντε παρά τέταρτο.', 'Επτάμισι.', 'Εννιάμισι το βράδυ.', 'Οκτώ π.μ.', 'Σε λίγα λεπτά.', 'ΕΙΝΑΙ ΔΕΚΑ.']],
  ];
  for (const [language, said] of lines) for (const text of said) assert.equal(mayStateClock(text, speaks(language)), true, text);
});

test('a line with no number and no clock word does not', () => {
  assert.equal(mayStateClock('Στο Everything Sacred ακούμε τους Ünam, από το Silent Covenant EP που κυκλοφόρησε το 2026.', speaks('Greek')), false);
  assert.equal(mayStateClock('Έχω μια ιδιαίτερη αδυναμία σε αυτό το κομμάτι, αγάπη μου.', speaks('Greek')), false);
  assert.equal(mayStateClock('David Bowie et Changes, une chanson de 1971.', speaks('French')), false);
  assert.equal(mayStateClock('Here comes Moby, from the album Play.', speaks('English')), false);
});

test('a host who may use a language the policy does not know always counts', () => {
  assert.equal(mayStateClock('Und jetzt Moby.', speaks('German')), true);
  assert.equal(mayStateClock('Here comes Moby.', speaks('English', 'Klingon')), true);
  assert.equal(mayStateClock('Στις τρεις, Moby.', speaks('English', 'Greek')), true);
});

test('the queue stamps only a link that may state a time', async () => {
  q.senderBusy = true;
  const push = async (id: string, introScript: string) => {
    await queue.push({ track: { id, title: id, artist: 'x' } as never, introScript, introKind: 'link', introPersona: speaks('Greek') as never,
      linkClockAt: Date.now() + 200_000, aiPicked: true });
    return q.upcoming.at(-1);
  };
  const plain = await push('a', 'Ακούμε τον Waldeck από το άλμπουμ του.');
  assert.ok(plain.introScript);
  assert.equal(plain.linkClockAt, null);
  const timed = await push('b', 'Δώδεκα και οκτώ, και ακούμε τον Waldeck.');
  assert.ok(timed.introScript);
  assert.equal(typeof timed.linkClockAt, 'number');
});
