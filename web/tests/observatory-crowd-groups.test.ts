// The Observatory dossier's crowd tag captions: a person's source reads as its
// name, and the styles guessed from the audio (the fallback source, for a
// track no person tags) read as FROM THE SOUND with the model, never as a
// person's tags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crowdGroupTitle } from '../components/observatory/data';

test('human sources keep their name', () => {
  assert.equal(crowdGroupTitle('Discogs'), 'DISCOGS');
  assert.equal(crowdGroupTitle('Last.fm', 'mtg-upf/discogs-maest-30s-pw-129e'), 'LAST.FM');
});

test('audio styles read as from the sound, with the model', () => {
  assert.equal(crowdGroupTitle('Audio styles', 'mtg-upf/discogs-maest-30s-pw-129e'), 'FROM THE SOUND (MAEST)');
  assert.equal(crowdGroupTitle('Audio styles', null), 'FROM THE SOUND (MAEST)', 'an older controller sends no model');
  assert.equal(crowdGroupTitle('Audio styles', 'someone/other-model'), 'FROM THE SOUND (OTHER-MODEL)');
});
