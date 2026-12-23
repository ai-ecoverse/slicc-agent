import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const answer = (text) => ({ answer: text });
const EARLIER = 'notice: The conversation began earlier.';

async function boot(page, options) {
  await page.goto('/');
  await staged(
    page,
    'the shared cone',
    async ({ steps = [], later = [], persist = null, setup = null, seed = null, query = null }) => {
      if (seed) {
        const seeded = await new Promise((resolve) => {
          const worker = new Worker(`/dist-test/legacy-worker.js?${seed}`, { type: 'module' });
          worker.onmessage = ({ data }) => {
            worker.terminate();
            resolve(data);
          };
        });
        if (seeded.error) throw new Error(seeded.error);
      }
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      if (setup) await kernel.run(['bash', '-c', setup], {});
      let lives = 0;
      let worker;
      const url = () => {
        lives += 1;
        if (query) return `/dist-test/agent-worker.js?${query}`;
        return `/dist-test/main-worker.js?${new URLSearchParams([
          ...(persist ? [['persist', persist]] : []),
          ...(lives === 1 ? steps : later).map((step) => ['step', JSON.stringify(step)]),
        ])}`;
      };
      const owner = await startTracked({
        worker: () => {
          worker = new Worker(url(), { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const r = { owner };
      const until = (check, what) => when([changed, every(100)], check, what);
      const shown = (model) =>
        model.agent.messages(model.agent.active()).map((message) => {
          if (message.role === 'system') return `${message.kind}: ${message.text}`;
          if (message.role === 'lick') return `lick: ${message.body}`;
          if (message.role === 'user') return `${message.origin ?? 'owner'}: ${message.text}`;
          return `agent: ${message.parts
            .map((part) =>
              part.type === 'tool'
                ? `[${part.tool.input} → ${part.tool.output.trim()}]`
                : (part.text ?? part.type)
            )
            .join(' ')}`;
        });
      const text = (value) => {
        if (value instanceof Uint8Array) return new TextDecoder().decode(value);
        if (value && typeof value === 'object') return Object.values(value).map(text).join(' ');
        return String(value);
      };
      let seats = 0;
      Object.assign(r, { until, shown });
      r.run = (command) => kernel.run(['bash', '-c', command], {});
      r.open = async () => {
        r.local = await owner.connect();
        r.model = createAgentModel(r.local);
        await r.model.agent.ready();
      };
      r.restart = async () => {
        await r.local.close();
        await owner.restart();
        await r.open();
      };
      r.mint = async () => {
        seats += 1;
        const { seat, error } = await r.local.control.guestOpen(
          {
            id: `seat-${seats}`,
            label: 'Anna',
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools: 'user' },
          },
          BACKGROUND_CONTEXT
        );
        if (error) throw new Error(error);
        return seat.id;
      };
      r.join = async (id) => {
        const port = await owner.port({ guest: { id, label: 'Anna' } });
        const guest = { sent: '' };
        port.addEventListener('message', ({ data }) => {
          guest.sent += text(data);
        });
        guest.connection = track(await connectGuest(port));
        guest.model = createAgentModel(guest.connection);
        await guest.model.agent.ready();
        guest.sees = () => shown(guest.model);
        guest.reads = (line) =>
          until(() => guest.sees().includes(line), `the guest to see ${line}`);
        return guest;
      };
      r.send = (words) =>
        r.local.control.send(
          { text: words, whenBusy: 'followUp', requestId: null, agentId: 'cone' },
          BACKGROUND_CONTEXT
        );
      r.said = (line) => until(() => shown(r.model).includes(line), `the owner to see ${line}`);
      r.gate = (name) => worker.postMessage({ gate: name });
      r.waiting = () => r.local.inventory.value.agents.find((agent) => agent.id === 'cone').queued;
      r.event = (words) =>
        until(async () => {
          const command = `agent send cone --lick=webhook --source tests ${words}`;
          const tag = JSON.stringify({ kind: 'user', where: 'terminal:1' });
          return (await kernel.run(['bash', '-c', command], { tag })).status === 0;
        }, `the event ${words}`);
      r.idle = () => !r.local.views.value.cone.docs['pi.live']?.run;
      r.ask = async (words, reply) => {
        await r.send(words);
        const lines = () => shown(r.model);
        await until(
          () =>
            lines()
              .slice(lines().indexOf(`owner: ${words}`))
              .includes(`agent: ${reply}`),
          `${reply} to ${words}`
        );
      };
      await r.open();
      globalThis.r = r;
    },
    options
  );
}

test("a guest's page gets nothing of the conversation from before the invitation, also after a reconnect, a compaction and a restart, and everything after it with the output of the owner's commands, while the owner still sees all of it", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    persist: `/.slicc/guest-view-${Date.now()}`,
    steps: [
      bash('echo early-output'),
      answer('early-answer'),
      bash('echo later-output'),
      answer('later-answer'),
      answer('guest-answer'),
      ...Array.from({ length: 3 }, () => answer('early-summary')),
    ],
    later: Array.from({ length: 4 }, () => answer('last-answer')),
  });
  const seen = await staged(page, 'a guest joins a running conversation', async () => {
    const { shown, until, mint, join, ask, said, restart } = globalThis.r;
    const { local } = globalThis.r;
    const picture =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await local.control.send(
      {
        text: 'early-ask',
        whenBusy: 'followUp',
        requestId: null,
        attachments: [
          { name: 'early.png', kind: 'image', mimeType: 'image/png', size: 70, data: picture },
        ],
      },
      BACKGROUND_CONTEXT
    );
    await said('agent: early-answer');
    const out = {};
    const first = await mint();
    const anna = await join(first);
    out.joined = anna.sees();
    const [line] = anna.model.agent.messages('cone');
    out.lineAt = line.createdAt - local.guests.value[0].createdAt;
    const long = 'Long. '.repeat(16_000);
    await ask(`later-ask ${long}`, 'later-answer');
    await anna.reads('agent: later-answer');
    await anna.model.agent.send('cone', 'guest-ask');
    await anna.reads('agent: guest-answer');
    const short = (lines) => lines.map((line) => line.replace(long, '').trim());
    out.after = short(anna.sees());
    const second = await join(await mint());
    out.second = second.sees();
    await local.control.compact(null, BACKGROUND_CONTEXT);
    await until(() => anna.sees().includes('compaction: '), 'the guest to see the compaction');
    await until(
      () => shown(globalThis.r.model).some((line) => line.includes('early-summary')),
      'the owner to have the summary'
    );
    out.compacted = short(anna.sees());
    await anna.connection.close();
    const again = await join(first);
    out.again = short(again.sees());
    out.sent = [anna.sent, second.sent, again.sent];
    await again.connection.close();
    await second.connection.close();
    await restart();
    const back = await join(first);
    const other = await join('seat-2');
    out.restarted = [short(back.sees()), other.sees()];
    await ask('last-ask', 'last-answer');
    await back.reads('agent: last-answer');
    await other.reads('agent: last-answer');
    out.last = [short(back.sees()).slice(-2), other.sees()];
    out.sent.push(back.sent, other.sent);
    out.owner = short(shown(globalThis.r.model)).map((line) => line.slice(0, 80));
    out.leaks = out.sent.map((sent) => [sent.includes('early'), sent.includes(picture)]);
    out.control = out.sent.map((sent) => sent.includes('later-output'));
    delete out.sent;
    return out;
  });
  const later = [
    'owner: later-ask',
    'agent: [echo later-output → later-output]',
    'agent: later-answer',
    'guest: guest-ask',
    'agent: guest-answer',
  ];
  const last = ['owner: last-ask', 'agent: last-answer'];
  assert.deepEqual(seen.joined, [EARLIER]);
  assert.equal(seen.lineAt, 0, 'the line has the time of the invitation');
  assert.deepEqual(seen.after, [EARLIER, ...later]);
  assert.deepEqual(seen.second, [EARLIER], 'a second seat starts at its own invitation');
  assert.deepEqual(seen.compacted, [EARLIER, ...later, 'compaction:']);
  assert.deepEqual(seen.again, seen.compacted);
  assert.deepEqual(seen.restarted, [seen.compacted, [EARLIER, 'compaction: ']]);
  assert.deepEqual(seen.last, [last, [EARLIER, 'compaction: ', ...last]]);
  assert.deepEqual(
    seen.leaks,
    seen.leaks.map(() => [false, false])
  );
  assert.deepEqual(seen.control, [true, false, true, true, false]);
  const start = seen.owner.indexOf('owner: early-ask');
  const owner = seen.owner.slice(start);
  assert.deepEqual(owner.slice(0, 8), [
    'owner: early-ask',
    'agent: [echo early-output → early-output]',
    'agent: early-answer',
    ...later,
  ]);
  assert.match(owner[8], /^compaction: /);
  assert.deepEqual(owner.slice(9), last);
});

const hooks = `mkdir -p /home/.slicc/webhooks /home/.slicc/watches /home/inbox
echo '{"message":"Tests"}' > /home/.slicc/webhooks/tests.json
echo '{"path":"~/inbox","debounce":100}' > /home/.slicc/watches/inbox.json`;

test('what had begun when a guest was invited stays away from their page: a running command, and a message and an event that still waited, while the answers and messages that follow are shown', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    setup: hooks,
    steps: [
      {
        tools: [
          bash('echo early-output; until [ -e /tmp/go ]; do sleep 0.2; done; echo early-end').tool,
          {
            name: 'codemode',
            args: { code: "await tools.bash({ command: 'echo early-nested; sleep 5' })" },
          },
        ],
      },
      ...Array.from({ length: 8 }, () => answer('next-answer')),
    ],
  });
  const seen = await staged(page, 'a guest joins a run in progress', async () => {
    const { shown, until, mint, join, send, run, event, waiting, idle, local, model } =
      globalThis.r;
    const has = (words) => shown(model).some((line) => line.includes(words));
    await send('early-ask');
    await until(() => has('→ early-output'), 'the owner to see the running command');
    await until(
      () => local.transcript.value.docs['pi.live'].nestedTools?.length,
      'the command within the code'
    );
    await send('early-queued');
    await event('early-event');
    await until(() => waiting() === 2, 'the message and the event to wait');
    const id = await mint();
    const anna = await join(id);
    const out = { joined: anna.sees(), queue: anna.model.agent.queue('cone').length };
    await event('later-event');
    await send('later-ask');
    await run('touch /tmp/go');
    for (const words of ['later-event', 'owner: later-ask'])
      await until(() => has(words), `the owner to see ${words}`);
    await anna.reads('owner: later-ask');
    await until(() => idle() && anna.sees().at(-1) === 'agent: next-answer', 'the last answer');
    out.sees = anna.sees();
    const again = await join(id);
    out.again = again.sees();
    out.owner = shown(model);
    out.leaks = [anna.sent, again.sent].map((sent) => sent.includes('early'));
    return out;
  });
  assert.deepEqual(seen.joined, [EARLIER]);
  assert.equal(seen.queue, 0);
  const others = seen.sees.filter((line) => line !== 'agent: next-answer');
  assert.deepEqual(others.toSorted(), ['lick: later-event', EARLIER, 'owner: later-ask']);
  assert.equal(seen.sees[0], EARLIER);
  assert.ok(seen.sees.length > 4, 'the answers that follow are shown');
  assert.deepEqual(seen.again, seen.sees);
  assert.deepEqual(seen.leaks, [false, false]);
  for (const words of ['owner: early-ask', 'early-end', 'early-queued', 'early-event'])
    assert.ok(
      seen.owner.some((line) => line.includes(words)),
      words
    );
});

