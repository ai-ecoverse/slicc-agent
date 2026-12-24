import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const answer = (text) => ({ answer: text });
const refused = (as) => `agent: SLICC can't tell who started this program, so it can't use ${as}`;

async function boot(page, steps, { clock = false, extra = [] } = {}) {
  await page.goto('/');
  await staged(
    page,
    'the agent with kernel users',
    async ({ steps, clock, extra }) => {
      const start = new Date();
      start.setDate(start.getDate() + 1);
      start.setHours(10, 59, 0, 0);
      const base = start.getTime();
      const { agentSource, bootKernel, leftover } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel(
        {},
        {
          users: 'enforce',
          approve: async () => 'once',
          ...(clock
            ? { worker: new URL(`/clock-kernel-worker.js?now=${base}`, location.href) }
            : {}),
        }
      );
      await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      const query = new URLSearchParams([
        ['scoop-say', ''],
        ...extra,
        ...steps.map((step) => ['step', JSON.stringify(step)]),
      ]);
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
        kernel: agentSource(kernel),
      });
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const until = (check, what) => when([changed, every(100)], check, what);
      const local = await owner.connect();
      const model = createAgentModel(local);
      await model.agent.ready();
      const r = { kernel, owner, until, local, model, base };
      r.root = (command) => kernel.run(['bash', '-c', command], {});
      r.read = async (path) => (await r.root(`cat ${path} 2>/dev/null`)).stdout.trim();
      r.written = (path) => until(() => r.read(path), path);
      r.clock = (now) => new BroadcastChannel('slicc-test-clock').postMessage({ now });
      r.as = async (command, tag, mark) => {
        const client = await attachKernel(
          await kernel.connect({ user: 'cone', ...(tag ? { tag } : {}) })
        );
        const ran = await client.run(['bash', '-c', command], mark ? { tag: mark } : {});
        await client.close();
        return [ran.status, (ran.stderr || ran.stdout).trim().split('\n')[0]];
      };
      r.said = (text) =>
        until(
          () =>
            (local.views.value?.cone?.entries ?? []).some(
              (entry) =>
                entry.kind === 'pi.assistant' &&
                entry.model?.[0]?.content?.some((block) => block.text === text)
            ),
          text
        );
      r.left = (command) => leftover(kernel, command);
      r.send = (text) => model.agent.send(model.agent.active(), text);
      r.licks = () =>
        model.agent
          .messages()
          .filter((message) => message.role === 'lick')
          .map(({ channel, text, body }) => [channel, text, body]);
      r.close = async () => {
        await local.close();
        await owner.release();
      };
      await until(
        async () => (await r.root('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the control directory'
      );
      globalThis.r = r;
    },
    { steps, clock, extra }
  );
}

