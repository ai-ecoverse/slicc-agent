import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const MARK = '0b7c1f0e-1111-4222-8333-444455556666';
const SEAT = { id: 'seat-Anna', label: 'Anna', agentId: 'cone', expiresAt: null, epoch: 1 };
const seeds = (guests) => [
  ...(guests
    ? [
        [
          'seat',
          JSON.stringify({ ...SEAT, gates: { messages: 'off', tools: 'user' }, revoked: null }),
        ],
        ['taint-tag', JSON.stringify({ id: MARK, entry: [{ seat: SEAT.id, tier: 'user' }] })],
      ]
    : []),
];

async function boot(page, { guests = true, system, steps = [] } = {}) {
  await page.goto('/');
  await staged(
    page,
    'a SLICC with what earlier runs left',
    async ({ seeds, mark, system, steps }) => {
      const directory = '/session';
      const seeded = await new Promise((resolve) => {
        const query = new URLSearchParams([['directory', directory], ...seeds]);
        const worker = new Worker(`/dist-test/legacy-worker.js?${query}`, { type: 'module' });
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
      });
      if (seeded.error) throw new Error(seeded.error);
      const { bootKernel, agentSource } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      if (system) {
        const top = await navigator.storage.getDirectory();
        const etc = await top.getDirectoryHandle('etc', { create: true });
        const file = await (await etc.getFileHandle('crontab', { create: true })).createWritable();
        await file.write(system);
        await file.close();
      }
      const kernel = await bootKernel({}, { users: 'enforce' });
      await kernel.users.add({ name: 'cone', groups: ['sudo'], homeMode: 0o710, umask: 0o077 });
      const agent = (agentId) => JSON.stringify({ kind: 'agent', agentId });
      const TAGS = {
        guest: [agent('cone:cone'), `slicc-taint:${mark}`],
        clean: [agent('cone:cone'), 'slicc-clean:1'],
        none: [agent('cone:cone')],
        owner: [JSON.stringify({ kind: 'user', where: 'terminal:1' })],
      };
      const client = await attachKernel(await kernel.connect({ tag: agent('root') }));
      const plain = await attachKernel(await kernel.connect());
      const r = { kernel };
      r.root = async (command) => {
        const ran = await client.run(['bash', '-c', command], { cwd: '/' });
        return (ran.stdout + ran.stderr).trimEnd();
      };
      r.as = async (who, command, user = 'cone') => {
        const options = { user, cwd: '/', tag: TAGS[who] };
        const ran = await plain.run(['bash', '-c', command], options);
        return (ran.stdout + ran.stderr).trimEnd();
      };
      r.programs = async () =>
        (await client.ps())
          .filter(({ argv, state }) => state !== 'Z' && argv[0] === 'sleep')
          .map(({ argv }) => Number(argv[1]))
          .sort();
      r.failing = {};
      const stalling = (port) => {
        const { port1: near, port2: far } = new MessageChannel();
        near.onmessage = async ({ data, ports }) => {
          const { id, op, method, args } = data;
          const code = op === 'fs' && r.failing[`${method} ${args[0]}`];
          if (code) near.postMessage({ id, error: `${code}: ${args[0]}`, code });
          else if (op === 'fs' && method === 'writeFile' && args[0] === '/etc/crontab') {
            await plain.fs.writeFile(...args);
            near.postMessage({ id, result: true });
          } else if (!r.stalled || op !== 'ps') port.postMessage(data, [...ports]);
        };
        port.onmessage = ({ data, ports }) => near.postMessage(data, [...ports]);
        return far;
      };
      r.ask = async (text) => {
        r.guest ??= track(
          await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
        );
        await r.guest.control.send(
          { text, whenBusy: 'followUp', requestId: null },
          BACKGROUND_CONTEXT
        );
      };
      r.results = () =>
        r.local.views.value.cone.entries
          .filter(({ kind }) => kind === 'pi.tool-result')
          .map(({ model }) => model[0].content[0].text);
      r.pending = () => r.local.approvals.value.find(({ state }) => state === 'pending');
      const table = {};
      const query = new URLSearchParams([
        ['persist', directory],
        ...steps.map((step) => ['step', JSON.stringify(step)]),
      ]);
      r.start = async () => {
        const source = agentSource(kernel);
        r.owner = await startTracked({
          worker: () =>
            new Worker(`/dist-test/main-worker.js?${query}`, {
              type: 'module',
            }),
          kernel: {
            ...source,
            connect: (options) =>
              options?.user
                ? source.connect(options)
                : kernel.connect({ tag: agent('root') }).then(stalling),
          },
        });
        r.local = await r.owner.connect();
        r.model = createAgentModel(r.local, {
          storage: {
            getItem: (key) => table[key] ?? null,
            setItem: (key, value) => {
              table[key] = value;
            },
          },
        });
        await r.model.agent.ready();
      };
      r.stop = async () => {
        await r.local.close();
        await r.owner.release();
      };
      r.until = (check, what) => when([changed, every(100)], check, what);
      r.notices = () =>
        r.model.notices
          .list()
          .filter(({ id }) => id.startsWith('guest-leftovers:'))
          .map(({ id, body }) => [id.slice('guest-leftovers:'.length), body]);
      globalThis.r = r;
    },
    { seeds: seeds(guests), mark: MARK, system, steps }
  );
}