test('an event that waited when a guest was invited and is joined by a later one stays away from their page, and the next one reaches it', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    setup: hooks,
    steps: [
      { gate: 'answer', answer: 'early-answer' },
      ...Array.from({ length: 8 }, () => answer('next-answer')),
    ],
  });
  const seen = await staged(page, 'events are joined', async () => {
    const { shown, until, mint, join, send, run, gate, waiting, idle, model } = globalThis.r;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 1500));
    const has = (words) => shown(model).some((line) => line.includes(words));
    await send('early-ask');
    await until(() => !idle(), 'the run');
    await until(async () => {
      await run('date >> /home/inbox/early-one');
      await pause();
      return waiting() === 1;
    }, 'the first event to wait');
    await run('touch /home/inbox/early-two');
    await pause();
    const anna = await join(await mint());
    await run('touch /home/inbox/joined');
    await pause();
    gate('answer');
    await until(() => has('inbox/joined') && idle(), 'the joined event');
    await run('touch /home/inbox/later');
    await until(() => anna.sees().some((line) => line.includes('inbox/later')), 'the next event');
    return {
      sees: anna.sees().filter((line) => line !== 'agent: next-answer'),
      joined: shown(model).find((line) => line.includes('inbox/joined')),
      leaks: anna.sent.includes('early'),
    };
  });
  assert.match(seen.joined, /early-two\n.*joined/);
  assert.deepEqual(seen.sees, [EARLIER, 'lick: changed /home/inbox/later']);
  assert.equal(seen.leaks, false);
});