test("a program that can't be identified can't use SLICC's commands, while a terminal, a linked device, root and a run's own programs can", async (t) => {
  const page = await chrome.page(t);
  await boot(page, [
    bash(
      'agent list --cones > ~/run.out; (sleep 2; agent list --cones > ~/left.tmp; mv ~/left.tmp ~/left.out) > /dev/null 2>&1 & sudo agent list --cones > ~/sudo.out'
    ),
    answer('Listed.'),
  ]);
  const seen = await staged(page, 'who can use the commands', async () => {
    const { as, root, send, said, read, written, licks, close } = globalThis.r;
    const agent = JSON.stringify({ kind: 'agent', agentId: 'cone:cone' });
    const person = (where) => JSON.stringify({ kind: 'user', where });
    const refused = {};
    for (const command of [
      'agent list',
      "agent --prompt 'Say hello'",
      'agent send cone hello',
      'subagent list',
      'memory show',
      'models current',
      'freezer list',
      'gelatiere list',
      'panel tabs',
    ])
      refused[command] = await as(command);
    const out = {
      refused,
      agentTag: await as('agent list', agent),
      claims: await as('SLICC_AGENT=cone:cone agent list'),
      sudo: await as('sudo agent list'),
      help: (await as('agent help'))[0],
      marked: await as('agent list', agent, 'slicc-clean:test'),
      terminal: await as('agent list', person('terminal:1')),
      device: await as('agent list', person('follower:phone-9')),
      root: (await root('agent list')).stdout.trim(),
      rootAsCone: (await root('sudo -u cone agent list')).stdout.trim(),
    };
    await send('List the cones.');
    await said('Listed.');
    out.own = [await read('/home/cone/run.out'), await read('/home/cone/sudo.out')];
    out.left = await written('/home/cone/left.out');
    out.licks = licks().length;
    await close();
    return out;
  });
  for (const [command, given] of Object.entries(seen.refused))
    assert.deepEqual(given, [1, refused(command.split(' ')[0])], command);
  for (const given of [seen.agentTag, seen.claims, seen.sudo])
    assert.deepEqual(given, [1, refused('agent')]);
  assert.equal(seen.help, 0);
  for (const given of [seen.marked, seen.terminal, seen.device])
    assert.deepEqual(given, [0, 'no scoops']);
  assert.deepEqual([seen.root, seen.rootAsCone], ['no scoops', 'no scoops']);
  for (const listed of [...seen.own, seen.left]) assert.match(listed, /^cone\tsliccy\t/);
  assert.equal(seen.licks, 0);
});

test("a cron job SLICC can't identify keeps its cron licks and its cone is told once what else was refused, while a job from the cone's own run works, and a job that isn't in the tables is refused", async (t) => {
  const page = await chrome.page(t);
  await boot(
    page,
    [
      bash("printf '# name: own\\n0 * * * * agent list --cones > ~/own.out 2>&1\\n' | crontab -"),
      answer('Scheduled.'),
      ...Array(6).fill(answer('Noted.')),
    ],
    { clock: true }
  );
  const seen = await staged(page, 'cron jobs', async () => {
    const { as, root, read, send, said, written, clock, base, until, licks, close } = globalThis.r;
    const table = [
      '# name: old',
      '0 * * * * agent send cone --lick=cron from-old; agent list > ~/old.out 2>&1',
    ];
    await send('Schedule a listing.');
    await said('Scheduled.');
    const installed = await as(
      `(crontab -l; printf '%s\\n' ${table.map((line) => `'${line}'`).join(' ')}) | crontab -`
    );
    await until(
      async () => (await read('/var/spool/cron/stamp')).includes('old'),
      'cron to load it'
    );
    clock(base + 61_000);
    const out = {
      installed: installed[0],
      own: await written('/home/cone/own.out'),
      old: await written('/home/cone/old.out'),
    };
    const refusals = () => licks().filter(([, text]) => text.includes("can't use"));
    await until(() => refusals().length && licks().length >= 2, 'the licks');
    await root('rm /home/cone/old.out');
    clock(base + 3_661_000);
    await written('/home/cone/old.out');
    await until(() => licks().filter(([, , body]) => body === 'from-old').length >= 2, 'the next');
    out.refusals = refusals();
    out.delivered = licks().find(([, , body]) => body === 'from-old')[0];
    const cron = (job, command) =>
      as(`SLICC_CRON_JOB=${job} SLICC_CRON_DUE=2026-01-01T00:00:00Z ${command}`);
    out.missing = await cron('nowhere', 'agent send cone --lick=cron hi');
    out.webhook = await cron('old', 'agent send cone --lick=webhook --source x hi');
    await close();
    return out;
  });
  assert.equal(seen.installed, 0);
  assert.match(seen.own, /^cone\tsliccy\t/);
  assert.equal(seen.old, refused('agent'));
  assert.equal(seen.refusals.length, 1);
  assert.equal(seen.refusals[0][1], "[the cron job old can't use agent]");
  assert.match(seen.refusals[0][2], /Tell the user\./);
  assert.equal(seen.delivered, 'cron');
  assert.deepEqual(seen.missing, [1, refused('agent')]);
  assert.deepEqual(seen.webhook, [1, refused('agent')]);
});

