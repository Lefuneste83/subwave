// A skip on a track planned into a Hot Mix seam.
//
// The next track was sent cued in up to a minute deep, for a bar line the skip
// does not land on, and the mixer holds the whole overlap of the track on air.
// So a skip used to start the next song partway in, with the skipped one playing
// on under it out of step. Pinned here:
//   * the next track comes back and goes out again from its top, at its own
//     tempo, whether it was sent, held, or being prepared when skip was pressed;
//   * its own seam into the track after it is planned again from that start;
//   * the track on air is cut (`fade_out`), never crossfaded (`skip`);
//   * a mixer that will not give the track back leaves the plan whole;
//   * outside a Hot Mix show a skip is the plain skip.
//
// The mixer is faked at its two edges, next.txt and telnet; what it does with the
// cut is measured by scripts/liquidsoap-skip-hotmix.py.
//
// Run: npm test -- hot-mix-skip

import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';
import { failingMusicServer } from './test-utils/http.js';

let djQueue: { rid: string; id: string }[] = [];
let commands: string[] = [];
let keeps = false; // the mixer refuses to give a row back
let fadeAnswer = 'OK';

function answer(cmd: string): string {
  const [verb, arg] = cmd.split(' ');
  const at = djQueue.findIndex(e => e.rid === arg);
  if (verb === 'dj_queue.queue') return djQueue.map(e => e.rid).join(' ');
  if (verb === 'dj_queue_status') return djQueue.length ? 'ready' : 'empty';
  if (verb === 'request.metadata') return at >= 0 ? `subsonic_id="${djQueue[at]!.id}"` : '';
  if (verb === 'fade_out') return fadeAnswer;
  if (verb !== 'dj_queue_remove') return 'OK';
  if (at < 0 || keeps) return 'NOT_FOUND';
  djQueue.splice(at, 1);
  return 'OK';
}
const mixer = createServer(socket => socket.once('data', (data) => {
  const cmd = data.toString().trim();
  commands.push(cmd);
  socket.end(`${answer(cmd)}\r\nEND\r\n`);
}));
await new Promise<void>(resolve => mixer.listen(0, '127.0.0.1', resolve));

const root = createTempDir(join(tmpdir(), 'subwave-hot-mix-skip-'));
process.env.STATE_DIR = root;
process.env.LIQUIDSOAP_HOST = '127.0.0.1';
process.env.LIQUIDSOAP_PORT = String((mixer.address() as { port: number }).port);
process.env.NAVIDROME_URL = await failingMusicServer();

const { config } = await import('../src/config.js');
const settings = await import('../src/settings.js');
const library = await import('../src/music/library.js');
const { queue } = await import('../src/broadcast/queue.js');
const { HOT_MIX_CUT_SEC, skipCuts } = await import('../src/broadcast/skip-policy.js');
const { updateWithHotMix } = await import('./test-utils/hot-mix-show.js');
const { storeSteadyTrack } = await import('./test-utils/hot-mix-track.js');

const q = queue as any;
Object.assign(q, {
  persist: () => {}, persistNow: async () => {}, verifyPushResolved: async () => {},
  _hotMixStretchBuilt: async () => true, _hotMixSafeBuilt: async () => true,
  _hotMixPotsBuilt: async () => true, _hotMixSource: () => null,
  // No audio to probe here, and an unknown landing would drop the plan first.
  settleUnknownLanding: async () => false,
});
await settings.load();
await library.load();
for (const [id, bpm] of [['x', 120], ['a', 121], ['b', 122]] as const) await storeSteadyTrack(id, bpm);

const key = (s: string, k: string) => new RegExp(`${k}="([^"]*)"`).exec(s)?.[1];
const sent: string[] = [];
const poll = setInterval(() => {
  if (!existsSync(config.liquidsoap.queueFile)) return;
  const text = readFileSync(config.liquidsoap.queueFile, 'utf8');
  rmSync(config.liquidsoap.queueFile, { force: true });
  sent.push(text);
  djQueue.push({ rid: `r${sent.length}`, id: key(text, 'subsonic_id') ?? '?' });
}, 5);
after(async () => {
  clearInterval(poll);
  queue.upcoming = [];
  queue.current = null;
  library.shutdown();
  await new Promise<void>(resolve => mixer.close(() => resolve()));
  await removeTempDir(root);
});

async function show(hot: boolean) {
  const now = Date.now();
  await updateWithHotMix({
    audio: { wholeTrackBeatGrids: true },
    transitions: { pairDrain: true, stemMixes: false },
    personas: settings.get().personas.map((p: object) => ({ ...p, djMode: true })),
    shows: [{
      id: 's_mix', name: 'N', personaId: settings.get().personas[0].id,
      ...(hot ? { hotMix: { enabled: true, phraseMix: false } } : {}),
    }],
    scheduleOverride: { showId: 's_mix', startedAt: now - 60_000, expiresAt: now + 3_600_000 },
  } as never);
}
const row = (id: string, extra: object = {}) => ({
  qid: `q-${id}`, track: { id, title: id, artist: `Act ${id}`, album: id, duration: 300 },
  requestedBy: 'studio', operator: true, sent: false, confirmedInLiquidsoap: false,
  queuedAt: new Date().toISOString(), ...extra,
}) as any;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sentOf = (id: string) => sent.filter(s => key(s, 'subsonic_id') === id);
const CUE = 52.6;