test('a failed run and a failed compaction from before the invitation, and one still going, stay away from the guest', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      answer('early-one'),
      answer('early-two'),
      { error: 'early-failure' },
      { error: 'early-broken' },
      { gate: 'summary', answer: 'early-summary' },
    ],
  });
  const seen = await staged(page, 'a guest joins during a compaction', async () => {
    const { shown, until, mint, join, send, ask, gate, idle, local, model } = globalThis.r;
    const live = () => local.transcript.value.docs['pi.live'];
    await ask('early-ask', 'early-one');
    await ask(`early-long ${'Long. '.repeat(16_000)}`, 'early-two');
    await send('early-again');
    await until(() => idle() && live().runFailure, 'the failed run');
    await local.control.compact(null, BACKGROUND_CONTEXT);
    await until(() => live().compactionFailure, 'the failed compaction');
    await local.control.compact(null, BACKGROUND_CONTEXT);
    await until(() => live().compactions?.length, 'the compaction');
    const anna = await join(await mint());
    const out = { joined: anna.sees() };
    out.owner = [live().runFailure.detail, live().compactionFailure.error, shown(model).at(-1)];
    gate('summary');
    await until(() => anna.sees().length === 2, 'the guest to see the compaction');
    out.sees = anna.sees();
    out.leaks = anna.sent.includes('early');
    return out;
  });
  assert.deepEqual(seen.joined, [EARLIER]);
  assert.deepEqual(seen.owner, [
    'early-failure',
    'Summarization failed: early-broken',
    'compaction: ',
  ]);
  assert.deepEqual(seen.sees, [EARLIER, 'compaction: ']);
  assert.equal(seen.leaks, false);
});

