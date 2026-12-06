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
