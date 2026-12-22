import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const ALL = [
  'bash',
  'codemode',
  'edit',
  'lick_confirm',
  'lick_dismiss',
  'memory_write',
  'read',
  'tool_search',
  'workflow',
  'write',
];

const OFFERED = {
  stored: ALL,
  choosing: ['read'],
  new: ALL,
  scoop: ALL.filter((name) => name !== 'workflow'),
  reader: ['bash', 'read'],
  dream: ['memory_write'],
  again: ALL,
};

const SETTINGS = {
  memory: { extract: false },
  compaction: { idleMinutes: 0 },
  dream: { idleMinutes: 0 },
};

const READER = '---\nname: reader\ndescription: reads\ntools: read, grep\n---\nYou only read.';

const offeredIn = ({ messages }) => {
  const names = new Set();
  for (const { toolsRemoved, toolsAdded } of messages) {
    for (const { name } of toolsRemoved ?? []) names.delete(name);
    for (const { name } of toolsAdded ?? []) names.add(name);
  }
  return [...names].sort();
};

test('a cone, one stored by an earlier version, one with tools of its own choice, a scoop, a role that lists its tools and a memory dream are offered exactly these tools, also after a restart', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const requests = await staged(
    page,
    'the offered tools',
    async ({ settings, reader }) => {
      await import('/dist-test/page.js');
      stage('the seeded store');
      const directory = `/.slicc/offered-${Date.now()}`;
      const seeded = await new Promise((resolve) => {
        const worker = new Worker(`/dist-test/legacy-worker.js?directory=${directory}`, {
          type: 'module',
        });
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
      });
      if (seeded.error) throw new Error(seeded.error);
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      const sh = async (command) => {
        const done = await kernel.run(['bash', '-c', command]);
        if (done.status) throw new Error(`${command}: ${done.stdout}${done.stderr}`);
        return done.stdout;
      };
      await sh(
        [
          'mkdir -p /home/.pi/agent/agents /home/.pi/agent/memory/cone',
          `printf '%s' '${settings}' > /home/.pi/agent/settings.json`,
          `printf '%s' '${reader}' > /home/.pi/agent/agents/reader.md`,
          `printf '%s\\n' '## A' '' '### B' 'tag: user' '' 'C.' > /home/.pi/agent/memory/cone/MEMORY.md`,
        ].join(' && ')
      );
      const params = new URLSearchParams([
        ['persist', directory],
        ...Array.from({ length: 30 }, () => ['answer', 'Noted.']),
      ]);
      const asked = [];
      const start = async () => {
        let worker;
        const owner = await startTracked({
          worker: () => {
            worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
            return worker;
          },
          kernel: { connect: () => kernel.connect() },
        });
        const connection = await owner.connect();
        const ask = async (text, agentId) => {
          stage(text);
          const sent = await connection.control.send(
            { text, whenBusy: 'followUp', requestId: null, agentId },
            BACKGROUND_CONTEXT
          );
          await connection.control.wait(sent.submissionId, BACKGROUND_CONTEXT);
        };
        const collect = () =>
          new Promise((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = ({ data }) => resolve(data.map((text) => JSON.parse(text)));
            worker.postMessage({ requests: channel.port2 }, [channel.port2]);
          });
        await when([every(100)], () => connection.views.value?.[seeded.kept], 'both cones');
        return { owner, connection, ask, collect };
      };
      const first = await start();
      await first.ask('Hello, stored cone.', 'cone');
      await first.ask('Hello, choosing cone.', seeded.kept);
      const made = await first.connection.control.createCone('new', BACKGROUND_CONTEXT);
      await first.ask('Hello, new cone.', typeof made === 'string' ? made : made.id);
      await sh('agent --prompt "Hello, scoop."');
      await sh('agent --agent reader --prompt "Hello, reader."');
      await sh('memory dream');
      const has = (text) => async () =>
        (await first.collect()).some(({ messages }) => JSON.stringify(messages).includes(text));
      for (const text of ['Hello, scoop.', 'Hello, reader.', 'you were asked to dream'])
        await when([every(200)], has(text), text);
      await when(
        [every(200)],
        async () => /^done\t/m.test(await sh('memory dreams')),
        'the end of the dream'
      );
      asked.push(...(await first.collect()));
      await first.connection.close();
      await first.owner.release();
      const second = await start();
      await second.ask('Hello again, stored cone.', 'cone');
      asked.push(...(await second.collect()));
      await second.owner.release();
      return asked;
    },
    { settings: JSON.stringify(SETTINGS), reader: READER }
  );
  const last = (text) =>
    offeredIn(requests.findLast(({ messages }) => JSON.stringify(messages).includes(text)));
  const seen = {
    stored: last('Hello, stored cone.'),
    choosing: last('Hello, choosing cone.'),
    new: last('Hello, new cone.'),
    scoop: last('Hello, scoop.'),
    reader: last('Hello, reader.'),
    dream: last('you were asked to dream'),
    again: last('Hello again, stored cone.'),
  };
  assert.deepEqual(seen, OFFERED);
});
