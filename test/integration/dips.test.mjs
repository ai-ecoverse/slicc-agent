import assert from 'node:assert/strict';
import { after, test } from 'node:test';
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
      sprinkles.dip(ref, { action: 'pick', data: { color: 'red' }, target: 'cone-9' });
      const licks = () => agent.messages().filter((message) => message.role === 'lick');
      await until(() => licks().length > 0);
      await until(() => replies().length > 1, 'the answer to the lick');
      await owner.release();
      return {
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
