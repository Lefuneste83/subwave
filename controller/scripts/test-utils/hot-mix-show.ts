// Save settings whose shows may carry a `hotMix` block. The show schema takes
// the block here, so this is a plain save.
import * as settings from '../../src/settings.js';

export async function updateWithHotMix(patch: never): Promise<void> {
  await settings.update(patch);
}
