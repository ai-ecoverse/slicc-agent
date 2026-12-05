import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const FAKE = 'FAKE-SEND-VALUE-1';
const seeds = [{ name: 'FAKE_SEND_TOKEN', value: FAKE, placeholder: proxyId(790) }];
const step = (fields) => ['step', JSON.stringify(fields)];
const helpers = () => {
  window.startSends = async ({ seeds, query }) => {
    await import('/dist-test/page.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const until = (check, what) => when([changed, every(50)], check, what);
    const vault = fakeVault(seeds);
    const owner = await startTracked({
      worker: () => {
        const worker = new Worker(`/dist-test/failure-worker.js?${new URLSearchParams(query)}`, {
          type: 'module',
        });
        worker.postMessage({ vault: vault.port, scrub: vault.pair }, [vault.port]);
        vault.welcome({ scrub: vault.pair, locked: false });
        return worker;
      },
    });
    const local = await owner.connect();
    const ctx = BACKGROUND_CONTEXT;
    const entries = () => local.transcript.value?.entries ?? [];
    const said = (entry) => {
      const content = entry.model?.[0]?.content;
      return typeof content === 'string' ? content : (content ?? []).map((p) => p.text).join('');
    };
    const users = () =>
      entries()
        .filter((e) => e.kind === 'pi.user')
        .map(said);
    const answers = () => entries().filter((e) => e.kind === 'pi.assistant');
    const idle = () => !local.transcript.value?.docs['pi.live']?.run;
    const send = (text, context = ctx) =>
      local.control.send({ text, whenBusy: 'followUp', requestId: null }, context);
    const tracked = (promise) => {
      const out = { settled: false, value: undefined };
      out.done = promise.then(
        (value) => {
          out.settled = true;
          out.value = value;
          return value;
        },
        (error) => {
          out.settled = true;
          out.value = { error: String(error?.message ?? error) };
          return out.value;
        }
      );
      return out;
    };
    const within = (promise, ms = 3000) =>
      Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('blocked'), ms))]);
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const redacted = (text) =>
      vault.log.some((m) => m.op === 'redact' && JSON.stringify(m.texts).includes(text));
    return {
      local,
      owner,
      vault,
      until,
      ctx,
      users,
      answers,
      idle,
      send,
      tracked,
      within,
      pause,
      redacted,
    };
  };
};
async function open(t, query) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the send worker',
    async (config) => {
      window.s = await window.startSends(config);
    },
    { seeds, query }
  );
  return page;
}

test('while a send waits for its input scrub, a rewind and /secrets complete, and the send is refused once its agent has moved', async (t) => {
  const page = await open(t, [step({ answer: 'Fine.' }), step({ answer: 'Spare.' })]);
  const result = await staged(page, 'a held send input', async () => {
    const { local, owner, vault, until, ctx, users, answers, idle, send, tracked, within, pause } =
      s;
    await local.control.wait((await send('Start.')).submissionId, ctx);
    await until(() => answers().length === 1 && idle(), 'the first answer');
    const answer = answers()[0];
    vault.holdReplies('Held input');
    const held = tracked(send('Held input.'));
    await until(() => vault.heldReplies, 'the held input scrub');
    const rewound = await within(local.control.rewind(`e${answer.id}`, ctx));
    const listed = await within(send('/secrets'));
    const meanwhile = { settled: held.settled, held: vault.heldReplies };
    vault.releaseReplies();
    const response = await held.done;
    await pause(300);
    const out = { rewound, listed, meanwhile, response, users: users() };
    await owner.release();
    return out;
  });
  assert.notEqual(result.rewound, 'blocked', 'the rewind waited for the held send');
  assert.equal(result.rewound.done, true, JSON.stringify(result.rewound));
  assert.equal(result.rewound.text, 'Start.');
  assert.notEqual(result.listed, 'blocked', '/secrets waited for the held send');
  assert.equal(result.listed.accepted, true, JSON.stringify(result.listed));
  assert.deepEqual(result.meanwhile, { settled: false, held: 1 });
  assert.equal(result.response.accepted, false, JSON.stringify(result.response));
  assert.equal(result.response.error.code, 'moved');
  assert.ok(!result.users.some((text) => text.includes('Held input')), result.users.join('|'));
});

test('cancelling a send while its input scrub is held releases it and admits nothing', async (t) => {
  const page = await open(t, [step({ answer: 'Next.' }), step({ answer: 'Spare.' })]);
  const result = await staged(page, 'a cancelled held send', async () => {
    const { local, owner, vault, until, ctx, users, answers, send, tracked, within, pause } = s;
    vault.holdReplies('Cancelled input');
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
    const held = tracked(send('Cancelled input.', context));
    await until(() => vault.heldReplies, 'the held input scrub');
    cancel();
    const cancelled = await within(held.done);
    const next = await within(send('After the cancel.'));
    const still = vault.heldReplies;
    vault.releaseReplies();
    if (next !== 'blocked') await local.control.wait(next.submissionId, ctx);
    await until(() => answers().length >= 1, 'the answer');
    await pause(300);
    const out = { cancelled, next, still, users: users(), answers: answers().length };
    await owner.release();
    return out;
  });
  assert.notEqual(result.cancelled, 'blocked', 'the cancelled send did not settle');
  assert.notEqual(result.next, 'blocked', 'the next send waited for the cancelled one');
  assert.equal(result.next.accepted, true, JSON.stringify(result.next));
  assert.equal(result.still, 1, 'the cancelled scrub was still held when the next send went in');
  assert.deepEqual(result.users, ['After the cancel.']);
  assert.equal(result.answers, 1);
});