test('an answer that was being written when a guest was invited reaches their page neither in part nor whole, and the next one does', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    query: new URLSearchParams([
      ['tps', '15'],
      ['answer', 'early '.repeat(50).trim()],
      ['answer', 'later-answer'],
    ]).toString(),
  });
  const seen = await staged(page, 'a guest joins while an answer is written', async () => {
    const { shown, until, mint, join, send, ask, idle, model } = globalThis.r;
    await send('early-ask');
    const last = () => shown(model).at(-1) ?? '';
    await until(() => last().startsWith('agent: early'), 'the first words');
    const anna = await join(await mint());
    const out = { joined: anna.sees(), writing: last().length };
    await until(() => idle(), 'the whole answer');
    out.written = last().length;
    await ask('later-ask', 'later-answer');
    await anna.reads('agent: later-answer');
    out.sees = anna.sees();
    out.leaks = anna.sent.includes('early');
    return out;
  });
  assert.deepEqual(seen.joined, [EARLIER]);
  assert.ok(seen.writing < seen.written, `${seen.writing} of ${seen.written}`);
  assert.deepEqual(seen.sees, [EARLIER, 'owner: later-ask', 'agent: later-answer']);
  assert.equal(seen.leaks, false);
});

test('a guest still gets nothing from before the invitation after the owner takes back a turn, or freezes and thaws the conversation, and in a new one they see everything without the line about an earlier part', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: ['early-one', 'early-two', ...Array(8).fill('later-answer')].map(answer),
  });
  const seen = await staged(page, 'the owner branches', async () => {
    const { shown, until, mint, join, ask, local, model } = globalThis.r;
    await ask('early-ask', 'early-one');
    await ask('early-mistake', 'early-two');
    const id = await mint();
    const anna = await join(id);
    const last = model.agent.messages('cone').at(-1).id;
    const back = await local.control.rewind(last, BACKGROUND_CONTEXT);
    const out = { back: back.text };
    await ask('edited-ask', 'later-answer');
    await anna.reads('owner: edited-ask');
    await until(() => anna.sees().at(-1) === 'agent: later-answer', 'the answer');
    out.edited = anna.sees();
    const frozen = await local.control.freeze('cone', BACKGROUND_CONTEXT);
    await local.control.thaw(frozen.id, BACKGROUND_CONTEXT);
    await until(() => model.agent.active() === 'cone', 'the thawed cone');
    await ask('thawed-ask', 'later-answer');
    await anna.reads('owner: thawed-ask');
    await until(() => anna.sees().at(-1) === 'agent: later-answer', 'the answer');
    out.thawed = anna.sees();
    out.owner = shown(model);
    await local.control.newChat('cone', BACKGROUND_CONTEXT);
    await until(() => !anna.sees().length, 'the guest to see the empty conversation');
    await ask('fresh-ask', 'later-answer');
    await anna.reads('agent: later-answer');
    out.fresh = anna.sees();
    out.leaks = anna.sent.includes('early');
    return out;
  });
  assert.equal(seen.back, 'early-mistake');
  const edited = [
    EARLIER,
    'notice: Its prompt is back in the composer.',
    'owner: edited-ask',
    'agent: later-answer',
  ];
  assert.deepEqual(seen.edited, edited);
  assert.deepEqual(seen.thawed, [...edited, 'owner: thawed-ask', 'agent: later-answer']);
  assert.ok(seen.owner.includes('agent: early-one'));
  assert.deepEqual(seen.fresh, ['owner: fresh-ask', 'agent: later-answer']);
  assert.equal(seen.leaks, false);
});

