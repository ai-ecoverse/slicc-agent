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
      const empty = remoteControl(connection, { agent: () => '' });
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
      const empties = {
        prompt: await window.failed(empty.prompt({ text: 'EMPTY-ID-SENTINEL' })),
        watch: await window.failed(empty.watch()),
        history: await window.failed(empty.history({ before: null })),
        abort: await window.failed(empty.abort()),
      };
      const emptyA = {
        status: row('cone').status,
        texts: JSON.stringify(connection.transcript.value.entries).includes('EMPTY-ID-SENTINEL'),
      };
      const raw = await openRawLink(await window.owner.port());
      const held = await raw.hold('remote');
      const rawAborts = {
        unknown: await held.call('abort', ['cone-99']),
        empty: await held.call('abort', ['']),
        idle: await held.call('abort', [b]),
      };
      raw.close();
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
        empties,
        emptyA,
        rawAborts,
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
  for (const [op, refused] of Object.entries(seen.empties))
    assert.deepEqual(refused, { code: 'ENOENT', message: 'ENOENT: There is no agent .' }, op);
  assert.deepEqual(seen.emptyA, { status: 'running', texts: false });
  assert.deepEqual(seen.rawAborts.unknown, {
    error: { code: 'ENOENT', message: 'There is no agent cone-99.' },
  });
  assert.deepEqual(seen.rawAborts.empty, {
    error: { code: 'ENOENT', message: 'There is no agent .' },
  });
  assert.deepEqual(seen.rawAborts.idle, { value: { aborted: false } });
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

test('cones are listed only on the owner seat, and the list always holds the cone it shows', async (t) => {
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
    const remote = remoteControl(owned);
    const lists = [];
    for (const name of ['third', 'fourth']) {
      const made = (await owned.control.createCone(name, BACKGROUND_CONTEXT)).id;
      lists.push(await remote.cones());
      const selecting = owned.control.selectCone(made, BACKGROUND_CONTEXT);
      lists.push(await remote.cones());
      await selecting;
      lists.push(await remote.cones());
    }
    await when(
      [owned.inventory, owned.agents, every(100)],
      async () => {
        const last = await remote.cones();
        lists.push(last);
        return last.shown === 'cone-3' && last.cones.length === 3;
      },
      'the last cone listed'
    );
    await owner.release();
    return { seats, lists };
  });
  assert.deepEqual(seen.seats.owner.shown, 'cone');
  assert.deepEqual(
    seen.seats.owner.cones.map(({ id, status }) => [id, status]),
    [['cone', 'idle']]
  );
  assert.equal(seen.seats.view, 'EOPNOTSUPP');
  assert.equal(seen.seats.control, 'EOPNOTSUPP');
  for (const list of seen.lists) {
    assert.ok(
      list.cones.some((cone) => cone.id === list.shown),
      JSON.stringify(list)
    );
    assert.ok(
      list.cones.every((cone) => typeof cone.name === 'string'),
      JSON.stringify(list)
    );
  }
  assert.deepEqual(
    seen.lists.at(-1).cones.map((cone) => cone.name),
    [seen.seats.owner.cones[0].name, 'third', 'fourth']
  );
});

test('a prompt to a cone that moves to another conversation before it is placed is refused, not lost', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await page.evaluate(async () => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const answers = new URLSearchParams([
      ['answer', 'First.'],
      ['answer', 'Second.'],
    ]);
    const owner = await startAgent({
      worker: () => new Worker(`/dist-test/main-worker.js?${answers}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const b = (await connection.control.createCone('second', BACKGROUND_CONTEXT)).id;
    const other = remoteControl(connection, { agent: () => b });
    const first = await other.prompt({ text: 'MOVE-FIRST' });
    for await (const _ of first.events);
    const answered = () => {
      const entries = connection.views.value[b]?.entries ?? [];
      const user = entries.findIndex((entry) => entry.kind === 'pi.user');
      return user >= 0 && entries[user + 1] ? `e${entries[user + 1].id}` : undefined;
    };
    const message = await when([connection.views, every(100)], answered, 'the first answer');
    const rewinding = connection.control.rewindAgent(b, message, BACKGROUND_CONTEXT);
    const sent = await other.prompt({ text: 'MOVE-SECOND' }).then(
      async (prompted) => {
        const events = [];
        for await (const event of prompted.events) events.push(event);
        return { events: events.map((event) => event.t) };
      },
      (error) => ({ code: error.code, message: error.message })
    );
    const rewound = await rewinding;
    const history = await other.history({ before: null });
    await owner.release();
    return {
      sent,
      rewound: rewound.done || rewound.reason,
      texts: history.events.filter((event) => event.t === 'user').map((event) => event.text),
    };
  });
  assert.equal(seen.rewound, true);
  if (seen.sent.code) {
    assert.deepEqual(seen.sent, {
      code: 'EAGAIN',
      message:
        'EAGAIN: That agent moved to another conversation before the prompt reached it, so nothing was sent.',
    });
    assert.deepEqual(seen.texts, []);
  } else {
    assert.deepEqual(seen.sent.events, ['user', 'run', 'text', 'run', 'end']);
    assert.deepEqual(seen.texts, ['MOVE-SECOND']);
  }
});
