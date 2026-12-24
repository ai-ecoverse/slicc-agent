import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const QUEUED = 320;

test('sending to a busy cone reads no more stored messages the longer its queue is, and each turn still says how its message arrived', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'a long queue',
    async (count) => {
      await import('/dist-test/page.js');
      stage('the kernel');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      stage('the agent');
      const params = new URLSearchParams([
        ['step', JSON.stringify({ gate: 'first', answer: 'First.' })],
        ['step', JSON.stringify({ hold: true })],
      ]);
      let worker;
      const owner = await startAgent({
        worker: () => {
          worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const reads = () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ submissionReads: port2 }, [port2]);
        });
      const local = await owner.connect();
      const send = async (text) => {
        const sent = await local.control.send(
          { text, whenBusy: 'followUp', requestId: null },
          BACKGROUND_CONTEXT
        );
        if (!sent.accepted) throw new Error(sent.error.message);
      };
      const queue = () => local.transcript.value?.docs['pi.inbox']?.items?.length ?? 0;
      await send('Hold on.');
      await when(
        [local.transcript],
        () => local.transcript.value?.docs['pi.live']?.run,
        'the held turn'
      );
      const before = await reads();
      for (let n = 0; n < count; n++) {
        stage(`queued message ${n}`);
        await send(`queued ${n}`);
      }
      await when([local.transcript], () => queue() === count, 'the whole queue');
      const read = (await reads()) - before;
      worker.postMessage({ gate: 'first' });
      await when(
        [local.deliveries],
        () => Object.keys(local.deliveries.value ?? {}).length === 2,
        'the first queued message to arrive'
      );
      const users = local.transcript.value.entries.filter((entry) => entry.kind === 'pi.user');
      const arrived = users.map((entry) => [
        [entry.model[0].content].flat().map((part) => part.text ?? part)[0],
        local.deliveries.value[entry.id],
      ]);
      await local.control.abort(BACKGROUND_CONTEXT);
      await local.close();
      await owner.release();
      return { read, arrived };
    },
    QUEUED
  );
  assert.ok(seen.read <= QUEUED, `${seen.read} reads for ${QUEUED} messages`);
  assert.deepEqual(seen.arrived, [
    ['Hold on.', 'run'],
    ['queued 0', 'follow-up'],
  ]);
});