test('a guest seat from an older version starts at the time it was created: its guest sees what came after, not what came before', async (t) => {
  const page = await chrome.page(t);
  const directory = `/.slicc/guest-view-old-${Date.now()}`;
  const seat = {
    id: 'seat-old',
    label: 'Anna',
    agentId: 'cone',
    expiresAt: null,
    gates: { messages: 'off', tools: 'user' },
    epoch: 1,
    revoked: null,
  };
  await boot(page, {
    persist: directory,
    seed: new URLSearchParams([
      ['directory', directory],
      ['seat', JSON.stringify(seat)],
    ]).toString(),
    steps: [answer('later-answer')],
    later: [],
  });
  const seen = await staged(page, 'an older seat', async () => {
    const { shown, join, ask, restart } = globalThis.r;
    const anna = await join('seat-old');
    const out = { joined: anna.sees() };
    await ask('later-ask', 'later-answer');
    await anna.reads('agent: later-answer');
    out.sees = anna.sees();
    await anna.connection.close();
    await restart();
    const again = await join('seat-old');
    out.again = again.sees();
    out.leaks = [anna.sent, again.sent].map((sent) => /First|Seeded 1/.test(sent));
    out.owner = shown(globalThis.r.model);
    return out;
  });
  const second = [EARLIER, 'owner: Second.', 'agent: Seeded 2.'];
  assert.deepEqual(seen.joined, second);
  assert.deepEqual(seen.sees, [...second, 'owner: later-ask', 'agent: later-answer']);
  assert.deepEqual(seen.again, seen.sees);
  assert.deepEqual(seen.leaks, [false, false]);
  assert.ok(seen.owner.includes('owner: First.'));
});

for (const [agent, options, shown] of [
  ['this agent', { steps: [] }, true],
  ['this agent without accounts', { query: 'answer=Hello.' }, true],
  ['an older agent', { query: 'older-settings' }, false],
])
  test(`the page on every owner device learns whether guests see the conversation only from their invitation on: ${shown} with ${agent}`, async (t) => {
    const page = await chrome.page(t);
    await boot(page, options);
    const seen = await staged(page, 'the owner devices', async () => {
      const { owner, model } = globalThis.r;
      const out = [model.guests.fromInvite()];
      for (const more of [{ pages: false }, { pages: false, readOnly: true }]) {
        const device = track(await connectAgent(await owner.port(more)));
        const other = createAgentModel(device);
        await other.agent.ready();
        out.push(other.guests.fromInvite());
        await device.close();
      }
      return out;
    });
    assert.deepEqual(seen, [shown, shown, shown]);
  });
