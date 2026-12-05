import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const seed = { name: 'NOTE', value: 'SEEDED-PANEL-NOTE', placeholder: proxyId(740) };
const helpers = () => {
  window.notes = async ({ legacy, steps, secret, hold }) => {
    await import('/dist-test/page.js');
    const { bootKernel } = await import('/kernel.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const kernel = await bootKernel();
    const directory = '/.slicc/old-notes';
    if (legacy) {
      const writer = new Worker(
        '/dist-test/legacy-worker.js?' +
          new URLSearchParams([
            ['directory', directory],
            ['reset', 'Legacy ' + secret.value],
          ]),
        { type: 'module' }
      );
      await new Promise((resolve, reject) => {
        writer.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve());
        writer.onerror = reject;
      });
      writer.terminate();
    }
    const vault = fakeVault([secret]);
    vault.holdReplies(hold);
    const params = new URLSearchParams([
      ['novault', ''],
      ...(legacy ? [['persist', directory]] : []),
      ...steps.map((s) => ['answer', s]),
    ]);
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker('/dist-test/main-worker.js?' + params, { type: 'module' });
        worker.postMessage({ vault: vault.port, scrub: vault.pair }, [vault.port]);
        vault.welcome({ scrub: vault.pair, locked: false });
        return worker;
      },
      kernel: { connect: () => kernel.connect() },
    });
    const until = (f, s) => when([changed, every(50)], f, s);
    const events = [];
    const watch = (c) => {
      for (const state of [c.transcript, c.views]) {
        const add = (v) => events.push(JSON.stringify(v));
        add(state.value);
        state.subscribe(add);
      }
      return c;
    };
    const local = watch(await owner.connect());
    const viewer = watch(await owner.connect({ readOnly: true }));
    const entries = (c) => c.transcript.value.entries;
    const ask = (key) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
          port1.close();
          resolve(data);
        };
        worker.postMessage({ [key]: port2 }, [port2]);
      });
    return { local, viewer, vault, owner, until, events, entries, ask };
  };
};
async function start(t, config) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the notes worker',
    async (spec) => {
      window.n = await window.notes(spec);
    },
    { legacy: false, steps: [], secret: seed, hold: seed.value, ...config }
  );
  return page;
}
const clean = (events) =>
  assert.ok(
    events.length > 0 && events.every((v) => !v.includes(seed.value)),
    'a device showed an unprepared note'
  );

test('a legacy reset in a stored conversation is never shown raw in the first snapshot, later events or paged entries', async (t) => {
  const page = await start(t, { legacy: true });
  const result = await staged(page, 'legacy handoff while held', async () => {
    const { local, viewer, vault, until, entries, events, owner } = n;
    const note = (c) => entries(c).find((e) => e.kind === 'pi.reset')?.model?.[0]?.content;
    await until(() => vault.heldReplies || note(local), 'held reset');
    let landed = false;
    const paged = viewer.control
      .entries({ agentId: null, limit: 20 }, BACKGROUND_CONTEXT)
      .then((page) => {
        landed = true;
        return page;
      });
    const early = [note(local), note(viewer)];
    vault.releaseReplies();
    const recalled = (await paged).entries.find((e) => e.kind === 'pi.reset')?.model[0]?.content;
    await until(() => note(local) && note(viewer), 'reset published to both devices');
    const late = [note(local), note(viewer)];
    await owner.release();
    return { early, late, recalled, events, landed };
  });
  clean(result.events);
  assert.ok(result.early.every((note) => !note));
  assert.deepEqual(result.late, Array(2).fill('Legacy ' + seed.placeholder));
  assert.equal(result.recalled, 'Legacy ' + seed.placeholder);
});

test('an owner reset waits for its handoff scrub before the next context is written', async (t) => {
  const page = await start(t, { steps: ['Next.'] });
  const result = await staged(
    page,
    'a manual reset',
    async (value) => {
      const { local, viewer, vault, until, entries, owner, events, ask } = n;
      const note = (c) => entries(c).find((e) => e.kind === 'pi.reset')?.model?.[0]?.content;
      let done = false;
      const write = local.control.reset('Carry ' + value, BACKGROUND_CONTEXT).then(() => {
        done = true;
      });
      await until(() => vault.heldReplies || done, 'the held control');
      const early = done;
      vault.releaseReplies();
      await write;
      await until(() => note(viewer), 'the reset on the second page');
      await local.prompt('Continue.');
      const requests = await ask('requests');
      await owner.release();
      return { early, events, requests };
    },
    seed.value
  );
  assert.ok(!result.early);
  clean(result.events);
  clean(result.requests);
  assert.ok(result.requests.some((text) => text.includes('Carry ' + seed.placeholder)));
});

for (const named of [false, true])
  test(`manual compaction ${named ? 'of a chosen cone' : 'of the current cone'} scrubs its instructions before admission and the displayed summary before publication`, async (t) => {
    const page = await start(t, {
      steps: ['First.', 'Second.', 'Summary: ' + seed.value, 'Spare.'],
      hold: 'Keep ' + seed.value,
    });
    const result = await staged(
      page,
      'compaction notes',
      async ({ seed, named }) => {
        const { local, viewer, until, vault, owner, entries, events, ask } = n;
        await local.prompt('Begin.');
        await local.prompt('Read this. ' + 'Long. '.repeat(16000));
        const ctx = BACKGROUND_CONTEXT;
        let done = false;
        const focus = 'Keep ' + seed.value;
        const call = (
          named ? local.control.compactAgent('cone', focus, ctx) : local.control.compact(focus, ctx)
        ).then((r) => {
          done = true;
          return r;
        });
        await until(() => vault.heldReplies || done, 'the held focus');
        const early = done;
        vault.releaseReplies();
        const accepted = await call;
        const summaries = async () =>
          (await ask('requests')).filter((text) => text.includes('context summarization'));
        await until(async () => (await summaries()).length, 'the summarizer');
        const requests = await summaries();
        await until(
          () =>
            entries(viewer).some(
              (e) => e.kind === 'pi.compaction' && JSON.stringify(e.model).includes('Summary:')
            ),
          'the visible summary'
        );
        const summary = JSON.stringify(
          entries(viewer).find((e) => e.kind === 'pi.compaction').model
        );
        await owner.release();
        return { early, accepted, events, requests, summary };
      },
      { seed, named }
    );
    assert.equal(result.early, false);
    assert.equal(result.accepted.accepted, true);
    clean(result.events);
    clean(result.requests);
    assert.ok(result.requests.some((text) => text.includes('Keep ' + seed.placeholder)));
    assert.ok(result.summary.includes(seed.placeholder));
  });
