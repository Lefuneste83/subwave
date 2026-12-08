import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countRows,
  dropReasonLabel,
  effectLabel,
  formatDrop,
  formatDrops,
  historySeamLine,
  hotMixReasonLabel,
  hotMixTierOf,
  effectSeamCount,
  reasonSummary,
} from './transitionStats';

test('effectLabel capitalises an ask to match the seam labels', () => {
  assert.equal(effectLabel('sweep'), 'Sweep');
  assert.equal(effectLabel('normal'), 'Normal');
  assert.equal(effectLabel(''), '');
});

test('dropReasonLabel labels a known code and passes an unknown one through', () => {
  assert.equal(dropReasonLabel('pair-fit'), 'Pair did not suit it');
  assert.equal(dropReasonLabel('jingle-seam'), 'Jingle in between');
  assert.equal(dropReasonLabel('from-a-newer-controller'), 'from-a-newer-controller');
  // An inherited Object key is not a reason.
  assert.equal(dropReasonLabel('toString'), 'toString');
});

test('countRows sorts largest first, ties by label, and drops empty entries', () => {
  assert.deepEqual(
    countRows({ Sweep: 3, Normal: 40, Blend: 3, Chop: 0, Loop: undefined }),
    [
      { label: 'Normal', count: 40 },
      { label: 'Blend', count: 3 },
      { label: 'Sweep', count: 3 },
    ],
  );
  assert.deepEqual(countRows(null), []);
  assert.deepEqual(countRows({ variety: 2 }, dropReasonLabel), [{ label: 'Repeat rule', count: 2 }]);
});

test('reasonSummary reads one effect\'s reasons as a short line', () => {
  assert.equal(reasonSummary({ variety: 2, 'pair-fit': 8 }), 'Pair did not suit it 8 · Repeat rule 2');
  assert.equal(reasonSummary(undefined), '');
});

test('formatDrops names each drop, marks the auto washout, and is null when empty', () => {
  assert.equal(formatDrop({ effect: 'sweep', reason: 'pair-fit' }), 'Sweep dropped: Pair did not suit it');
  assert.equal(
    formatDrops([
      { effect: 'sweep', reason: 'variety' },
      { effect: 'washout', reason: 'show-boundary', auto: true },
    ]),
    'Sweep dropped: Repeat rule · Washout (auto) dropped: Show change cut',
  );
  assert.equal(formatDrops([]), null);
  assert.equal(formatDrops(null), null);
});

test('historySeamLine stays silent for legacy rows, and names a plain seam a crossfade', () => {
  assert.equal(historySeamLine({}), null);
  assert.equal(historySeamLine({ transition: null, transitionAsk: null, transitionDrops: null }), null);
  assert.deepEqual(historySeamLine({ transition: 'Normal', transitionAsk: 'normal', transitionDrops: [] }),
    { text: 'Crossfade', title: 'Came in on a plain crossfade\nDJ asked for: Normal' });
});

test('historySeamLine names the effect seam and any drops, with the ask in the hover', () => {
  assert.deepEqual(
    historySeamLine({ transition: 'Washout + Sweep', transitionAsk: 'sweep', transitionDrops: null }),
    { text: 'Washout + Sweep', title: 'Came in on: Washout + Sweep\nDJ asked for: Sweep' },
  );
  assert.deepEqual(
    historySeamLine({ transition: 'Normal', transitionAsk: 'chop', transitionDrops: [{ effect: 'chop', reason: 'jingle-seam' }] }),
    {
      text: 'Crossfade · Chop dropped: Jingle in between',
      title: 'Came in on a plain crossfade\nDJ asked for: Chop\nChop dropped: Jingle in between',
    },
  );
});

test('historySeamLine reads an interposed clip as what came before the song', () => {
  assert.deepEqual(
    historySeamLine({ transition: 'After jingle', transitionAsk: 'sweep', transitionDrops: [{ effect: 'sweep', reason: 'jingle-seam' }] }),
    {
      text: 'After a jingle · Sweep dropped: Jingle in between',
      title: 'Came in after a jingle\nDJ asked for: Sweep\nSweep dropped: Jingle in between',
    },
  );
  assert.deepEqual(
    historySeamLine({ transition: 'After bed', transitionAsk: null, transitionDrops: null }),
    { text: 'After a bed', title: 'Came in after a bed' },
  );
});

test('effectSeamCount counts only seams that carried an effect', () => {
  assert.equal(effectSeamCount({ Normal: 10, Sweep: 3, 'Washout + Sweep': 1, 'Stem blend': 2, 'After jingle': 4, 'After bed': 1 }), 6);
  assert.equal(effectSeamCount({ Normal: 5 }), 0);
  assert.equal(effectSeamCount(null), 0);
});

test('historySeamLine names a Hot Mix seam by its tier, with its meaning in the hover', () => {
  assert.deepEqual(historySeamLine({ transition: 'Hot Mix · Phrase', transitionAsk: null, transitionDrops: [] }), {
    text: 'Hot Mix · Phrase',
    title: 'Came in on: Hot Mix · Phrase\nBeat-matched and placed on the phrases',
  });
  // A Hot Mix seam that came to a plain crossfade still gets its line: the
  // operator reads how far each seam of the show got.
  assert.equal(historySeamLine({ transition: 'Hot Mix · Crossfade' })?.text, 'Hot Mix · Crossfade');
  assert.equal(hotMixTierOf('Hot Mix · Safe'), 'safe');
  assert.equal(hotMixTierOf('Washout'), null);
});

test('effectSeamCount leaves a Hot Mix seam that came to a crossfade out', () => {
  assert.equal(effectSeamCount({ 'Hot Mix · Beat': 3, 'Hot Mix · Crossfade': 2, Normal: 5 }), 3);
});

test('historySeamLine adds a Hot Mix seam\'s tempo and key after its tier, when known', () => {
  assert.deepEqual(historySeamLine({ transition: 'Hot Mix · Phrase', mixBpm: 123, mixKey: '4A' }), {
    text: 'Hot Mix · Phrase · 123 BPM · 4A',
    title: 'Came in on: Hot Mix · Phrase · 123 BPM · 4A\nBeat-matched and placed on the phrases',
  });
  assert.equal(historySeamLine({ transition: 'Hot Mix · Beat', mixBpm: 122.5, mixKey: null })?.text, 'Hot Mix · Beat · 122.5 BPM');
  assert.equal(historySeamLine({ transition: 'Hot Mix · Safe', mixBpm: null, mixKey: '8A' })?.text, 'Hot Mix · Safe · 8A');
  // Only a Hot Mix seam carries them.
  assert.equal(historySeamLine({ transition: 'Washout', mixBpm: 120, mixKey: '1A' })?.text, 'Washout');
});

test('historySeamLine ends a Hot Mix row with why it stopped short of the phrase mix', () => {
  assert.equal(historySeamLine({ transition: 'Hot Mix · Beat', mixBpm: 123, mixKey: '4A', transitionWhy: 'bars-unsure-in' })?.text,
    'Hot Mix · Beat · 123 BPM · 4A · Bars unsure (in)');
  assert.equal(historySeamLine({ transition: 'Hot Mix · Safe', transitionWhy: 'tempo-gap' })?.text, 'Hot Mix · Safe · Tempo gap');
  assert.equal(hotMixReasonLabel('short-intro'), 'Short intro');
  assert.equal(hotMixReasonLabel('from-the-future'), 'from-the-future', 'an unknown code shows as itself');
});
