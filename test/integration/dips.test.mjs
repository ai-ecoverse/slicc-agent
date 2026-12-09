import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import corpus from '@ai-ecoverse/slicc-spectrum/dip-fences.json' with { type: 'json' };
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const card = [
  'Pick one:',
  '',
  '<!--',
  '```shtml',
  '<title>Hidden</title>',
  '```',
  '-->',
  '',
  '- a list item',
  '</span>',
  '  ```shtml',
  '  <title>Swallowed</title>',
  '  ```',
  '',
  '~~~s&#x68;tml',
  '<title>Pick a color</title>',
  "<button onclick=\"slicc.lick({action: 'pick', data: {color: 'red'}})\">Red</button>",
  '~~~',
  '',
  'Or this one, still open:',
  '',
  '```shtml',
  '<button data-action="later">Later</button>',
  '    ```',
].join('\n');

const surfaced = async ({ text, picks, probe }) => {
  const { bootKernel } = await import('/kernel.js');
  await import('/dist-test/page.js');
  const kernel = await bootKernel();
  const answers = [text, ...picks.map(() => 'Noted.')]
    .map((answer) => `answer=${encodeURIComponent(answer)}`)
    .join('&');
  const owner = await startTracked({
    worker: () => new Worker(`/dist-test/main-worker.js?${answers}`, { type: 'module' }),
    kernel: { connect: () => kernel.connect() },
  });
  const { agent, sprinkles } = createAgentModel(await owner.connect(), { storage: localStorage });
  await agent.ready();
  const agentId = agent.active();
  const until = (check, what) => when([changed, every(100)], check, what);
  await agent.send(agentId, 'Go on.');
  const { id: messageId } = await until(() => {
    const list = agent.messages(agentId);
    const asked = list.findIndex((message) => message.role === 'user');
    return asked < 0
      ? undefined
      : list
          .slice(asked + 1)
          .find((message) => message.role === 'assistant' && /^e\d+$/.test(message.id));
  }, 'the reply');
  const ref = { agentId, messageId, index: 0 };
  const live = [];
  for (let index = 0; index <= probe; index++) {
    try {
      await sprinkles.dipCall({ ...ref, index }, 'getState', []);
      live.push(index);
    } catch (error) {
      if (!/there is no dip/.test(error.message)) throw error;
    }
  }
  if (live.length) await sprinkles.dipCall({ ...ref, index: live[0] }, 'setState', [{ kept: 0 }]);
  const states = [];
  for (const index of live) states.push(await sprinkles.dipCall({ ...ref, index }, 'getState', []));
  for (const index of picks) sprinkles.dip({ ...ref, index }, { action: `pick ${index}` });
  const notices = () =>
    agent
      .messages(agentId)
      .filter((message) => message.role === 'system' && message.kind === 'notice')
      .map((message) => message.text.replaceAll(`dip:${agentId}/${messageId}/`, 'REPLY/'));
  const licks = () => agent.messages(agentId).filter((message) => message.role === 'lick');
  await until(() => {
    const last = agent
      .messages(agentId)
      .filter((message) => message.role !== 'system')
      .at(-1);
    return (
      licks().length + notices().length >= picks.length &&
      last?.role === 'assistant' &&
      last.id !== 'live' &&
      !agent.busy(agentId)
    );
  }, 'the licks and their answers');
  await owner.release();
  return {
    live,
    states,
    licks: licks()
      .map(({ title, text: action }) => ({ title, action }))
      .sort((a, b) => a.action.localeCompare(b.action)),
    notices: notices().sort(),
  };
};

