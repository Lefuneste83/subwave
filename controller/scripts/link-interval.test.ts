// How many tracks pass before the DJ's next link (queue.runPickCycle). The
// first count after a start follows the persona on air: drawn while the queue
// module loaded, before the settings, it was the default persona's, and a
// chatty host stayed quiet for up to 15 tracks after every restart.
// Run: npm test -- link-interval
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const state = createTempDir(join(tmpdir(), 'subwave-link-interval-'));
process.env.STATE_DIR = state;
const settings = await import('../src/settings.js');
const { queue } = await import('../src/broadcast/queue.js');
const atImport = queue.tracksUntilLink;
await settings.load();
test.after(() => removeTempDir(state));

const speak = async (frequency: string) => {
  const personas = settings.get().personas.map((p: object) => ({ ...p, frequency, djMode: false }));
  await settings.update({ personas } as never);
};
// The count a pick cycle leaves, with the pick itself stubbed out.
function cycle() {
  const q = Object.create(queue);
  q.autoLink = true;
  q.history = [{ track: { id: 'h' } }];
  q.log = () => {};
  q.runPickCycle({ isAutonomous: true });
  return q.tracksUntilLink as number;
}

test('nothing is drawn before the settings are loaded', () => {
  assert.equal(atImport, null);
});

test('the first count is the on-air persona\'s, on every draw', async (t) => {
  t.mock.method(Math, 'random', () => 0.99);
  await speak('chatty');
  queue.tracksUntilLink = null;
  assert.equal(cycle(), 4, 'chatty: 5 tracks at most, one of them spent');
  await speak('quiet');
  assert.equal(cycle(), 19);
});

test('a silent host\'s count does not outlive the host', async () => {
  await speak('silent');
  queue.tracksUntilLink = null;
  assert.equal(cycle(), Infinity);
  queue.tracksUntilLink = Infinity;
  await speak('chatty');
  assert.ok(cycle() <= 5);
});
