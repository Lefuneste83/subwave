// DJ Hot Mix shows and the transition effects: the DJ is never asked for a
// gesture a Hot Mix seam would strip, and the seam record names how far each
// Hot Mix seam got instead of listing the gestures it dropped.
//
// Three things regress here:
//
//  - ONE QUESTION per pick (settings.pickEffectsActive): the guidance, the
//    `transition` field and the event clause all follow the show the pick airs
//    in. A Hot Mix show gets none of them, like DJ mode off; any other show is
//    unchanged, byte for byte.
//  - THE TIER is read off the stamps the queue armed, the way radio.liq reads
//    them (queue/pure.ts hotMixSeamTier): ids that meet are a beat mix (on the
//    phrases when the plan put it there), a safe transition or a planned
//    partner's armed fallback is safe, anything else Hot Mix planned is the
//    plain crossfade. A stem blend and a show-change cut keep their labels.
//  - THE CAPPED-EXIT WASHOUT the controller armed itself is no drop when a Hot
//    Mix seam takes its place; one the DJ asked for still is.
//
// Run: `npm test -- hot-mix-seam-label`.

import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const root = createTempDir(join(tmpdir(), 'subwave-hot-mix-seam-label-'));
process.env.STATE_DIR = root;

const settings = await import('../src/settings.js');
const dj = await import('../src/llm/dj.js');
const { pickSchemaBase, PICK_SCHEMA, PICK_SCHEMA_NO_FX, PICK_SCHEMA_HOT_MIX } = await import('../src/broadcast/dj-agent/schemas.js');
const { effectEventClause } = await import('../src/broadcast/dj-agent.js');
const { hotMixSeamTier, nextTransitionLabel, seamRecordAtPlay } = await import('../src/broadcast/queue/pure.js');
const { HOT_MIX_SEAM_LABELS } = await import('../src/schemas/transitions.js');
const { queue } = await import('../src/broadcast/queue.js');

const hotMixShow = { name: 'Set', topic: 'a DJ set', hotMix: { enabled: true } };
const plainShow = { name: 'Talk', topic: 'songs', hotMix: { enabled: false } };

async function seedDjMode(on: boolean) {
  await settings.load();
  const personas = settings.get().personas.map((p, i) => (i === 0 ? { ...p, djMode: on } : p));
  await settings.update({ personas });
}

test.after(() => removeTempDir(root));

test('a Hot Mix show is never offered the effects; any other show is unchanged', async () => {
  await seedDjMode(true);
  assert.equal(settings.pickEffectsActive(plainShow), true);
  assert.equal(settings.pickEffectsActive(null), true, 'no show on air: as before');
  assert.equal(settings.pickEffectsActive(hotMixShow), false);
  assert.equal(settings.pickEffectsActive({ hotMix: 'yes' }), true, 'a malformed switch reads as off (load path repair)');

  assert.ok(dj.effectsGuidance(plainShow).includes('TRANSITION EFFECTS'));
  assert.equal(dj.effectsGuidance(plainShow), dj.effectsGuidance(null), 'the block does not depend on which plain show');
  assert.equal(dj.effectsGuidance(hotMixShow), '');

  assert.equal(pickSchemaBase(plainShow), PICK_SCHEMA);
  assert.equal(pickSchemaBase(hotMixShow), PICK_SCHEMA_HOT_MIX);
  assert.match(PICK_SCHEMA_HOT_MIX.shape.transition.description ?? '', /always set to null/);

  assert.ok(effectEventClause('', plainShow).includes('"transition"'));
  assert.equal(effectEventClause('', hotMixShow), '');
});

test('DJ mode off keeps its own schema on every show', async () => {
  await seedDjMode(false);
  assert.equal(settings.pickEffectsActive(plainShow), false);
  assert.equal(pickSchemaBase(plainShow), PICK_SCHEMA_NO_FX);
  assert.equal(pickSchemaBase(hotMixShow), PICK_SCHEMA_NO_FX, 'the DJ-mode-off bytes stay as they were');
  assert.equal(dj.effectsGuidance(plainShow), '');
  await seedDjMode(true);
});

const sent = (extra: Record<string, unknown> = {}) => ({ track: {}, sent: true, ...extra });

