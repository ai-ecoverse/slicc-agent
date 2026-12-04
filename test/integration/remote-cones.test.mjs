import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const step = (value) => ['step', JSON.stringify(value)];

test('remote control reaches a cone that is not the current one, by its id, and lists every cone without touching any', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.evaluate(() => {
    window.failed = (promise) =>
      promise.then(
        () => ({ code: 'none' }),
        (error) => ({ code: error.code, message: error.message })
      );
  });
  const query = new URLSearchParams([
    step({ gate: 'a', answer: 'A done.' }),
    step({ answer: 'B done.' }),
  ]).toString();
  const seen = await staged(
    page,
    'two cones, A busy and current, B idle',
    async (query) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      window.owner = await startAgent({
        worker: () => {
          window.worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
          return window.worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await window.owner.connect();
      const b = (await connection.control.createCone('second', BACKGROUND_CONTEXT)).id;
      const shown = () => connection.agents.value.active;
      const current = remoteControl(connection);
      const other = remoteControl(connection, { agent: () => b });
      const unknown = remoteControl(connection, { agent: () => 'cone-99' });
      const prompted = await current.prompt({ text: 'A1' });
      const inventory = () => connection.inventory.value;
      const row = (id) => inventory().agents.find((agent) => agent.id === id);
      await when(
        [connection.inventory, connection.transcript, every(100)],
        () =>
          row('cone')?.status === 'running' &&
          connection.transcript.value.entries.some((entry) => entry.kind === 'pi.system'),
        'A running'
      );
      const listed = await current.cones();
      const otherListed = await other.cones();
      const kinds = () =>
        connection.transcript.value.entries.map(
          (entry) => `${entry.id}:${entry.kind}:${entry.type ?? ''}`
        );
      const transcriptBefore = kinds();
      const watched = await other.watch({ busy: true });
      const busyB = watched.busy;
      const watchedA = await current.watch({ busy: true });
      const busyA = watchedA.busy;
      await watchedA.events[Symbol.asyncIterator]().return();
      const rejectedA = await window.failed(
        remoteControl(connection, { agent: () => 'cone' }).prompt({
          text: 'A2',
          whenBusy: 'reject',
        })
      );
      const toB = await other.prompt({ text: 'B1', whenBusy: 'reject' });
      const eventsB = [];
      for await (const event of toB.events) eventsB.push(event);
      const watchedB = [];
      const iterator = watched.events[Symbol.asyncIterator]();
      while (!watchedB.some((event) => event.t === 'busy' && event.busy === false))
        watchedB.push((await iterator.next()).value);
      await iterator.return();
      const historyB = await other.history({ before: null });
      const abortedB = await other.abort();
      const stillA = {
        status: row('cone').status,
        queued: row('cone').queued,
        shown: shown(),
        entries: kinds(),
        texts: JSON.stringify(connection.transcript.value.entries).includes('B1'),
      };
      const unknowns = {
        prompt: await window.failed(unknown.prompt({ text: 'lost' })),
        watch: await window.failed(unknown.watch()),
        history: await window.failed(unknown.history({ before: null })),
        abort: await window.failed(unknown.abort()),
      };
      window.worker.postMessage({ gate: 'a' });
      const eventsA = [];
      for await (const event of prompted.events) eventsA.push(event);
      const frozen = await connection.control.freeze(b, BACKGROUND_CONTEXT);
      await when(
        [connection.inventory, every(100)],
        () => !row(b) && row('cone')?.status === 'idle',
        'B frozen and A idle'
      );
      const afterFreeze = await current.cones();
      const frozenB = {
        prompt: await window.failed(other.prompt({ text: 'gone' })),
        abort: await window.failed(other.abort()),
      };
      const names = Object.fromEntries(
        connection.agents.value.agents.map((agent) => [agent.id, agent.name])
      );
      await window.owner.release();
      return {
        b,
        names,
        listed,
        otherListed,
        busyA,
        busyB,
        rejectedA,
        delivered: toB.delivered,
        eventsB,
        watchedB,
        historyB,
        abortedB,
        stillA,
        transcriptBefore,
        unknowns,
        eventsA,
        frozen: frozen.id,
        afterFreeze,
        frozenB,
      };
    },
    query
  );
  assert.equal(seen.b, 'cone-2');
  assert.deepEqual(seen.listed, {
    shown: 'cone',
    cones: [
      { id: 'cone', name: seen.names.cone, status: 'running', queued: 0 },
      { id: 'cone-2', name: 'second', status: 'idle', queued: 0 },
    ],
  });
  assert.deepEqual(seen.otherListed, seen.listed);
  assert.equal(seen.busyA, true);
  assert.equal(seen.busyB, false);
  assert.equal(seen.rejectedA.code, 'EBUSY');
  assert.equal(seen.delivered, 'run');
  assert.deepEqual(
    seen.eventsB.map((event) => event.t),
    ['user', 'run', 'text', 'run', 'end']
  );
  assert.equal(seen.eventsB[0].text, 'B1');
  assert.equal(seen.eventsB[2].delta, 'B done.');
  assert.deepEqual(seen.eventsB.at(-1), { t: 'end', reason: 'stop' });
  assert.ok(
    seen.watchedB.some((event) => event.t === 'text' && event.delta === 'B done.'),
    JSON.stringify(seen.watchedB)
  );
  assert.deepEqual(
    seen.watchedB.filter((event) => event.t === 'busy').map((event) => event.busy),
    [true, false]
  );
  assert.deepEqual(
    seen.historyB.events.filter((event) => event.t === 'user').map((event) => event.text),
    ['B1']
  );
  assert.deepEqual(seen.abortedB, { aborted: false });
  assert.deepEqual(seen.stillA, {
    status: 'running',
    queued: 0,
    shown: 'cone',
    entries: seen.transcriptBefore,
    texts: false,
  });
  for (const [op, refused] of Object.entries(seen.unknowns))
    assert.deepEqual(
      refused,
      { code: 'ENOENT', message: 'ENOENT: There is no agent cone-99.' },
      op
    );
  assert.deepEqual(
    seen.eventsA.filter((event) => event.t === 'user').map((event) => event.text),
    ['A1']
  );
  assert.deepEqual(seen.eventsA.at(-1), { t: 'end', reason: 'stop' });
  assert.match(seen.frozen, /^frozen-/);
  assert.deepEqual(seen.afterFreeze, {
    shown: 'cone',
    cones: [{ id: 'cone', name: seen.names.cone, status: 'idle', queued: 0 }],
  });
  for (const [op, refused] of Object.entries(seen.frozenB))
    assert.deepEqual(refused, { code: 'ENOENT', message: 'ENOENT: There is no agent cone-2.' }, op);
});

test('cones are listed only on the owner seat', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await page.evaluate(async () => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const owner = await startAgent({
      worker: () => new Worker('/dist-test/main-worker.js', { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const listed = (connection) =>
      remoteControl(connection)
        .cones()
        .then(
          (cones) => cones,
          (error) => error.code
        );
    const owned = await owner.connect();
    const view = await owner.connect({ readOnly: true });
    const control = await owner.connect({ pages: false });
    const seats = {
      owner: await listed(owned),
      view: await listed(view),
      control: await listed(control),
    };
    await view.close();
    await control.close();
    await owner.release();
    return seats;
  });
  assert.deepEqual(seen.owner.shown, 'cone');
  assert.deepEqual(
    seen.owner.cones.map(({ id, status }) => [id, status]),
    [['cone', 'idle']]
  );
  assert.equal(seen.view, 'EOPNOTSUPP');
  assert.equal(seen.control, 'EOPNOTSUPP');
});