const PLANS = {
  mix: {
    out: { mixOut: { id: 'xa', leadSec: 32, end: null, outCueSec: 250, safeFallback: { barSec: 2, leadSec: 2 } } },
    into: { mixIn: { id: 'xa', tempo: 0.99, holdSec: 32, glideSec: 16, inCueSec: CUE } },
  },
  safe: {
    out: { safeOut: { id: 'xa', barSec: 2, leadSec: 2, outCueSec: 290 } },
    into: { safeIn: { id: 'xa', inCueSec: CUE } },
  },
};

// x is on air, planned into a, with b behind; a is in the mixer, or still held.
async function planned(inMixer: boolean, kind: keyof typeof PLANS = 'mix') {
  sent.length = 0;
  djQueue = [];
  commands = [];
  keeps = false;
  fadeAnswer = 'OK';
  await show(true);
  queue.current = row('x', { sent: true, startedAt: new Date(Date.now() - 30_000).toISOString(), ...structuredClone(PLANS[kind].out) });
  queue.upcoming = [row('a', structuredClone(PLANS[kind].into)), row('b')];
  q.senderBusy = false;
  queue.pendingForceDrain = false;
  if (!inMixer) return;
  await queue.drainToLiquidsoap();
  await wait(60);
  assert.ok(Number(key(sentOf('a')[0] ?? '', 'liq_cue_in')) >= CUE, 'a went out cued in for the plan');
}

function playsFromItsTop() {
  const last = sentOf('a').at(-1);
  assert.ok(last, 'a is in the mixer');
  assert.ok(!(Number(key(last, 'liq_cue_in')) > 1), `a starts at ${key(last, 'liq_cue_in')}`);
  assert.equal(key(last, 'liq_mix_in'), undefined, 'at its own tempo');
  assert.equal(djQueue.filter(e => e.id === 'a').length, 1, 'once');
}

for (const kind of ['mix', 'safe'] as const) {
  for (const inMixer of [true, false]) {
    test(`${kind}: the next track, ${inMixer ? 'sent' : 'held'}, plays from its top and the old one is cut`, async () => {
      await planned(inMixer, kind);
      const prep = await queue.commitBeforeSkip();
      assert.equal(prep.committed, true);
      playsFromItsTop();
      assert.equal(await queue.skipOnAir(), 'ok');
      assert.ok(commands.includes(`fade_out ${HOT_MIX_CUT_SEC}`));
      assert.ok(!commands.includes('skip'), 'never crossfaded out over its overlap');
    });
  }
}

test('its own seam into the track after it is planned again from the new start', async () => {
  await planned(true);
  const before = queue.upcoming[0]!.mixOut;
  await queue.commitBeforeSkip();
  const a = queue.upcoming[0]!;
  assert.ok(before && a.mixOut && a.mixOut.id !== before.id, 'a fresh plan');
  assert.equal(key(sentOf('a').at(-1)!, 'liq_mix_out'), a.mixOut!.id);
  assert.equal(queue.upcoming[1]!.mixIn?.id, a.mixOut!.id, 'and b is cued for that one');
});

test('a skip pressed while the next track is being prepared', async () => {
  await planned(false);
  const plan = q.planHotMixSeam.bind(queue);
  const starts: unknown[] = [];
  // Pressed once its way out is planned, before its cue-in is read.
  q.planHotMixSeam = async (item: any, next: any, ctx: any) => {
    starts.push(item.mixIn ?? null);
    await plan(item, next, ctx);
    q._skipBy = Date.now() + 20_000;
  };
  try {
    await queue.drainToLiquidsoap();
    await wait(60);
  } finally {
    q.planHotMixSeam = plan;
    q._skipBy = null;
  }
  playsFromItsTop();
  assert.equal(starts.length, 2, 'its way out was planned again');
  assert.equal(starts[1], null, 'from a start without the stretch');
});

test('a mixer that will not give the track back leaves the plan whole', async () => {
  await planned(true);
  keeps = true;
  await queue.commitBeforeSkip();
  assert.equal(queue.upcoming[0]!.mixIn?.id, 'xa');
  assert.equal(queue.upcoming[0]!.sent, true);
  assert.equal(sentOf('a').length, 1);
});

test('while a skip waits, the next track is not needed an overlap early', async () => {
  await planned(false);
  const a = queue.upcoming[0]!;
  assert.ok(queue.remainingUntilItemNeeded(a)! < queue.remainingUntilItemAirs(a)!);
  q._skipBy = Date.now() + 20_000;
  try {
    assert.ok(queue.remainingUntilItemNeeded(a)! > 19);
  } finally {
    q._skipBy = null;
  }
});

test('a fade already running, or a mixer without one, takes the plain skip; a paused one skips nothing', async () => {
  await planned(false);
  for (const reply of ['BUSY', 'ERROR: unknown command']) {
    fadeAnswer = reply;
    commands = [];
    assert.equal(await queue.skipOnAir(), 'ok');
    assert.ok(commands.includes('skip'), reply);
  }
  fadeAnswer = 'PAUSED';
  commands = [];
  assert.equal(await queue.skipOnAir(), 'paused');
  assert.ok(!commands.includes('skip'));
});

test('a coast track in a Hot Mix show is cut too; any other show keeps the plain skip', async () => {
  await planned(false);
  queue.current = row('x', { sent: true, startedAt: new Date().toISOString() });
  await queue.skipOnAir();
  assert.ok(commands.includes(`fade_out ${HOT_MIX_CUT_SEC}`));
  await show(false);
  commands = [];
  await queue.skipOnAir();
  assert.deepEqual(commands, ['skip']);
  assert.equal(skipCuts({ planned: false, hotMixShow: true, mixerBuilt: false }), false, 'a mixer without Hot Mix crossfades');
});