test('the tier follows the armed stamps, best first', () => {
  const mixOut = { id: 'a1' };
  assert.equal(hotMixSeamTier(sent({ mixOut: { ...mixOut, phrase: true } }), sent({ mixIn: { id: 'a1' } })), 'phrase');
  assert.equal(hotMixSeamTier(sent({ mixOut }), sent({ mixIn: { id: 'a1' } })), 'beat');
  assert.equal(hotMixSeamTier(sent({ safeOut: { id: 's1' } }), sent({ hotMixSeam: true })), 'safe');
  assert.equal(hotMixSeamTier(sent({ mixOut: { id: 'a1', safeFallback: {} } }), sent({ mixIn: { id: 'zz' } })), 'safe',
    'a planned partner that did not arrive: the armed fallback plays');
  assert.equal(hotMixSeamTier(sent({ mixOut }), sent()), 'crossfade', 'a planned partner with no fallback');
  assert.equal(hotMixSeamTier(sent(), sent({ hotMixSeam: true })), 'crossfade', 'Hot Mix planned it and could not mix');
  assert.equal(hotMixSeamTier(sent(), sent()), null, 'not a Hot Mix seam');
  assert.equal(hotMixSeamTier(null, sent({ hotMixSeam: true })), 'crossfade');
});

test('a Hot Mix seam is labelled by its tier, and the seams that own theirs keep them', () => {
  assert.equal(nextTransitionLabel(sent({ mixOut: { id: 'a', phrase: true } }), sent({ mixIn: { id: 'a' } })), HOT_MIX_SEAM_LABELS.phrase);
  assert.equal(nextTransitionLabel(sent({ safeOut: { id: 's' } }), sent({ hotMixSeam: true })), 'Hot Mix · Safe');
  assert.equal(nextTransitionLabel(sent(), sent({ hotMixSeam: true, stemSeam: true })), 'Stem blend');
  assert.equal(nextTransitionLabel(sent({ track: { showFade: true }, mixOut: { id: 'a' } }), sent({ mixIn: { id: 'a' } })), 'Normal',
    'a show-change cut is the plain show fade');
  assert.equal(nextTransitionLabel(sent({ mixOut: { id: 'a' } }), { ...sent({ mixIn: { id: 'a' } }), sent: false }), null,
    'an unsent seam is still a proposal');
  assert.equal(nextTransitionLabel(sent({ track: { washout: true } }), sent()), 'Washout', 'any other seam: as before');
});

test('the play record carries the tier, and a jingle in between still owns the seam', () => {
  const out = { track: {}, mixOut: { id: 'p', phrase: true } };
  const into = { track: {}, mixIn: { id: 'p' } };
  assert.deepEqual(seamRecordAtPlay(out, into, null), { label: 'Hot Mix · Phrase', stranded: [] });
  assert.equal(seamRecordAtPlay(out, into, 'jingle').label, 'After jingle');
});

test('the capped-exit washout is no drop under a Hot Mix seam; an asked one is', () => {
  const auto: Record<string, unknown> = { washout: true, washoutAuto: true };
  queue.noteHotMixExitDrops(auto as never);
  assert.equal(auto.mixDrops, undefined);

  const asked: Record<string, unknown> = { washout: true };
  queue.noteHotMixExitDrops(asked as never);
  assert.deepEqual(asked.mixDrops, [{ effect: 'washout', reason: 'hot-mix' }]);

  const loop: Record<string, unknown> = { loop: true, washout: true, washoutAuto: true };
  queue.noteHotMixExitDrops(loop as never);
  assert.deepEqual(loop.mixDrops, [{ effect: 'loop', reason: 'hot-mix' }]);
});

test('the play record keeps why a Hot Mix seam stopped short, and nothing else does', () => {
  const beatOut = { track: {}, mixOut: { id: 'b' } };
  assert.equal(seamRecordAtPlay(beatOut, { track: {}, mixIn: { id: 'b' }, hotMixWhy: 'short-intro' as const }, null).why, 'short-intro');
  assert.equal(seamRecordAtPlay({ track: {}, mixOut: { id: 'p', phrase: true } }, { track: {}, mixIn: { id: 'p' }, hotMixWhy: 'short-intro' as const }, null).why, undefined,
    'a phrase seam carries none, whatever was left on the item');
  assert.equal(seamRecordAtPlay(beatOut, { track: {}, mixIn: { id: 'b' }, hotMixWhy: 'short-intro' as const }, 'jingle').why, undefined);
  assert.equal(seamRecordAtPlay(beatOut, { track: {}, stemSeam: true, hotMixWhy: 'tempo-gap' as const }, null).why, undefined, 'a stem blend owns the seam');
  assert.equal(seamRecordAtPlay({ track: {} }, { track: {} }, null).why, undefined);
});
