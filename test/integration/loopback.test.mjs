import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

test('the page loopback opens many pairs at once, each peer on its own certificate made before the peer, and each pair carries a message both ways', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const result = await staged(page, 'the loopbacks', async () => {
    await import('/dist-test/page.js');
    const pairs = await Promise.all(Array.from({ length: 16 }, () => loopback()));
    const echoed = (from, to, text) =>
      new Promise((resolve) => {
        to.addEventListener('message', ({ data }) => resolve(data), { once: true });
        from.send(text);
      });
    const heard = await Promise.all(
      pairs.map(async ({ near, far }, index) => [
        await echoed(near, far, `out ${index}`),
        await echoed(far, near, `back ${index}`),
      ])
    );
    const peers = pairs.flatMap((pair) => pair.peers);
    const certificates = peers.map((peer) => peer.getConfiguration().certificates ?? []);
    const out = {
      states: pairs.flatMap(({ near, far }) => [near.readyState, far.readyState]),
      heard,
      counts: certificates.map((list) => list.length),
      fingerprints: new Set(
        certificates.flatMap((list) => list.map((each) => each.getFingerprints()[0]?.value))
      ).size,
      live: certificates.every((list) => list.every((each) => each.expires > Date.now())),
    };
    for (const peer of peers) peer.close();
    return out;
  });
  assert.deepEqual(result.states, Array(32).fill('open'));
  assert.deepEqual(
    result.heard,
    Array.from({ length: 16 }, (_, index) => [`out ${index}`, `back ${index}`])
  );
  assert.deepEqual(result.counts, Array(32).fill(1));
  assert.equal(result.fingerprints, 32);
  assert.equal(result.live, true);
});
