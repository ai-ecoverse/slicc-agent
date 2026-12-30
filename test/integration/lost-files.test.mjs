import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });

const lost = async (t, persist, steps, begun, tps) => {
  const page = await chrome.page(t);
  await page.goto('/');
  return staged(
    page,
    'the browser closes the files',
    async (persist, steps, begun, tps) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      let worker;
      const begin = (steps) =>
        startAgent({
          worker: () => {
            worker = new Worker(
              `/dist-test/main-worker.js?${new URLSearchParams([
                ['persist', persist],
                ['cut', begun ? 'asked' : 'saved'],
                ...(tps ? [['tps', tps]] : []),
                ...steps.map((step) => ['step', JSON.stringify(step)]),
              ])}`,
              { type: 'module' }
            );
            return worker;
          },
          kernel: { connect: () => kernel.connect() },
        });
      const ask = (what) =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ [what]: port2 }, [port2]);
        });
      const marks = async () =>
        (await kernel.run(['sh', '-c', 'cat /tmp/marks 2>/dev/null'])).stdout.trim();
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const said = (connection) =>
        (connection.transcript.value?.entries ?? [])
          .filter(({ kind }) => /^pi\.(user|assistant|tool-result)$/.test(kind))
          .map(({ kind, model: [message] }) => ({
            kind: kind.slice(3),
            stop: message.stopReason ?? null,
            text:
              typeof message.content === 'string'
                ? message.content
                : message.content.map(({ type, text }) => text ?? type).join(' '),
          }));
      const owner = await begin(steps);
      const local = await owner.connect();
      void local.prompt('Go.').catch(() => undefined);
      await when(
        [every(50)],
        async () =>
          begun
            ? (await marks()).includes(begun)
            : JSON.stringify(local.transcript.value ?? {}).includes('word10'),
        'the moment'
      );
      await ask('cutOff');
      stage('nothing to go on');
      await pause(5000);
      const out = { asked: (await ask('requests')).length };
      worker.terminate();
      await owner.release();
      stage('the next start');
      const next = await begin([{ answer: 'After.' }]);
      const again = await next.connect();
      await when(
        [again.transcript],
        () => said(again).some(({ text }) => text === 'After.'),
        'the next answer'
      );
      out.askedAgain = (await ask('requests')).length;
      out.said = said(again);
      out.marks = await marks();
      await next.release();
      return out;
    },
    persist,
    steps,
    begun ?? null,
    tps ?? null
  );
};

test('when the browser closes the files while a command runs, the agent stops: it starts no other command and asks the model nothing more, and the next start does not run the command again', async (t) => {
  const seen = await lost(
    t,
    '/.slicc/test-lost-command',
    [
      bash('echo one >> /tmp/marks; sleep 2; echo two >> /tmp/marks'),
      bash('echo three >> /tmp/marks'),
      { answer: 'Never.' },
    ],
    'one'
  );
  assert.equal(seen.asked, 1);
  assert.equal(seen.askedAgain, 1);
  assert.match(seen.marks, /^one(\ntwo)?$/);
  assert.deepEqual(
    seen.said.map(({ kind }) => kind),
    ['user', 'assistant', 'tool-result', 'assistant']
  );
  assert.match(
    seen.said[2].text,
    /The agent restarted while this command ran, so its result is lost\./
  );
  assert.equal(seen.said[3].text, 'After.');
});

test('when the browser closes the files while an answer streams, the command in that answer never starts, and the next start keeps the half answer and asks the model once more', async (t) => {
  const say = Array.from({ length: 60 }, (_, n) => `word${n}`).join(' ');
  const seen = await lost(
    t,
    '/.slicc/test-lost-answer',
    [{ say, ...bash('echo three >> /tmp/marks') }, { answer: 'Never.' }],
    undefined,
    20
  );
  assert.equal(seen.asked, 1);
  assert.equal(seen.askedAgain, 1);
  assert.equal(seen.marks, '');
  assert.deepEqual(
    seen.said.map(({ kind, stop }) => [kind, stop]),
    [
      ['user', null],
      ['assistant', 'aborted'],
      ['assistant', 'stop'],
    ]
  );
  assert.match(seen.said[1].text, /^word0 word1 /);
  assert.equal(seen.said[2].text, 'After.');
});