const LEAVE = [
  ['clean', 'printf "PATH=/usr/bin:/bin\\n5 0 30 2 * echo mine\\n" | crontab -'],
  ['guest', '{ crontab -l; echo "4 0 30 2 * sleep 77"; } | crontab -'],
  ['clean', '{ crontab -l; echo "6 0 30 2 * echo later"; } | crontab -'],
  ['none', '{ crontab -l; echo "7 0 30 2 * echo whose"; } | crontab -'],
  ['guest', 'sleep 1001 > /dev/null 2>&1 & disown'],
  ['none', 'sleep 1002 > /dev/null 2>&1 & disown'],
  ['clean', 'sleep 1003 > /dev/null 2>&1 & disown'],
  ['owner', 'sleep 1004 > /dev/null 2>&1 & disown'],
];

test("after the update, SLICC ends what earlier guests' runs left running, turns off their scheduled jobs, says that those in /etc/crontab it may not change are still on, and asks the owner about lines nobody is on record for", async (t) => {
  const page = await chrome.page(t);
  await boot(page, { system: '8 0 30 2 * root echo system\n' });
  const seen = await staged(
    page,
    'the first start',
    async ({ leave }) => {
      const { root, as, programs, start, stop, until, notices } = r;
      for (const [who, command] of leave) await as(who, command);
      await until(async () => (await programs()).length === 4, 'all programs');
      await root('echo PATH=/tmp/bin | crontab -');
      r.failing = { 'writeFile /etc/crontab': 'EACCES' };
      const out = { before: await programs() };
      await start();
      await until(() => notices().length, 'the notices');
      out.after = await programs();
      out.table = await root('crontab -l -u cone');
      out.system = await root('cat /etc/crontab');
      out.notices = Object.fromEntries(notices());
      out.shared = JSON.stringify(r.local.views.value.cone);
      for (const { id } of r.model.notices.list()) r.model.notices.dismiss(id);
      out.dismissed = notices();
      await stop();
      await as('owner', "crontab -l | tr -d '#' | crontab -");
      await as('none', 'sleep 1005 > /dev/null 2>&1 & disown');
      await start();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      out.again = { programs: await programs(), notices: notices() };
      out.kept = await root('crontab -l -u cone');
      await stop();
      return out;
    },
    { leave: LEAVE }
  );
  assert.deepEqual(seen.before, [1001, 1002, 1003, 1004]);
  assert.deepEqual(seen.after, [1003, 1004]);
  assert.deepEqual(seen.table.split('\n'), [
    '# PATH=/usr/bin:/bin',
    '# 5 0 30 2 * echo mine',
    '# 4 0 30 2 * sleep 77',
    '6 0 30 2 * echo later',
    '7 0 30 2 * echo whose',
  ]);
  assert.equal(seen.system, '8 0 30 2 * root echo system');
  const { programs, off, refused, unknown, ...others } = seen.notices;
  assert.deepEqual(others, {});
  assert.match(programs, /: sleep 1001; sleep 1002\. /);
  assert.match(off, /: 5 0 30 2 \* echo mine \(cone\); 4 0 30 2 \* sleep 77 \(cone\)\. /);
  assert.match(
    refused,
    /: 8 0 30 2 \* root echo system\. They still run\. To turn one off, open \/etc\/crontab in Files, choose Edit, put a # in front of its line, and choose Save\.$/
  );
  assert.match(unknown, /: 7 0 30 2 \* echo whose \(cone\); PATH=\/tmp\/bin \(root\)\. /);
  assert.doesNotMatch(seen.shared, /sleep|echo|crontab/);
  assert.deepEqual(seen.dismissed, []);
  assert.deepEqual(seen.again, { programs: [1003, 1004, 1005], notices: [] });
  assert.doesNotMatch(seen.kept, /#/);
  assert.deepEqual(page.errors, []);
});

test('a table that fails to be read or written keeps no other table from being cleaned up, and the next start tries again', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { system: '8 0 30 2 * root echo system\n' });
  const seen = await staged(page, 'two tables that fail once', async () => {
    const { root, as, programs, start, stop, until, notices } = r;
    await as('guest', 'echo "4 0 30 2 * sleep 77" | crontab -');
    await as('guest', 'echo "5 0 30 2 * sleep 78" | crontab -', 'root');
    await as('guest', 'sleep 1001 > /dev/null 2>&1 & disown');
    await until(async () => (await programs()).length === 1, 'the program');
    const state = async () => ({
      programs: await programs(),
      cone: await root('crontab -l -u cone'),
      root: await root('crontab -l'),
      system: await root('cat /etc/crontab'),
      notices: notices()
        .map(([id]) => id)
        .sort(),
    });
    r.failing = {
      'writeFile /etc/crontab': 'EIO',
      'readFile /var/spool/cron/crontabs/cone': 'EIO',
    };
    await start();
    await until(() => notices().length, 'the notices');
    const first = await state();
    await stop();
    r.failing = {};
    await start();
    await until(() => notices().some(([id]) => id === 'system'), 'the notice on the system table');
    const second = await state();
    await stop();
    return { first, second };
  });
  assert.deepEqual(seen.first, {
    programs: [],
    cone: '4 0 30 2 * sleep 77',
    root: '# 5 0 30 2 * sleep 78',
    system: '8 0 30 2 * root echo system',
    notices: ['off', 'programs'],
  });
  assert.deepEqual(seen.second, {
    programs: [],
    cone: '# 4 0 30 2 * sleep 77',
    root: '# 5 0 30 2 * sleep 78',
    system: '# 8 0 30 2 * root echo system',
    notices: ['off', 'programs', 'system'],
  });
});