test('a closed dip in an assistant message, counted as spectrum counts fences, licks its cone and keeps its own state, and nothing else gets through', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'a dip in an assistant message',
    async (answer) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const answers = [answer, 'Red it is.', 'Noted.']
        .map((text) => `answer=${encodeURIComponent(text)}`)
        .join('&');
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${answers}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const model = createAgentModel(await owner.connect(), { storage: localStorage });
      const { agent, sprinkles } = model;
      await agent.ready();
      const until = (check, what = 'the state') => when([changed, every(100)], check, what);
      await agent.send(agent.active(), 'Which color?');
      const replies = () =>
        agent
          .messages()
          .filter(
            (message) =>
              message.role === 'assistant' &&
              message.id !== 'live' &&
              message.parts.some((part) => part.type === 'text')
          );
      await until(() => replies().length > 0, 'the card');
      const agentId = agent.active();
      const user = agent.messages().find((message) => message.role === 'user').id;
      const welcome = agent.messages().find((message) => message.role === 'assistant').id;
      const assistant = replies()[0].id;
      const ref = { agentId, messageId: assistant, index: 0 };
      const refused = async (call) => {
        try {
          await call();
          return 'answered';
        } catch (error) {
          return error.message;
        }
      };
      const before = await sprinkles.dipCall(ref, 'getState', []);
      await sprinkles.dipCall(ref, 'setState', [{ picked: 'red' }]);
      const kept = await sprinkles.dipCall(ref, 'getState', []);
      const files = await refused(() => sprinkles.dipCall(ref, 'readFile', ['/etc/passwd']));
      const unclosed = await refused(() => sprinkles.dipCall({ ...ref, index: 1 }, 'getState', []));
      const missing = await refused(() => sprinkles.dipCall({ ...ref, index: 2 }, 'getState', []));
      sprinkles.dip({ ...ref, index: 1 }, { action: 'later' });
      sprinkles.dip({ ...ref, index: 2 }, { action: 'ghost' });
      sprinkles.dip({ ...ref, messageId: user }, { action: 'spoof' });
      sprinkles.dip({ ...ref, messageId: welcome }, { action: 'welcome' });
      sprinkles.dip({ ...ref, agentId: 'cone-9' }, { action: 'stray' });
      sprinkles.dip(ref, { action: 'big', data: 'x'.repeat(16 * 1024) });
      sprinkles.dip(ref, { action: 'pick', data: { color: 'red' }, target: 'cone-9' });
      const notices = () =>
        agent
          .messages(agentId)
          .filter((message) => message.role === 'system' && message.kind === 'notice')
          .map((message) => message.text);
      await until(() => notices().length >= 6, 'the refusals');
      const licks = () => agent.messages().filter((message) => message.role === 'lick');
      await until(() => licks().length > 0);
      await until(() => replies().length > 1, 'the answer to the lick');
      await owner.release();
      const name = (id, index) => `dip:${agentId}/${id}/${index}`;
      return {
        notices: notices()
          .map((text) =>
            text
              .replaceAll(name(assistant, 1), 'UNCLOSED')
              .replaceAll(name(assistant, 2), 'MISSING')
              .replaceAll(name(user, 0), 'USER')
              .replaceAll(name(welcome, 0), 'WELCOME')
              .replaceAll(`dip:cone-9/${assistant}/0`, 'STRAY')
          )
          .sort(),
        before,
        kept,
        files,
        unclosed,
        missing,
        licks: licks().map(({ channel, title, text, body }) => ({ channel, title, text, body })),
      };
    },
    card
  );
  assert.equal(seen.before, null);
  assert.deepEqual(seen.kept, { picked: 'red' });
  assert.match(seen.files, /dip/i);
  assert.match(seen.unclosed, /there is no dip/);
  assert.match(seen.missing, /there is no dip/);
  assert.deepEqual(seen.notices, [
    "Couldn't send dip actions: a dip's lick carries at most 16 KB.",
    "Couldn't send dip actions: there is no dip MISSING.",
    "Couldn't send dip actions: there is no dip STRAY.",
    "Couldn't send dip actions: there is no dip UNCLOSED.",
    "Couldn't send dip actions: there is no dip USER.",
    "Couldn't send dip actions: there is no dip WELCOME.",
  ]);
  assert.deepEqual(seen.licks, [
    {
      channel: 'sprinkle',
      title: 'Pick a color',
      text: 'pick',
      body: JSON.stringify({ color: 'red' }, null, 2),
    },
  ]);
  assert.deepEqual(page.errors, []);
});

test('a composer dip and a toolbar dip lick their cone and keep their own state, and an inline dip after them keeps its place in the same count', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const text = [
    'Where should it go?',
    '',
    '```shtml=composer',
    '<title>Deploy target</title>',
    '<button data-action="deploy">Staging<small>Resets every night</small></button>',
    '```',
    '',
    '~~~shtml=toolbar',
    '<title>Harbor tools</title>',
    '<link rel="icon" href="anchor">',
    '<button data-action="refresh"><i data-lucide="refresh-cw"></i>Refresh</button>',
    '~~~',
    '',
    '```shtml',
    '<title>Pick a color</title>',
    '<button data-action="pick">Red</button>',
    '```',
  ].join('\n');
  const seen = await staged(page, 'composer, toolbar and inline dips', surfaced, {
    text,
    picks: [0, 1, 2],
    probe: 3,
  });
  assert.deepEqual(seen, {
    live: [0, 1, 2],
    states: [{ kept: 0 }, null, null],
    licks: [
      { title: 'Deploy target', action: 'pick 0' },
      { title: 'Harbor tools', action: 'pick 1' },
      { title: 'Pick a color', action: 'pick 2' },
    ],
    notices: [],
  });
  assert.deepEqual(page.errors, []);
});

