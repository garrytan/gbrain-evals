import { expect, test } from 'bun:test';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { withHermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { MODE_DEFAULT, openTrustSut } from '../../eval/runner/memory-trust/sut.ts';

test('the runner\'s "default" is what the pinned gbrain ships', async () => {
  const shipped = await withHermeticEnv('trust-defaults', async () => {
    const sut = await openTrustSut(resolveGbrainUnderTest(null));
    try { return await sut.settings(); } finally { await sut.close(); }
  });
  expect(MODE_DEFAULT).toEqual(shipped);
}, 120_000);
