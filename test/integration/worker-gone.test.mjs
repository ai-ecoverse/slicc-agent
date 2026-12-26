import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const TITLE = 'The agent stopped unexpectedly';
const RELOAD = 'Reload the page to start it again.';
const NOTE = {
  severity: 'warn',
  text: 'The agent stopped while this ran. Programs it started may still be running.',
};

async function boot(t) {
  const page = await chrome.page(t);
  await page.goto('/');
  await open(page);
  return page;
}

const open = (page) =>
  staged(page, 'the page', async () => {
    const due = new Map();
    const [set, clear, now] = [setTimeout, clearTimeout, Date.now];
    let ahead = 0;
    globalThis.setTimeout = (work, ms, ...more) => {
      const id = set(work, ms, ...more);
      if (ms >= 1000) due.set(id, () => work(...more));
      return id;
    };
    globalThis.clearTimeout = (id) => {
      due.delete(id);
      clear(id);
    };
    Date.now = () => now() + ahead;
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const { attachKernel } = await import('/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js');
    const client = await attachKernel(await kernel.connect());
    const w = {
      sent: [],
      kernel,
      pass(ms) {
        ahead += ms;
        for (const [id, work] of [...due]) {
          clearTimeout(id);
          work();
        }
      },
      turn: () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => resolve();
          port2.postMessage(null);
        }),
      async start(command = 'sleep 600', held = null) {
        const step = JSON.stringify({ tool: { name: 'bash', args: { command } } });
        w.states = [];
        w.owner = await startTracked({
          worker: () => {
            w.worker = new Worker(
              `/dist-test/main-worker.js?${new URLSearchParams([['step', step]])}`,
              { type: 'module' }
            );
            const real = w.worker;
            return {
              postMessage(message, transfer) {
                w.sent.push(message);
                if (held) held.push(() => real.postMessage(message, transfer));
                else real.postMessage(message, transfer);
              },
              terminate: () => real.terminate(),
            };
          },
          kernel: { connect: () => kernel.connect() },
        });
        const states = w.states;
        w.owner.worker?.subscribe(({ gone }) => {
          states.push(gone);
        });
      },
      async run() {
        w.local = await w.owner.connect();
        w.model = createAgentModel(w.local, { storage: localStorage }).agent;
        await w.model.ready();
        await w.model.send('cone', 'Go.');
        await when([heard(w.model, 'agents', 'messages', 'message')], () => w.call(), 'the call');
        await when(
          [every(100)],
          async () => (await client.ps()).some(({ argv }) => argv?.join(' ') === 'sleep 600'),
          'the command'
        );
      },
      call: (model = w.model) =>
        model
          .messages('cone')
          .flatMap((message) => message.parts ?? [])
          .find((part) => part.type === 'tool')?.tool,
      shown(model = w.model) {
        const messages = model.messages('cone');
        const last = messages.at(-1);
        return {
          call: w.call(model)?.status,
          notes: w.call(model)?.notes ?? [],
          reply: messages.find((message) => message.parts?.some((part) => part.type === 'tool'))
            ?.status,
          last: last.role === 'system' ? [last.kind, last.title, last.text] : null,
          busy: model.busy('cone'),
          status: model.list().find((agent) => agent.id === 'cone').status,
        };
      },
      says: (gone, what) =>
        when([w.owner.worker], () => w.owner.worker.value.gone === gone, what ?? `gone: ${gone}`),
      lock: async () =>
        (await navigator.locks.query()).held.find(({ name }) => name.endsWith(w.local.serverId)),
      watched: () =>
        when(
          [every(20)],
          async () => {
            const { held, pending } = await navigator.locks.query();
            const mine = ({ name }) => name.endsWith(w.local.serverId);
            return held.some(mine) && pending.some(mine);
          },
          'the page to wait for the lock'
        ),
      async block() {
        const shared = new SharedArrayBuffer(4);
        const blocked = new Promise((resolve) => {
          w.worker.addEventListener('message', ({ data }) => data === 'blocked' && resolve());
        });
        w.worker.postMessage({ block: shared });
        await blocked;
        return () => {
          Atomics.store(new Int32Array(shared), 0, 1);
          Atomics.notify(new Int32Array(shared), 0);
        };
      },
    };
    globalThis.w = w;
  });

const GONE = {
  call: 'cancelled',
  notes: [NOTE],
  reply: 'error',
  last: ['error', TITLE, RELOAD],
  busy: false,
  status: 'error',
};
const RUNNING = {
  call: 'running',
  notes: [],
  reply: 'done',
  last: null,
  busy: true,
  status: 'working',
};