test('only shtml, shtml=composer and shtml=toolbar take a place, read with escapes and references decoded as spectrum reads them, so shtml=Composer, shtml=sidebar, a backslash before a letter and an open fence are code', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const text = [
    'Some of these are dips.',
    '',
    '```shtml=Composer',
    '<title>Uppercase</title>',
    '```',
    '',
    '```shtml=sidebar',
    '<title>Sidebar</title>',
    '```',
    '',
    '```shtml=toolbars',
    '<title>Longer</title>',
    '```',
    '',
    '~~~shtml\\\\=toolbar',
    '<title>Escaped backslash</title>',
    '~~~',
    '',
    '~~~s\\html=composer',
    '<title>Not an escape</title>',
    '~~~',
    '',
    '```shtml&#61;toolbar',
    '<title>Referenced</title>',
    '```',
    '',
    '```shtml\\=composer ask',
    '<title>Escaped</title>',
    '```',
    '',
    '~~~shtml&equals;toolbar',
    '<title>Named</title>',
    '~~~',
    '',
    '```shtml',
    '<title>Inline</title>',
    '```',
    '',
    '```shtml=composer',
    '<title>Open</title>',
  ].join('\n');
  const seen = await staged(page, 'surfaces that take no place', surfaced, {
    text,
    picks: [0, 1, 2, 3, 4],
    probe: 5,
  });
  assert.deepEqual(seen, {
    live: [0, 1, 2, 3],
    states: [{ kept: 0 }, null, null, null],
    licks: [
      { title: 'Referenced', action: 'pick 0' },
      { title: 'Escaped', action: 'pick 1' },
      { title: 'Named', action: 'pick 2' },
      { title: 'Inline', action: 'pick 3' },
    ],
    notices: ["Couldn't send dip actions: there is no dip REPLY/4."],
  });
  assert.deepEqual(page.errors, []);
});