test('two sends whose scrubs finish in reverse order are admitted in the order they came', async (t) => {
  const page = await open(t, [step({ answer: 'One.' }), step({ answer: 'Two.' })]);
  const result = await staged(
    page,
    'two sends out of order',
    async (fake) => {
      const { local, owner, vault, until, ctx, users, send, tracked, within, pause, redacted } = s;
      vault.holdReplies('Slow first');
      const first = tracked(send('Slow first.'));
      await until(() => vault.heldReplies, 'the held first scrub');
      const second = tracked(send(`Quick second ${fake}.`));
      const scrubbed = await within(until(() => redacted('Quick second'), 'the second scrub'));
      await pause(300);
      const early = { first: first.settled, second: second.settled, users: users() };
      vault.releaseReplies();
      const [a, b] = await Promise.all([first.done, second.done]);
      for (const sent of [a, b]) await local.control.wait(sent.submissionId, ctx);
      const out = { scrubbed, early, a, b, users: users() };
      await owner.release();
      return out;
    },
    FAKE
  );
  assert.notEqual(
    result.scrubbed,
    'blocked',
    'the second send was not scrubbed while the first was held'
  );
  assert.deepEqual(result.early, { first: false, second: false, users: [] });
  assert.equal(result.a.accepted, true, JSON.stringify(result.a));
  assert.equal(result.b.accepted, true, JSON.stringify(result.b));
  assert.ok(Number(result.a.submissionId) < Number(result.b.submissionId));
  assert.deepEqual(result.users, ['Slow first.', `Quick second ${proxyId(790)}.`]);
});

test("a message sent from spectrum's composer whose agent rewinds while its scrub is held shows the refusal and is never delivered", async (t) => {
  const page = await chrome.page(t);
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.goto('/');
  const result = await staged(page, 'a composer send refused as moved', async () => {
    const spectrum = '/node_modules/@ai-ecoverse/slicc-spectrum/dist';
    await import(`${spectrum}/slicc-ui.js`);
    const { createDummyModel } = await import(`${spectrum}/slicc-dummy.js`);
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      ['scrub', ''],
      ['answer', 'First.'],
      ['answer', 'Spare.'],
    ]);
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
        return worker;
      },
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const app = document.createElement('slicc-app');
    app.style.cssText = 'display:block;width:100vw;height:100vh';
    document.body.style.margin = '0';
    document.body.append(app);
    app.model = { ...createDummyModel({ storage: localStorage }), ...model };
    await customElements.whenDefined('slicc-app');
    await model.agent.ready();
    const until = (check, what) => when([changed, every(50)], check, what);
    const find = (root, selector) => {
      const found = root.querySelector(selector);
      if (found) return found;
      for (const node of root.querySelectorAll('*'))
        if (node.shadowRoot) {
          const inner = find(node.shadowRoot, selector);
          if (inner) return inner;
        }
      return null;
    };
    const shownText = (root = document) => {
      const out = [];
      for (const node of root.querySelectorAll('*')) {
        if (node.shadowRoot) out.push(shownText(node.shadowRoot));
        for (const child of node.childNodes) if (child.nodeType === 3) out.push(child.textContent);
      }
      return out.join(' ');
    };
    const ask = (name) =>
      new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data }) => resolve(data);
        worker.postMessage({ [name]: channel.port2 }, [channel.port2]);
      });
    const held = () => ask('vaultHeld');
    const requests = () => ask('requests');
    const composer = () => find(document, 'slicc-composer');
    const typed = (text) => {
      composer().value = text;
      composer().send();
    };
    const view = () => connection.transcript.value;
    const answers = () => (view()?.entries ?? []).filter((e) => e.kind === 'pi.assistant');
    const idle = () => !view()?.docs['pi.live']?.run && !view()?.docs['pi.inbox']?.items?.length;
    typed('Start.');
    await until(() => answers().length === 1 && idle(), 'the first answer');
    const answer = answers()[0];
    worker.postMessage({ vaultHoldReplies: 'Held composer' });
    await held();
    typed('Held composer text.');
    const cleared = composer().value;
    await until(async () => (await held()) > 0, 'the held input scrub');
    const pause = (ms) => new Promise((resolve) => setTimeout(() => resolve('blocked'), ms));
    const rewinding = model.agent.rewind('cone', `e${answer.id}`);
    const early = await Promise.race([rewinding, pause(3000)]);
    worker.postMessage({ vaultReleaseReplies: true });
    const rewound = await rewinding;
    const MOVED = 'That agent moved to another conversation';
    const noticed = (m) => m.role === 'system' && (m.text ?? '').startsWith(MOVED);
    const shown = await Promise.race([
      until(
        () => model.agent.messages('cone').some(noticed) && shownText().includes(MOVED),
        'the shown refusal'
      ),
      pause(10000),
    ]);
    await pause(500);
    const said = (await requests()).some((request) => request.includes('Held composer text'));
    const out = {
      cleared,
      early,
      rewound,
      shown,
      users: model.agent
        .messages('cone')
        .filter((m) => m.role === 'user')
        .map((m) => m.text),
      entries: connection.transcript.value.entries.some((entry) =>
        JSON.stringify(entry.model ?? []).includes('Held composer text')
      ),
      said,
    };
    await owner.release();
    return out;
  });
  assert.equal(result.cleared, '', 'the composer kept the draft');
  assert.notEqual(result.early, 'blocked', 'the rewind waited for the held send');
  assert.deepEqual(result.rewound, { text: 'Start.' });
  assert.equal(result.shown, true, 'no refusal notice was shown');
  assert.ok(!result.users.some((text) => text?.includes('Held composer')), result.users.join('|'));
  assert.equal(result.entries, false, 'the held message reached the transcript');
  assert.equal(result.said, false, 'the held message reached the model');
});