test('when the worker ends during a tool call, every view says so, followers are cut off, and restart() brings the agent back', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'the worker ends', async () => {
    const { w } = globalThis;
    await w.start();
    await w.run();
    const frame = document.createElement('iframe');
    frame.src = '/';
    await new Promise((resolve) => {
      frame.onload = resolve;
      document.body.append(frame);
    });
    const script = frame.contentDocument.createElement('script');
    script.type = 'module';
    script.textContent = `
      import '/dist-test/page.js';
      addEventListener('message', async ({ data }) => {
        const connection = await connectAgent(data);
        window.model = createAgentModel(connection, { storage: null }).agent;
        await model.ready();
        window.ready = true;
      });
      window.loaded = true;`;
    frame.contentDocument.body.append(script);
    const tab = frame.contentWindow;
    await when([every(20)], () => tab.loaded, 'the other tab');
    const port = await w.owner.port();
    tab.postMessage(port, '*', [port]);
    await when([every(20)], () => tab.ready && w.call(tab.model), 'the other tab to follow');
    let far;
    const near = bridgePort(await w.owner.port({ pages: false }), {
      write: (chunk) => queueMicrotask(() => far.receive(chunk)),
      close: () => far.end(),
    });
    far = linkEndpoint({ write: (chunk) => near.receive(chunk), close: () => near.end() });
    const follower = await connectAgent(far);
    const out = { before: w.shown(), otherBefore: w.shown(tab.model) };
    let idle = false;
    w.model.on('agents', () => {
      idle ||= !w.model.busy(w.model.active());
    });
    w.worker.terminate();
    await w.says(true);
    await follower.closed;
    await when([w.local.worker], () => w.local.worker.value.gone, 'the connection');
    await when(
      [heard(tab.model, 'agents', 'messages')],
      () => !tab.model.busy('cone'),
      'the other tab to hear'
    );
    Object.assign(out, { after: w.shown(), otherAfter: w.shown(tab.model), idle });
    out.refused = await Promise.all(
      [w.owner.port(), w.owner.connect()].map((asked) =>
        asked.then(
          () => null,
          (error) => error.message
        )
      )
    );
    const old = w.local;
    await w.owner.restart();
    out.restarted = w.owner.worker.value.gone;
    out.old = old.worker.value.gone;
    const fresh = await w.owner.connect();
    out.fresh = [fresh.worker.value.gone, fresh.serverId !== old.serverId];
    out.left = w.sent.filter(({ kernel }) => kernel).map(({ left }) => left ?? false);
    out.states = w.states;
    await w.owner.release();
    return out;
  });
  assert.deepEqual(seen.before, RUNNING);
  assert.deepEqual(seen.otherBefore, RUNNING);
  assert.deepEqual(seen.after, GONE);
  assert.deepEqual(seen.otherAfter, { ...GONE, last: ['error', TITLE, ''] });
  assert.equal(seen.idle, true, 'the agents event came once the agent was no longer busy');
  assert.deepEqual(seen.refused, Array(2).fill('the agent worker stopped unexpectedly'));
  assert.deepEqual([seen.restarted, seen.old], [false, true]);
  assert.deepEqual(seen.fresh, [false, true]);
  assert.deepEqual(seen.left, [false, false]);
  assert.deepEqual(seen.states, [false, true, false]);
});

test('a worker that is only busy is never called gone, however long the page thinks it waited', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'a busy worker', async () => {
    const { w } = globalThis;
    await w.start();
    await w.run();
    await w.watched();
    const free = await w.block();
    for (let hour = 0; hour < 5; hour++) {
      w.pass(3_600_000);
      await w.turn();
    }
    const during = w.shown();
    free();
    const id = (await w.owner.connect()).serverId;
    const out = { during, same: id === w.local.serverId, states: [...w.states] };
    await w.owner.release();
    return out;
  });
  assert.deepEqual(seen.during, RUNNING);
  assert.equal(seen.same, true);
  assert.deepEqual(seen.states, [false]);
});