for (const guests of [false, true])
  test(`the cone ${guests ? "can't look at the crontab in the run about a cron job SLICC can't identify, once there was a guest seat" : "looks at the crontab in the run about a cron job SLICC can't identify, if there never was a guest seat"}`, async (t) => {
    const page = await chrome.page(t);
    await boot(
      page,
      [
        bash('crontab -l > ~/looked.tmp; mv ~/looked.tmp ~/looked.out'),
        answer('Looked.'),
        ...Array(4).fill(answer('Noted.')),
      ],
      { clock: true }
    );
    const seen = await staged(
      page,
      'the run about a cron job',
      async (guests) => {
        const { root, read, said, clock, base, until, licks, local, close } = globalThis.r;
        if (guests) {
          await local.control.guestOpen(
            {
              id: 'seat-1',
              label: 'Anna',
              agentId: 'cone',
              expiresAt: null,
              gates: { messages: 'off', tools: 'user' },
            },
            BACKGROUND_CONTEXT
          );
          await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
        }
        await root("printf '# name: old\\n0 * * * * agent list\\n' | crontab -u cone -");
        await until(
          async () => (await read('/var/spool/cron/stamp')).includes('old'),
          'cron to load it'
        );
        clock(base + 61_000);
        await said('Looked.');
        const out = {
          told: licks().filter(([, text]) => text.includes("can't use")).length,
          looked: (await read('/home/cone/looked.out')).includes('agent list'),
          blocked: local.views.value.cone.entries.some(
            ({ kind, model }) =>
              kind === 'pi.tool-result' &&
              JSON.stringify(model).includes('A guest started this run')
          ),
        };
        await close();
        return out;
      },
      guests
    );
    assert.deepEqual(seen, { told: 1, looked: !guests, blocked: guests });
  });