test('where there never was a guest, the update ends no program, changes no scheduled job and says nothing', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { guests: false });
  const seen = await staged(page, 'an owner alone', async () => {
    const { root, as, programs, start, stop, until, notices } = r;
    await as('none', 'echo "7 0 30 2 * echo whose" | crontab -');
    await as('none', 'sleep 1002 > /dev/null 2>&1 & disown');
    await until(async () => (await programs()).length === 1, 'the program');
    await start();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const out = { programs: await programs(), notices: notices() };
    out.table = await root('crontab -l -u cone');
    await stop();
    return out;
  });
  assert.deepEqual(seen, {
    programs: [1002],
    notices: [],
    table: '7 0 30 2 * echo whose',
  });
});

test("a scoop with a guest's mark works as the guest's own user, with the owner's review", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      { tool: { name: 'bash', args: { command: 'id -un > ~/who' } } },
      { answer: 'Scoop done.' },
    ],
  });
  const seen = await staged(page, 'a marked scoop', async () => {
    const { root, as, start, stop, until } = r;
    await start();
    const said = as('guest', "SLICC_AGENT=cone:cone agent --prompt 'Look.'");
    const asked = await until(r.pending, 'the review');
    await r.model.approvals.decide(asked.id, 'once');
    const out = {
      asked: asked.detail.summary,
      said: await said,
      who: await root('cat /home/guest-*/who'),
    };
    await stop();
    return out;
  });
  assert.equal(seen.asked, 'id -un > ~/who');
  assert.equal(seen.said, 'Scoop done.');
  assert.match(seen.who, /^guest-[0-9a-f]{10}$/);
});

test("a process table that never answers doesn't hold up the start: guests' tools are refused until it answers, and what earlier guests left ends at the next start", async (t) => {
  const page = await chrome.page(t);
  const who = { tool: { name: 'bash', args: { command: 'id -un' } } };
  await boot(page, { steps: [who, { answer: 'Refused.' }, who, { answer: 'Went.' }] });
  const seen = await staged(page, 'a process table that hangs', async () => {
    const { as, programs, start, stop, until, notices, ask, results, pending } = r;
    const said = (text) =>
      until(() => JSON.stringify(r.local.views.value.cone.entries).includes(text), text);
    const user = 'guest-ce1bf45250';
    await r.kernel.users.add({ name: user, homeMode: 0o700, umask: 0o077 });
    await as('guest', 'sleep 1001 > /dev/null 2>&1 & disown');
    await as('guest', 'sleep 1002 > /dev/null 2>&1 & disown', user);
    await until(async () => (await programs()).length === 2, 'the programs');
    r.stalled = true;
    await start();
    const out = { started: await programs(), notices: notices() };
    await ask('Go.');
    await said('Refused.');
    r.stalled = false;
    await ask('Again.');
    const item = await until(pending, 'the review');
    await r.model.approvals.decide(item.id, 'once');
    await said('Went.');
    out.results = results();
    out.retried = await programs();
    await stop();
    await start();
    await until(() => notices().length, 'the notice');
    out.later = await programs();
    await stop();
    return out;
  });
  assert.deepEqual(seen.started, [1001, 1002]);
  assert.deepEqual(seen.notices, []);
  assert.match(seen.results[0], /Tools for guests are paused/);
  assert.equal(seen.results[1], 'guest-ce1bf45250\n');
  assert.deepEqual(seen.retried, [1001]);
  assert.deepEqual(seen.later, []);
});