test('a lock taken from a living worker is no proof: it answers and stays, and one too busy to answer is taken back', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'a stolen lock', async () => {
    const { w } = globalThis;
    await w.start();
    await w.run();
    await w.watched();
    const { name, clientId } = await w.lock();
    const steal = () => navigator.locks.request(name, { steal: true }, () => undefined);
    await steal();
    await when(
      [every(20)],
      async () => (await w.lock())?.clientId === clientId,
      'the worker to hold its lock again'
    );
    await w.watched();
    const out = { stolen: [...w.states] };
    const free = await w.block();
    await steal();
    await navigator.locks.request(name, () => undefined);
    w.pass(5_000);
    await w.says(true);
    await when([heard(w.model, 'agents')], () => !w.model.busy('cone'), 'the view to hear');
    out.busy = w.shown();
    free();
    await w.says(false);
    await when([heard(w.model, 'agents')], () => w.model.busy('cone'), 'the call to run again');
    out.back = w.shown();
    await w.watched();
    w.worker.terminate();
    await w.says(true);
    out.states = w.states;
    await w.owner.release();
    return out;
  });
  assert.deepEqual(seen.stolen, [false]);
  assert.deepEqual(seen.busy, GONE);
  assert.deepEqual(seen.back, RUNNING);
  assert.deepEqual(seen.states, [false, true, false, true]);
});

test('a worker that is still starting is not gone', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'a slow start', async () => {
    const { w } = globalThis;
    const held = [];
    await w.start('sleep 600', held);
    for (let minute = 0; minute < 5; minute++) {
      w.pass(60_000);
      await w.turn();
    }
    const starting = [...w.states];
    for (const send of held.splice(0)) send();
    held.push = (send) => send();
    w.local = await w.owner.connect();
    await w.watched();
    const up = [...w.states];
    w.worker.terminate();
    await w.says(true);
    await w.owner.release();
    return { starting, up };
  });
  assert.deepEqual(seen, { starting: [false], up: [false] });
});

test('after a dead worker, release() ends and a new startAgent begins afresh, and nothing of the old owner is heard again', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'release and start', async () => {
    const { w } = globalThis;
    await w.start();
    await w.run();
    await w.watched();
    const [old, local, states] = [w.owner, w.local, w.states];
    w.worker.terminate();
    await old.release();
    const atOnce = [old.worker.value.gone, local.worker.value.gone, states.length];
    await w.start();
    const fresh = w.owner.worker.value.gone;
    await w.run();
    const next = w.shown();
    w.worker.terminate();
    await w.says(true);
    await w.owner.release();
    await w.start();
    const again = [w.owner.worker.value.gone, (await w.owner.connect()).worker.value.gone];
    await w.owner.restart();
    await w.owner.release();
    return {
      atOnce,
      fresh,
      next,
      again,
      after: [states, local.worker.value.gone, w.states],
    };
  });
  assert.deepEqual(seen.atOnce, [false, false, 1]);
  assert.equal(seen.fresh, false);
  assert.deepEqual(seen.next, RUNNING);
  assert.deepEqual(seen.again, [false, false]);
  assert.deepEqual(seen.after, [[false], false, [false]]);
});

test('a sudo or capture request that waits when the worker ends is unavailable at once', async (t) => {
  const page = await boot(t);
  const codes = await staged(page, 'pending requests', async () => {
    const { w } = globalThis;
    await w.start();
    w.local = await w.owner.connect();
    await w.watched();
    await w.block();
    const code = (asked) =>
      asked.then(
        (answer) => `answered: ${JSON.stringify(answer)}`,
        (error) => error.code
      );
    const stamp = { users: 'enforce', user: 'cone', tag: JSON.stringify({ kind: 'user' }) };
    const asked = [
      w.owner.approve({
        ...stamp,
        id: 'ask-1',
        kind: 'sudo',
        argv: ['id'],
        cwd: '/',
        expiresAt: Date.now() + 300_000,
      }),
      w.owner.approveCapture({ kind: 'capture.screen', options: {}, stamp }),
    ].map(code);
    await w.turn();
    w.worker.terminate();
    const out = await Promise.all(asked);
    await w.owner.release();
    return out;
  });
  assert.deepEqual(codes, ['EAGAIN', 'EAGAIN']);
});

test('a reload right after the worker ended does not count as a normal close, and one with a living worker does', async (t) => {
  const page = await boot(t);
  const starts = (stop) =>
    staged(
      page,
      'a start',
      async (stop) => {
        const { w } = globalThis;
        await w.start();
        w.local = await w.owner.connect();
        await w.watched();
        const { name } = await w.lock();
        if (stop) {
          const free = navigator.locks.request(name, () => undefined);
          w.worker.terminate();
          await free;
        }
        return w.sent.find(({ kernel }) => kernel).left ?? false;
      },
      stop
    );
  const reload = async () => {
    await page.goto('/?again');
    await open(page);
  };
  const left = [await starts(false)];
  await reload();
  left.push(await starts(true));
  await reload();
  left.push(await starts(false));
  assert.deepEqual(left, [false, true, false]);
});