test("spectrum shows a composer fence and then an inline one as dips 0 and 1, and a real click on each licks the worker's block at that index", async (t) => {
  const page = await chrome.page(t);
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1200,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.goto('/');
  const text = [
    'Where should it go?',
    '',
    '```shtml=composer',
    '<title>Deploy target</title>',
    `<button data-action="deploy" data-action-data='{"target":"staging"}' style="display:block;width:100%;height:120px">Staging</button>`,
    '```',
    '',
    'Or pick a color:',
    '',
    '```shtml',
    '<title>Pick a color</title>',
    `<button data-action="pick" data-action-data='{"color":"red"}' style="display:block;width:100%;height:120px">Red</button>`,
    '```',
  ].join('\n');
  const shown = await staged(
    page,
    'mixed dips in spectrum',
    async (text) => {
      const spectrum = '/node_modules/@ai-ecoverse/slicc-spectrum/dist';
      await import(`${spectrum}/slicc-ui.js`);
      const { createDummyModel } = await import(`${spectrum}/slicc-dummy.js`);
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const answers = [text, 'Noted.', 'Noted.']
        .map((answer) => `answer=${encodeURIComponent(answer)}`)
        .join('&');
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${answers}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const model = createAgentModel(await owner.connect(), { storage: localStorage });
      const app = document.createElement('slicc-app');
      app.style.cssText = 'display:block;width:1200px;height:800px';
      document.body.style.margin = '0';
      document.body.append(app);
      app.model = { ...createDummyModel({ storage: localStorage }), ...model };
      await customElements.whenDefined('slicc-app');
      await model.agent.ready();
      const all = (root, selector) => [
        ...root.querySelectorAll(selector),
        ...[...root.querySelectorAll('*')].flatMap((node) =>
          node.shadowRoot ? all(node.shadowRoot, selector) : []
        ),
      ];
      const dips = () =>
        all(document, 'slicc-dip').filter(
          (dip) => dip.shadowRoot?.querySelector('iframe') && dip.height > 0
        );
      const agentId = model.agent.active();
      const heard = () =>
        model.agent
          .messages(agentId)
          .filter(
            (message) =>
              message.role === 'lick' || (message.role === 'system' && message.kind === 'notice')
          )
          .map(({ role, title, text, body }) =>
            role === 'lick' ? { title, action: text, body } : { notice: text }
          );
      globalThis.mixed = { owner, model, agentId, dips, heard };
      await model.agent.send(agentId, 'Go on.');
      await when([every(100)], () => dips().length >= 2, 'both dips drawn');
      return dips()
        .map(({ surface, index, agent, message }) => ({ surface, index, agent, message }))
        .sort((a, b) => a.index - b.index);
    },
    text
  );
  const click = async (surface, count) => {
    await page.until((surface) => {
      const dip = globalThis.mixed.dips().find((found) => found.surface === surface);
      dip?.scrollIntoView({ block: 'center' });
      return !!dip;
    }, surface);
    const box = await page.until((surface) => {
      const dip = globalThis.mixed.dips().find((found) => found.surface === surface);
      const rect = dip.shadowRoot.querySelector('iframe').getBoundingClientRect();
      const now = [rect.x, rect.y, rect.width, rect.height].join();
      globalThis.steady = globalThis.rect === now ? (globalThis.steady ?? 0) + 1 : 0;
      globalThis.rect = now;
      return globalThis.steady >= 4 && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, surface);
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.send('Input.dispatchMouseEvent', { type, ...box, button: 'left', clickCount: 1 });
    await page.until((count) => globalThis.mixed.heard().length >= count, count);
  };
  await click('composer', 1);
  await click('inline', 2);
  const heard = await staged(page, 'mixed dips in spectrum', async () => {
    const { owner, model, agentId, heard } = globalThis.mixed;
    await when(
      [changed, every(100)],
      () => {
        const last = model.agent
          .messages(agentId)
          .filter((message) => message.role !== 'system')
          .at(-1);
        return last?.role === 'assistant' && last.id !== 'live' && !model.agent.busy(agentId);
      },
      'the answers to the licks'
    );
    await owner.release();
    return heard();
  });
  const [{ agent, message }] = shown;
  assert.match(message, /^e\d+$/);
  assert.deepEqual(shown, [
    { surface: 'composer', index: 0, agent, message },
    { surface: 'inline', index: 1, agent, message },
  ]);
  assert.deepEqual(heard, [
    {
      title: 'Deploy target',
      action: 'deploy',
      body: JSON.stringify({ target: 'staging' }, null, 2),
    },
    { title: 'Pick a color', action: 'pick', body: JSON.stringify({ color: 'red' }, null, 2) },
  ]);
  assert.deepEqual(page.errors, []);
});

test("the worker finds the same live dips as spectrum in each case of spectrum's dip-fences corpus", async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'the dip-fences corpus',
    async (cases) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const steps = cases.map(
        ({ parts }) => `step=${encodeURIComponent(JSON.stringify({ parts }))}`
      );
      const owner = await startTracked({
        worker: () =>
          new Worker(`/dist-test/main-worker.js?${steps.join('&')}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const { agent, sprinkles } = createAgentModel(await owner.connect(), {
        storage: localStorage,
      });
      await agent.ready();
      const agentId = agent.active();
      const reply = (text) => {
        const list = agent.messages(agentId);
        const asked = list.findIndex((message) => message.role === 'user' && message.text === text);
        if (asked < 0) return undefined;
        return list
          .slice(asked + 1)
          .find((message) => message.role === 'assistant' && /^e\d+$/.test(message.id));
      };
      const found = [];
      for (const [at, { count }] of cases.entries()) {
        await agent.send(agentId, `case ${at}`);
        const { id: messageId } = await when(
          [changed, every(100)],
          () => reply(`case ${at}`),
          `the reply to case ${at}`
        );
        const live = [];
        for (let index = 0; index <= count; index++) {
          try {
            await sprinkles.dipCall({ agentId, messageId, index }, 'getState', []);
            live.push(index);
          } catch (error) {
            if (!/there is no dip/.test(error.message)) throw error;
          }
        }
        found.push(live);
      }
      await owner.release();
      return found;
    },
    corpus.cases
  );
  assert.deepEqual(
    seen.map((live, at) => ({ name: corpus.cases[at].name, live })),
    corpus.cases.map(({ name, dips }) => ({ name, live: dips.map((dip) => dip.index) }))
  );
});