test("a program with a guest's mark can't start a dream, change the cone's model or thaw a conversation, and can still list them, while the cone's own run can", async (t) => {
  const page = await chrome.page(t);
  const tries = (name) =>
    ['memory dream', 'models use nobody/none', 'freezer thaw frozen-9', 'freezer list']
      .map((command) => `${command} >> ~/${name}.out 2>&1; echo "= $?" >> ~/${name}.out`)
      .join('; ');
  await boot(page, [
    bash('sleep 3'),
    answer('Guest done.'),
    bash(tries('own')),
    answer('Own done.'),
  ]);
  const seen = await staged(
    page,
    "a guest's run",
    async (left) => {
      const { owner, local, model, until, send, said, read, close } = globalThis.r;
      await local.control.guestOpen(
        {
          id: 'seat-1',
          label: 'Anna',
          agentId: 'cone',
          expiresAt: null,
          gates: { messages: 'off', tools: 'user' },
        },
        BACKGROUND_CONTEXT
      );
      const port = await owner.port({ guest: { id: 'seat-1', label: 'Anna' } });
      const guest = track(await connectGuest(port));
      await guest.control.send(
        { text: 'Try them.', whenBusy: 'followUp', requestId: null },
        BACKGROUND_CONTEXT
      );
      const call = await until(
        () => local.approvals.value.find((item) => item.state === 'pending'),
        'the call'
      );
      await model.approvals.decide(call.id, 'once');
      await (await globalThis.r.left(left)).exited;
      await said('Guest done.');
      await send('Try them yourself.');
      await said('Own done.');
      const out = {
        guest: (await read('/home/cone/guest.out')).split('\n'),
        own: await read('/home/cone/own.out'),
      };
      await guest.close();
      await close();
      return out;
    },
    tries('guest')
  );
  assert.match(seen.guest.at(-2), /^cone\tcone \(live\)\t/);
  assert.deepEqual(seen.guest.toSpliced(-2, 1), [
    "agent: a guest's run can't use memory dream; the owner can",
    '= 1',
    "agent: a guest's run can't use models use; the owner can",
    '= 1',
    "agent: a guest's run can't use freezer thaw; the owner can",
    '= 1',
    '= 0',
  ]);
  assert.doesNotMatch(seen.own, /can't use/);
});

test("a scoop started as another cone with sudo -u by a program with a guest's mark has its tool calls reviewed as the guest's, and one from the cone's own run doesn't", async (t) => {
  const page = await chrome.page(t);
  const other = (name) => `sudo -u cone-2 agent --prompt 'bash touch /tmp/by-${name}'`;
  await boot(page, [
    bash(other('first')),
    answer('First done.'),
    bash('sleep 3'),
    answer('Guest done.'),
    bash(other('own')),
    answer('Own done.'),
  ]);
  const seen = await staged(
    page,
    'sudo -u from two runs',
    async (left) => {
      const { owner, local, model, until, root, send, said, close } = globalThis.r;
      await local.control.createCone('second', BACKGROUND_CONTEXT);
      await local.control.selectCone('cone', BACKGROUND_CONTEXT);
      await root(
        "echo 'NOPASSWD cone (cone-2) Cmnd *' > /etc/sudoers.d/cone && chmod 440 /etc/sudoers.d/cone"
      );
      const spool = '/var/lib/slicc/agent/requests/cone-2/in';
      await until(async () => (await root(`test -d ${spool}`)).status === 0, spool);
      await send('Ask the other cone first.');
      await said('First done.');
      await local.control.guestOpen(
        {
          id: 'seat-1',
          label: 'Anna',
          agentId: 'cone',
          expiresAt: null,
          gates: { messages: 'off', tools: 'user' },
        },
        BACKGROUND_CONTEXT
      );
      const port = await owner.port({ guest: { id: 'seat-1', label: 'Anna' } });
      const guest = track(await connectGuest(port));
      await guest.control.send(
        { text: 'Ask the other cone.', whenBusy: 'followUp', requestId: null },
        BACKGROUND_CONTEXT
      );
      const review = async (decision) => {
        const item = await until(
          () => local.approvals.value.find(({ state }) => state === 'pending'),
          'a call to review'
        );
        await model.approvals.decide(item.id, decision);
        return [item.requester.name, item.detail.summary];
      };
      const reviews = [await review('once')];
      const program = await globalThis.r.left(left);
      reviews.push(await review('deny'));
      await said('Guest done.');
      await program.exited;
      await root('agent list');
      await send('Ask it yourself.');
      await said('Own done.');
      const made = async (name) => (await root(`test -e /tmp/by-${name}`)).status === 0;
      const out = {
        reviews,
        made: [await made('first'), await made('guest'), await made('own')],
        count: local.approvals.value.length,
      };
      await guest.close();
      await close();
      return out;
    },
    other('guest')
  );
  assert.deepEqual(seen, {
    reviews: [
      ['Anna', 'sleep 3'],
      ['Anna', 'touch /tmp/by-guest'],
    ],
    made: [true, false, true],
    count: 2,
  });
});

test("a tool call whose program the kernel can't tag doesn't start", async (t) => {
  const page = await chrome.page(t);
  await boot(page, [bash('touch ~/started'), answer('Tried.')], {
    extra: [['older-kernel', 'tags']],
  });
  const seen = await staged(page, 'a kernel without tags', async () => {
    const { local, root, send, said, close } = globalThis.r;
    await send('Start it.');
    await said('Tried.');
    const result = local.views.value.cone.entries.find(({ kind }) => kind === 'pi.tool-result');
    const out = {
      text: JSON.stringify(result.model[0].content),
      started: (await root('test -e /home/cone/started')).status === 0,
    };
    await close();
    return out;
  });
  assert.match(seen.text, /tags/);
  assert.equal(seen.started, false);
});
