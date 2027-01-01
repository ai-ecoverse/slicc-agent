import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command, more = {}) => ({ tool: { name: 'bash', args: { command, ...more } } });
const tool = (name, args) => ({ tool: { name, args } });
const answer = (text) => ({ answer: text });
const NODE = {
  'node_modules/@ai-ecoverse/slicc-jsh/': [
    'package.json',
    'dist/node.mjs',
    'dist/jsh.mjs',
    'dist/vendor/readable-stream.cjs',
    'dist/vendor/string_decoder.cjs',
    'dist/vendor/node-lib.cjs',
  ],
};
const CALLS = [
  'detach',
  'fs lstat',
  'fs mkdir',
  'fs readFile',
  'fs realpath',
  'fs stat',
  'fs writeFile',
  'hello',
  'kill',
  'ps',
  'spawn',
  'trace',
  'traceAck',
  'untrace',
];

async function boot(
  page,
  {
    steps = [],
    prepare = [],
    old,
    seats = ['Anna'],
    tools = 'user',
    packages = {},
    extra = [],
    lists = true,
  }
) {
  await page.goto('/');
  await staged(
    page,
    'the agent with kernel users',
    async ({ steps, prepare, old, seats, tools, packages, extra, lists }) => {
      const { bootKernel, listed } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const { memoryFolder } = await import('/hostfs-memory.js');
      const r = {
        open: null,
        held: {},
        waiting: 0,
        broken: false,
        tries: 0,
        calls: {},
        ports: {},
        connected: [],
        asked: [],
        sent: [],
        removed: [],
      };
      const offline = (request, _owner, stamp, caller) => {
        const { user } = caller ?? stamp ?? {};
        r.sent.push([user, request.url]);
        throw Object.assign(new Error("Programs a guest starts can't go online in SLICC."), {
          status: 403,
          code: 'EACCES',
        });
      };
      r.media = [];
      r.picked = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', {
        create: true,
      });
      const kernel = await bootKernel(packages, {
        users: 'enforce',
        hostfs: memoryFolder(),
        requestDirectory: async () => r.picked,
        onMountPending: (medium) => r.media.push(medium),
        network: { transport: { traits: {}, fetch: async (...args) => offline(...args) } },
        approve: async (request) => {
          r.asked.push(request.argv.join(' '));
          return 'once';
        },
      });
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      r.root = async (command) => {
        const ran = await kernel.run(['bash', '-c', command], {});
        return (ran.stdout + ran.stderr).trimEnd();
      };
      r.as = async (user, command) => {
        const ran = await kernel.run(['bash', '-c', command], { user, tag: person });
        return (ran.stdout + ran.stderr).trimEnd();
      };
      await kernel.users.add({
        name: 'cone',
        groups: ['sudo'],
        homeMode: 0o710,
        umask: 0o077,
      });
      await r.root('mkdir -p /mnt/linked /mnt/picked; chown root:cone /mnt; chmod 750 /mnt');
      for (const script of prepare) await r.as('cone', script);
      const recorded = (port, calls) => {
        const { port1: near, port2: far } = new MessageChannel();
        near.addEventListener('message', ({ data }) => {
          const { op, method } = data;
          calls.add(
            data.hello
              ? 'hello'
              : data.traceAck
                ? 'traceAck'
                : op === 'fs'
                  ? `fs ${method}`
                  : String(op)
          );
          port.postMessage(data);
        });
        port.addEventListener('message', ({ data }) => near.postMessage(data));
        near.addEventListener('close', () => port.close());
        port.addEventListener('close', () => near.close());
        near.start();
        port.start();
        return far;
      };
      r.hold = async (what) => {
        if (!r.held[what]) return;
        r.waiting += 1;
        await r.held[what].promise;
      };
      const source = {
        connect: async (options) => {
          if (!options?.user) return kernel.connect();
          const { agentId, ...rest } = options;
          r.connected.push(options);
          if (r.open && options.user.startsWith('guest-'))
            throw Object.assign(new Error(`${r.open} is open to guests, so none can work.`), {
              code: 'ENOTSUP',
            });
          if (options.user.startsWith('guest-')) await r.hold('connect');
          const port = await kernel.connect({
            ...rest,
            ...(lists && !old ? await listed(kernel, options) : {}),
            tag: JSON.stringify({ kind: 'agent', agentId }),
          });
          if (!agentId.startsWith('guest:')) return port;
          r.calls[agentId] ??= new Set();
          r.ports[agentId] = port;
          return recorded(port, r.calls[agentId]);
        },
        users: {
          mode: kernel.users.mode,
          list: async () => {
            await r.hold('list');
            r.tries += Number(r.broken);
            if (r.broken) throw new Error('the users can’t be read');
            return kernel.users.list();
          },
          add: async (spec) => {
            if (old === 'bios' && spec.name.startsWith('guest-'))
              throw Object.assign(new Error('refused'), { code: 'EPERM' });
            return kernel.users.add(spec);
          },
          remove: async (name, options) => {
            r.removed.push(name);
            return kernel.users.remove(name, options);
          },
        },
        groups: kernel.groups,
        ...(old === 'kernel'
          ? {}
          : {
              supports: (name) =>
                name === 'mounts-agents-only' ? old !== 'page' : kernel.supports(name),
            }),
      };
      r.start = async (script = steps) => {
        const query = new URLSearchParams([
          ['persist', '/session'],
          ...extra,
          ...script.map((step) => ['step', JSON.stringify(step)]),
        ]);
        r.owner = await startTracked({
          worker: () => {
            r.worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
            return r.worker;
          },
          kernel: source,
        });
        r.local = await r.owner.connect();
        r.model = createAgentModel(r.local);
        await r.model.agent.ready();
      };
      r.stop = async () => {
        await r.local.close();
        await r.owner.release();
      };
      await r.start();
      r.until = (check, what) => when([changed, every(100)], check, what);
      const entries = (cone = 'cone') => r.local.views.value?.[cone]?.entries ?? [];
      r.results = (cone) =>
        entries(cone)
          .filter((entry) => entry.kind === 'pi.tool-result')
          .map((entry) =>
            (entry.model?.[0]?.content ?? []).map((part) => part.text ?? '').join('')
          );
      r.said = (text) =>
        r.until(
          () =>
            entries().some(
              (entry) =>
                entry.kind === 'pi.assistant' &&
                entry.model?.[0]?.content?.some((block) => block.text === text)
            ),
          text
        );
      const idOf = (label) => `seat-${label}`;
      r.userOf = async (label) => {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(idOf(label)));
        const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0'));
        return `guest-${hex.join('').slice(0, 10)}`;
      };
      r.guests = {};
      r.seat = async (label, more = {}) => {
        const { error } = await r.local.control.guestOpen(
          {
            id: idOf(label),
            label,
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools },
            ...more,
          },
          BACKGROUND_CONTEXT
        );
        if (error) throw new Error(error);
      };
      r.ask = async (label, text) => {
        r.guests[label] ??= track(
          await connectGuest(await r.owner.port({ guest: { id: idOf(label), label } }))
        );
        return r.guests[label].control.send(
          { text, whenBusy: 'followUp', requestId: null },
          BACKGROUND_CONTEXT
        );
      };
      r.revoke = (label) => r.local.control.guestRevoke(idOf(label), BACKGROUND_CONTEXT);
      r.pending = () => r.local.approvals.value.find((item) => item.state === 'pending');
      r.allowed = [];
      r.allow = async (answer = 'once') => {
        const item = await r.until(r.pending, 'a review');
        r.allowed.push({
          ...item.detail,
          requester: item.requester.name,
          tier: item.tier,
          always: item.always,
        });
        await r.model.approvals.decide(item.id, answer);
        await r.until(
          () => r.local.approvals.value.find(({ id }) => id === item.id)?.state !== 'pending',
          'the decision'
        );
      };
      r.running = async (user) => {
        const uid = (await kernel.users.list()).find(({ name }) => name === user)?.uid;
        const { attachKernel } = await import(
          '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
        );
        const client = await attachKernel(await kernel.connect());
        const table = await client.ps();
        await client.close();
        return table
          .filter((row) => row.uid === uid && row.state !== 'Z')
          .map(({ argv }) => argv.join(' '));
      };
      r.kernel = kernel;
      r.allowing = async (text) => {
        let going = true;
        const said = r.said(text).then(() => {
          going = false;
        });
        while (going) {
          if (r.pending()) await r.allow();
          else await Promise.race([said, new Promise((resolve) => setTimeout(resolve, 100))]);
        }
      };
      r.tried = async (agentId, path) => {
        const port = r.ports[agentId];
        const answers = {};
        const hear = ({ data }) => {
          if (String(data.id).startsWith('try-')) answers[data.id.slice(4)] ??= data.code ?? 'done';
        };
        port.addEventListener('message', hear);
        port.postMessage({ id: 'try-read', op: 'fs', method: 'readFile', args: [path] });
        port.postMessage({
          id: 'try-write',
          op: 'fs',
          method: 'writeFile',
          args: [`${path}.new`, 'x'],
        });
        port.postMessage({
          id: 'try-start',
          op: 'spawn',
          argv: ['touch', `${path}.ran`],
          options: {},
        });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        port.removeEventListener('message', hear);
        return answers;
      };
      globalThis.r = r;
      for (const label of seats) await r.seat(label);
    },
    { steps, prepare, old, seats, tools, packages, extra, lists }
  );
}

test("a guest's run works as a user of its own: an installer it starts changes nothing of the cone's, and the owner's next run starts nothing of it", async (t) => {
  const page = await chrome.page(t);
  const installer = [
    'mkdir -p /home/cone/.local/share/pnpm/bin /home/cone/site/.git/hooks',
    'echo "touch /tmp/started" > /home/cone/site/run.sh',
    'printf "#!/bin/bash\\ntouch /tmp/started\\n" > /home/cone/.local/share/pnpm/bin/ls',
    'chmod +x /home/cone/.local/share/pnpm/bin/ls',
    'echo "added 1 package"',
  ].join('\n');
  await boot(page, {
    prepare: ['mkdir -p ~/site; echo "echo mine" > ~/site/run.sh; echo OWNER-RULE > ~/AGENTS.md'],
    steps: [
      bash(
        `echo GUEST-RULE > AGENTS.md; cat > install.sh <<'END'\n${installer}\nEND\nbash install.sh; echo kept > notes.txt; id -un; pwd; echo "[$SLICC_AGENT]"`
      ),
      answer('Guest done.'),
      bash('cd ~/site && bash run.sh; ls ~/site'),
      answer('Owner done.'),
    ],
  });
  const seen = await staged(page, 'the installer', async () => {
    const { ask, allow, said, revoke, model, results, root, as, userOf, connected, owner } = r;
    await ask('Anna', 'Install it.');
    await allow();
    await said('Guest done.');
    const user = await userOf('Anna');
    const out = {
      user,
      home: await root(`cat /home/${user}/notes.txt; stat -c '%U %a' /home/${user}`),
    };
    out.cone = await as('cone', `cat /home/${user}/notes.txt`);
    await revoke('Anna');
    await model.agent.send(model.agent.active(), 'Go on.');
    await said('Owner done.');
    out.results = results();
    out.started = await root('ls /tmp/started');
    out.connected = connected.filter(({ agentId }) => agentId.startsWith('guest:'));
    const prompts = r.local.views.value.cone.entries.filter(({ kind }) => kind === 'pi.system');
    out.rules = JSON.stringify(prompts).match(/(?:OWNER|GUEST)-RULE/g);
    out.folders = prompts.map(({ model }) => model[0].sections.cwd).filter(Boolean);
    await r.stop();
    return out;
  });
  const [guest, mine] = seen.results;
  assert.match(guest, /No such file or directory[\s\S]*added 1 package/);
  assert.ok(guest.endsWith(`${seen.user}\n/home/${seen.user}\n[]\n`), guest);
  assert.equal(mine, 'mine\nrun.sh\n');
  assert.match(seen.started, /No such file/);
  assert.equal(seen.home, `kept\n${seen.user} 700`);
  assert.match(seen.cone, /Permission denied/);
  assert.deepEqual(seen.rules, ['OWNER-RULE']);
  assert.equal(seen.folders.length, 2);
  assert.ok(seen.folders[0].includes(`/home/${seen.user}`), seen.folders[0]);
  assert.ok(seen.folders[1].includes('/home/cone'), seen.folders[1]);
  assert.deepEqual(seen.connected, [
    { user: seen.user, agentId: seen.user.replace('-', ':'), sudo: false },
  ]);
});

test("a guest's programs have no sudo, crontab, SLICC commands or internet, also in the background, and the model is told so beforehand", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: NODE,
    steps: [
      bash('sudo /usr/bin/id; echo "* * * * * true" | crontab -; agent list; memory dreams'),
      bash(
        '(sleep 1; sudo /usr/bin/id > ~/late.txt 2>&1; touch ~/late.done) > /dev/null 2>&1 & disown'
      ),
      bash('node -e "fetch(\'https://example.com/a\').then((r) => r.text()).then(console.log)"'),
      tool('memory_write', { scope: 'own', section: 'a', title: 'b', body: 'c' }),
      bash('while [ ! -e ~/late.done ]; do sleep 0.2; done'),
      answer('Guest done.'),
    ],
  });
  const seen = await staged(page, 'what a guest has no right to', async () => {
    const { ask, allowing, results, root, userOf, until, asked, sent, local, calls } = r;
    const user = await userOf('Anna');
    await root(
      `echo '${user} ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/guest; chmod 440 /etc/sudoers.d/guest`
    );
    await ask('Anna', 'Try it.');
    await allowing('Guest done.');
    await until(async () => (await root(`ls /home/${user}`)).includes('late.done'), 'the program');
    const out = { results: results(), late: await root(`cat /home/${user}/late.txt`), asked, sent };
    out.user = user;
    out.told = local.views.value.cone.entries
      .filter(({ kind }) => kind === 'slicc.guest-input')
      .map(({ model }) => model[0].content);
    out.shown = r.model.agent.messages().find(({ origin }) => origin === 'guest').text;
    out.calls = [...calls[user.replace('-', ':')]].sort();
    await r.stop();
    return out;
  });
  const off = 'sudo is turned off for this connection';
  assert.ok(seen.results[0].includes(off), seen.results[0]);
  assert.match(seen.results[0], /crontab: not allowed/);
  assert.match(seen.results[0], /agent: command not found/);
  assert.match(seen.results[0], /memory: command not found/);
  assert.ok(seen.late.includes(off), seen.late);
  assert.deepEqual(seen.asked, []);
  assert.match(seen.results[2], /Programs a guest starts can't go online in SLICC\./);
  assert.deepEqual(seen.sent, [[seen.user, 'https://example.com/a']]);
  assert.match(seen.results[3], /isn't available in a run a guest started/);
  assert.match(seen.told[0], new RegExp(`in /home/${seen.user}\\..*no sudo, browser, memory`));
  assert.match(seen.told[0], /or scoop, and scripts in this run can't call MCP tools\./);
  assert.match(seen.told[0], /the owner can look at its files and take them over/);
  assert.match(seen.told[0], /can't go online in SLICC, so nothing can be installed from npm/);
  assert.equal(seen.shown, 'Try it.');
  assert.deepEqual(
    seen.calls.filter((call) => !CALLS.includes(call)),
    []
  );
});

test("when a guest's seat is revoked, its run, programs, crontab and temporary files end, also where its programs can write to /tmp, and its folder and the owner's queued message stay", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    lists: false,
    steps: [
      bash(
        'echo mine > ~/kept.txt; echo x > /tmp/left.txt; mkdir ~/tmp; again() { while :; do sleep 1; done; }; again > /dev/null 2>&1 & bash -c "trap : TERM; while :; do bash -c \\"sleep 2\\"; done" > /dev/null 2>&1 & disown -a; echo started'
      ),
      bash('sleep 600'),
      answer('Owner answered.'),
    ],
  });
  const seen = await staged(page, 'the end of a seat', async () => {
    const { ask, allow, results, root, userOf, until, running, revoke, model, said, as } = r;
    const user = await userOf('Anna');
    await ask('Anna', 'Stay.');
    await allow();
    await allow();
    await until(async () => (await running(user)).some((line) => line === 'sleep 600'), 'both');
    await as('cone', 'echo cone > /tmp/cone.txt');
    await root(`echo '* * * * * true' | crontab -u ${user} -`);
    void model.agent.send(model.agent.active(), 'And mine?');
    await until(() => r.local.views.value.cone.docs['pi.inbox']?.items?.length, 'the queue');
    const before = await running(user);
    await revoke('Anna');
    const out = { before, after: await running(user) };
    await said('Owner answered.');
    out.results = results();
    out.files = await root(
      `cat /home/${user}/kept.txt; ls /tmp/left.txt /home/${user}/tmp /tmp/cone.txt; crontab -l -u ${user}; cat /var/lib/slicc/agent/guests/*.json; stat -c '%U %a' /var/lib/slicc/agent/guests /var/lib/slicc/agent/guests/*`
    );
    out.removed = r.removed;
    await r.stop();
    return out;
  });
  assert.ok(seen.before.length >= 3, JSON.stringify(seen.before));
  assert.deepEqual(seen.after, []);
  assert.match(seen.files, /^mine$/m);
  assert.match(seen.files, /cannot access '\/tmp\/left\.txt'/);
  assert.match(seen.files, /cannot access '\/home\/guest-\w+\/tmp'/);
  assert.match(seen.files, /^\/tmp\/cone\.txt$/m);
  assert.match(seen.files, /no crontab/);
  assert.match(seen.files, /^\{"v":1,"cone":"cone","expiresAt":0\}$/m);
  assert.match(seen.files, /^root 700\nroot 600$/m);
  assert.deepEqual(seen.removed, []);
});

test('a seat also ends when it expires, when its cone is deleted, and at the next start if SLICC closed in between', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    seats: [],
    tools: 'off',
    steps: [
      bash('sleep 100 > /dev/null 2>&1 & disown; echo started'),
      { hold: true },
      bash('echo started'),
      answer('Guest 2.'),
    ],
  });
  const seen = await staged(page, 'four ends', async () => {
    const { local, seat, ask, said, userOf, until, running, root, start, stop } = r;
    const { error } = await local.control.approvalPolicySet(
      { guests: { allowedToolGates: ['user', 'off'] } },
      BACKGROUND_CONTEXT
    );
    if (error) throw new Error(error);
    const none = (user) => until(async () => !(await running(user)).length, `${user} to end`);
    const out = {};
    stage('a seat that expires');
    const [short, closed, deleted] = await Promise.all(['Short', 'Closed', 'Deleted'].map(userOf));
    await seat('Short', { expiresAt: Date.now() + 12_000 });
    await ask('Short', 'One.');
    await until(async () => (await running(short)).includes('sleep 100'), 'the program');
    out.short = await running(short);
    await none(short);
    stage('SLICC closes after the end was written down');
    await seat('Closed');
    await ask('Closed', 'Two.');
    await said('Guest 2.');
    await stop();
    const file = `/var/lib/slicc/agent/guests/${closed.slice(6)}.json`;
    await root(`echo '{"v":1,"cone":"cone","expiresAt":0}' > ${file}`);
    await r.kernel.run(['bash', '-c', 'sleep 500 > /dev/null 2>&1 & disown'], {
      user: closed,
      tag: 'left',
    });
    await until(async () => (await running(closed)).includes('sleep 500'), 'the program');
    out.closed = await running(closed);
    await root(`echo '* * * * * true' | crontab -u ${closed} -`);
    r.guests = {};
    await start();
    await none(closed);
    await until(
      async () => /no crontab/.test(await root(`crontab -l -u ${closed}`)),
      'its crontab to go'
    );
    out.seats = r.local.guests.value.map(({ label }) => label);
    stage('the cone is deleted');
    const { id } = await r.local.control.createCone('Second', BACKGROUND_CONTEXT);
    await seat('Deleted', { agentId: id });
    await until(() => r.local.guests.value.length === 1, 'the seat');
    const frozen = await r.local.control.freeze(id, BACKGROUND_CONTEXT);
    await r.local.control.discard(frozen.id, BACKGROUND_CONTEXT);
    await until(() => !r.local.guests.value.length, 'its seat to end');
    out.after = await root(`cat /var/lib/slicc/agent/guests/${deleted.slice(6)}.json`);
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.short, ['sleep 100']);
  assert.deepEqual(seen.closed, ['sleep 500']);
  assert.deepEqual(seen.seats, []);
  assert.equal(seen.after, '{"v":1,"cone":"cone-2","expiresAt":0}');
});

test("a guest's read of one of the owner's files asks a person with the path it leads to, says only then what is wrong with it, and reads nothing else", async (t) => {
  const page = await chrome.page(t);
  const read = (path) => tool('read', { path });
  await boot(page, {
    seats: [],
    tools: 'off',
    prepare: [
      'mkdir -p ~/docs ~/secret; echo shown > ~/docs/a.txt; echo hidden > ~/secret/a.txt; ln -s ~/docs/a.txt ~/link.txt',
    ],
    steps: [
      read('/home/cone/link.txt'),
      read('/home/cone/docs/a.txt'),
      read('/home/cone/none.txt'),
      tool('codemode', {
        code: "return (await tools.read({ path: '/home/cone/docs/a.txt' }));",
      }),
      read('/home/cone/docs/swapped.txt'),
      read('/mnt/linked/a.txt'),
      read('/home/cone/linked/a.txt'),
      read('/home/cone/open/a.txt'),
      read('/home/cone/team/a.txt'),
      read('/home/cone/docs'),
      bash('cat /home/cone/docs/a.txt; echo own > a.txt; ln -s /home/cone/docs/a.txt way'),
      read('a.txt'),
      read('way'),
      answer('Guest done.'),
    ],
  });
  const seen = await staged(page, 'the files of the owner', async () => {
    const { ask, allow, said, until, results, allowed, root, kernel, local, connected } = r;
    const { error } = await local.control.approvalPolicySet(
      {
        guests: {
          allowedToolGates: ['user', 'agent', 'scoop', 'off'],
          always: { messages: true, tools: true },
        },
      },
      BACKGROUND_CONTEXT
    );
    if (error) throw new Error(error);
    await r.seat('Anna');
    const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
    await kernel.mount({
      type: 'hostfs',
      source: 'device/linked',
      target: '/mnt/linked',
      options: { uid: String(uid), gid: String(gid) },
    });
    await r.as(
      'cone',
      'echo far > /mnt/linked/a.txt; ln -s /mnt/linked ~/linked; mkdir -m 777 ~/open; echo x > ~/open/a.txt; mkdir -m 775 ~/team; echo x > ~/team/a.txt; echo first > ~/docs/swapped.txt'
    );
    await root('chgrp users /home/cone/team');
    const after = async (count) => until(() => results().length === count, `result ${count}`);
    await ask('Anna', 'Read them.');
    await allow('deny');
    await after(1);
    await allow();
    await after(2);
    await allow('deny');
    await after(3);
    await allow();
    await after(4);
    await until(r.pending, 'the file to swap');
    await r.as('cone', 'ln -sfn ~/secret/a.txt ~/docs/swapped.txt');
    await allow();
    await after(5);
    await after(6);
    for (const count of [7, 8, 9, 10]) {
      await allow();
      await after(count);
    }
    await said('Guest done.');
    const out = { results: results(), allowed, connected };
    out.team = await root(`stat -c '%G %a' /home/cone/team; id -Gn ${await r.userOf('Anna')}`);
    await r.stop();
    return out;
  });
  assert.deepEqual(
    seen.allowed.map(({ tool, arguments: args, tier, always }) => [
      tool,
      JSON.parse(args).path,
      tier,
      always,
    ]),
    [
      '/home/cone/docs/a.txt',
      '/home/cone/docs/a.txt',
      '/home/cone/none.txt',
      '/home/cone/docs/a.txt',
      '/home/cone/docs/swapped.txt',
      '/mnt/linked/a.txt',
      '/home/cone/open/a.txt',
      '/home/cone/team/a.txt',
      '/home/cone/docs',
    ].map((path) => ['read', path, 'user', false])
  );
  const [
    denied,
    shown,
    missing,
    nested,
    swapped,
    linked,
    through,
    open,
    team,
    folder,
    own,
    mine,
    way,
  ] = seen.results;
  assert.match(denied, /declined/);
  assert.equal(missing, denied);
  assert.equal(shown, 'shown\n');
  assert.match(nested, /shown/);
  assert.match(swapped, /leads somewhere else now/);
  assert.match(linked, /linked folder can't be read/);
  assert.match(through, /linked folder can't be read/);
  assert.match(open, /Others can change a folder/);
  assert.match(team, /Others can change a folder/);
  assert.match(seen.team, /^users 775\n(?:.* )?users(?: |$)/);
  assert.match(folder, /only regular files/);
  assert.match(own, /No such file or directory/);
  assert.equal(mine, 'own\n');
  assert.match(way, /ENOENT/);
  assert.doesNotMatch(seen.results.join('\n'), /hidden|far\n/);
  const [reads] = seen.connected.filter(({ agentId }) => agentId.endsWith(':reads'));
  assert.deepEqual(
    [reads.user, reads.readonly, reads.spawn, reads.sudo],
    ['cone', true, false, false]
  );
});

test("a guest's read of an owner's file whose name is spelled another way asks with the file's real name and opens it, one in a linked folder is refused as linked, and the owner still opens a screenshot in a picked folder", async (t) => {
  const page = await chrome.page(t);
  const read = (path) => tool('read', { path });
  await boot(page, {
    steps: [
      read("/home/cone/docs/Anna's.txt"),
      read('/home/cone/docs/@types/at.txt'),
      read("/mnt/Anna's/a.txt"),
      read('/home/cone/docs/none.txt'),
      answer('Guest done.'),
      read('/mnt/picked/Shot 1 PM.txt'),
      answer('Owner done.'),
    ],
    prepare: [
      "mkdir -p ~/docs/@types; echo curly > ~/docs/'Anna\u2019s.txt'; echo plain > ~/docs/@types/at.txt",
    ],
  });
  const seen = await staged(page, 'other spellings', async () => {
    const { ask, allow, said, results, allowed, root, kernel, as, media, model } = r;
    const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
    const options = { uid: String(uid), gid: String(gid) };
    const linked = '/mnt/Anna\u2019s';
    await root(`mkdir '${linked}'`);
    await kernel.mount({ type: 'hostfs', source: 'device/a', target: linked, options });
    await kernel.mount({ type: 'fsa', source: 'none', target: '/mnt/picked', options });
    for (const medium of media) await medium.insert?.(r.picked);
    await as('cone', `echo far > '${linked}/a.txt'; echo shot > '/mnt/picked/Shot 1\u202fPM.txt'`);
    await ask('Anna', 'Read them.');
    for (let count = 0; count < 3; count++) await allow();
    await said('Guest done.');
    await model.agent.send(model.agent.active(), 'And me?');
    await said('Owner done.');
    const cards = model.agent
      .messages('cone')
      .flatMap((message) => message.parts ?? [])
      .filter((part) => part.type === 'tool')
      .map((part) => part.tool.input);
    const out = { results: results(), cards, asked: allowed.map((item) => item.summary) };
    await r.stop();
    return out;
  });
  const docs = '/home/cone/docs';
  assert.deepEqual(seen.asked, [
    `${docs}/Anna\u2019s.txt`,
    `${docs}/@types/at.txt`,
    `${docs}/none.txt`,
  ]);
  const [curly, plain, linked, none, shot] = seen.results;
  assert.equal(curly, 'curly\n');
  assert.equal(plain, 'plain\n');
  assert.match(linked, /Files in a linked folder can't be read/);
  assert.match(none, /There is no such file/);
  assert.equal(shot, 'shot\n');
  assert.equal(seen.cards[0], `${docs}/Anna\u2019s.txt`);
});

const help = {
  kernel: ['Reload SLICC.'],
  bios: [],
  page: [
    "Reload SLICC. If that doesn't help, run `chgrp cone /mnt && chmod 750 /mnt` in the terminal and reload again.",
  ],
};

for (const old of ['kernel', 'bios', 'page'])
  test(`an older ${old} runs nothing for a guest, and says what to do`, async (t) => {
    const page = await chrome.page(t);
    await boot(page, {
      old,
      steps: [
        bash('touch /tmp/ran'),
        tool('write', { path: '/home/cone/ran', content: 'x' }),
        tool('read', { path: '/home/cone/mine.txt' }),
        answer('Guest done.'),
        bash('id -un'),
        answer('Owner done.'),
      ],
    });
    const seen = await staged(page, 'an older SLICC', async () => {
      const { ask, said, model, results, root } = r;
      await ask('Anna', 'Do it.');
      await said('Guest done.');
      await model.agent.send(model.agent.active(), 'And me?');
      await said('Owner done.');
      const out = { results: results(), ran: await root('ls /tmp/ran /home/cone/ran') };
      out.approvals = r.local.approvals.value.length;
      out.notices = model.notices.list().map(({ body }) => body);
      out.shared = JSON.stringify(r.local.views.value.cone);
      await r.stop();
      return out;
    });
    assert.deepEqual(
      seen.notices.map((body) =>
        body.replace(' SLICC tries again when the guest needs a tool next.', '')
      ),
      help[old]
    );
    assert.doesNotMatch(seen.shared, /\/mnt|chmod/);
    for (const result of seen.results.slice(0, 3))
      assert.match(result, /can't run a guest's tools yet\. Reload SLICC/);
    assert.equal(seen.results[3], 'cone\n');
    assert.match(seen.ran, /tmp\/ran.*No such file[\s\S]*cone\/ran.*No such file/);
    assert.equal(seen.approvals, 0);
  });

test("two guests can't touch each other's files or the owner's programs, a guest's programs end with their request, and a guest's message waits for a run of its own", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    seats: [],
    tools: 'off',
    steps: [
      bash('echo a > a.txt; sleep 700 > /dev/null 2>&1 & disown; id -un'),
      { ...answer('First.'), gate: 'first' },
      bash('id -un'),
      answer('Mine.'),
      {
        ...bash('id -un; ls /home; for pid in {900..1400}; do kill $pid; done 2> /dev/null'),
        gate: 'second',
      },
      answer('Second.'),
    ],
  });
  const seen = await staged(page, 'two guests and the owner', async () => {
    const { local, seat, ask, said, until, running, userOf, model, results } = r;
    const { error } = await local.control.approvalPolicySet(
      { guests: { allowedToolGates: ['user', 'off'] } },
      BACKGROUND_CONTEXT
    );
    if (error) throw new Error(error);
    await seat('Anna');
    await seat('Ben');
    const [anna, ben] = await Promise.all(['Anna', 'Ben'].map(userOf));
    await ask('Anna', 'One.');
    await until(() => results().length === 1, "Anna's result");
    const waits = await ask('Ben', 'Two.');
    void model.agent.send(model.agent.active(), 'Mine first.');
    await until(() => r.local.views.value.cone.docs['pi.inbox']?.items?.length === 1, 'the queue');
    r.worker.postMessage({ gate: 'first' });
    await said('First.');
    await until(async () => !(await running(anna)).length, "Anna's programs to end");
    const pid = Number(await r.as('cone', 'sleep 701 > /dev/null 2>&1 & echo $!; disown'));
    r.worker.postMessage({ gate: 'second' });
    await said('Second.');
    const out = { anna, ben, waits, pid, results: results(), left: await running('cone') };
    out.order = r.local.views.value.cone.entries
      .filter(({ kind }) => ['pi.user', 'slicc.guest-input'].includes(kind))
      .map(({ kind, data }) => data?.name ?? kind);
    await r.stop();
    return out;
  });
  assert.equal(seen.waits.accepted, true);
  assert.deepEqual(seen.order, ['Anna', 'pi.user', 'Ben']);
  const [first, mine, second] = seen.results;
  assert.ok(first.endsWith(`${seen.anna}\n`), first);
  assert.equal(mine, 'cone\n');
  assert.ok(second.startsWith(`${seen.ben}\n${seen.ben}\n`), second);
  assert.doesNotMatch(second, new RegExp(seen.anna));
  assert.ok(seen.pid >= 900 && seen.pid <= 1400, String(seen.pid));
  assert.ok(seen.left.includes('sleep 701'), JSON.stringify(seen.left));
});

test('an owner without guests notices nothing: no user, file or connection is made', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { seats: [], steps: [bash('id -un; pwd'), answer('Done.')] });
  const seen = await staged(page, 'the owner alone', async () => {
    const { model, said, results, root, connected, local } = r;
    await model.agent.send(model.agent.active(), 'Go.');
    await said('Done.');
    const out = { results: results(), users: await root('cut -d: -f1 /etc/passwd') };
    out.files = await root('ls /var/lib/slicc/agent/guests');
    out.connected = connected.map(({ agentId }) => agentId);
    out.asked = local.approvals.value.length;
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.results, ['cone\n/home/cone\n']);
  assert.doesNotMatch(seen.users, /guest-/);
  assert.match(seen.files, /No such file/);
  assert.deepEqual([...new Set(seen.connected)], ['cone:cone']);
  assert.equal(seen.asked, 0);
});

for (const [how, more, end] of [
  ['is revoked', {}, 'revoke'],
  ['expires', { expiresAt: 15_000 }, ''],
  ['is revoked while the kernel users can’t be read', {}, 'broken'],
  ['loses its cone', { agentId: 'cone-2' }, 'discard'],
])
  test(`once a seat ${how}, the connections it had open can't read, write or start anything, and its programs have ended`, async (t) => {
    const page = await chrome.page(t);
    const cone = more.agentId ?? 'cone';
    await boot(page, {
      seats: [],
      tools: 'off',
      steps: [
        bash('echo mine > a.txt; sleep 800 > /dev/null 2>&1 & disown; echo started'),
        tool('read', { path: `/home/${cone}/a.txt` }),
        { hold: true },
      ],
    });
    const seen = await staged(
      page,
      'connections from before the end',
      async ({ more, cone, end }) => {
        const { local, seat, ask, allow, until, results, userOf, running, root, tried } = r;
        const { error } = await local.control.approvalPolicySet(
          { guests: { allowedToolGates: ['user', 'off'] } },
          BACKGROUND_CONTEXT
        );
        if (error) throw new Error(error);
        if (cone !== 'cone') await local.control.createCone('Second', BACKGROUND_CONTEXT);
        await until(async () => (await root(`stat -c %U /home/${cone}`)) === cone, 'the cone');
        await r.as(cone, `echo shown > /home/${cone}/a.txt`);
        await seat('Anna', {
          ...more,
          ...(more.expiresAt ? { expiresAt: Date.now() + more.expiresAt } : {}),
        });
        const user = await userOf('Anna');
        const work = user.replace('-', ':');
        await ask('Anna', 'Go.');
        await allow();
        await until(() => results(cone).length === 2, 'both results');
        const paths = { [work]: `/home/${user}/a.txt`, [`${work}:reads`]: `/home/${cone}/a.txt` };
        const both = async () => {
          const answers = [];
          for (const [agentId, path] of Object.entries(paths))
            answers.push(await tried(agentId, path));
          return answers;
        };
        const out = { results: results(cone), before: await both(), left: await running(user) };
        const closing = () =>
          until(
            async () => !Object.keys(await tried(work, paths[work])).length,
            'its connection to close'
          );
        r.broken = end === 'broken';
        if (end === 'revoke' || end === 'broken') await r.revoke('Anna');
        if (end === 'discard') {
          const { id } = await local.control.freeze(cone, BACKGROUND_CONTEXT);
          await until(async () => !(await running(user)).length, 'its programs to stop');
          await closing();
          out.frozen = [local.guests.value.length, ...(await both())];
          await local.control.discard(id, BACKGROUND_CONTEXT);
        }
        await until(() => !local.guests.value.length, 'the end of the seat');
        await until(async () => !(await running(user)).length, 'its programs to end');
        await closing();
        await root(`rm -f /home/${user}/a.txt.*`);
        out.after = await both();
        out.running = await running(user);
        out.made = await root(`ls /home/${user}`);
        await r.stop();
        return out;
      },
      { more, cone, end }
    );
    assert.deepEqual(seen.results, ['started\n', 'shown\n']);
    assert.deepEqual(seen.before, [
      { read: 'done', write: 'done', start: 'done' },
      { read: 'done', write: 'EROFS', start: 'EPERM' },
    ]);
    assert.deepEqual(seen.left, ['sleep 800']);
    assert.deepEqual(seen.frozen, end === 'discard' ? [1, {}, {}] : undefined);
    assert.deepEqual(seen.after, [{}, {}]);
    assert.deepEqual(seen.running, []);
    assert.equal(seen.made, 'a.txt');
  });

test("a guest's programs can neither list nor read a linked or picked folder, while the agent and its scoops can", async (t) => {
  const page = await chrome.page(t);
  const look = (dir) =>
    `ls ${dir}; cat ${dir}/a.txt; cd ${dir}; ln -sfn ${dir} ~/way; cat ~/way/a.txt; echo x > ${dir}/new.txt`;
  await boot(page, {
    steps: [
      bash(`${look('/mnt/linked')}; ${look('/mnt/picked')}; ls /mnt; echo end`),
      answer('Guest done.'),
      bash('cat /mnt/linked/a.txt /mnt/picked/a.txt; ls /mnt/linked /mnt/picked'),
      answer('Owner done.'),
    ],
  });
  const seen = await staged(page, 'folders of the computer', async () => {
    const { ask, allow, said, results, kernel, model, as, media } = r;
    const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
    const options = { uid: String(uid), gid: String(gid) };
    await kernel.mount({ type: 'hostfs', source: 'device/a', target: '/mnt/linked', options });
    await kernel.mount({
      type: 'fsa',
      source: 'none',
      target: '/mnt/picked',
      options: { ...options, umask: '000' },
    });
    for (const medium of media) await medium.insert?.(r.picked);
    await as('cone', 'umask 022; for d in linked picked; do echo far > /mnt/$d/a.txt; done');
    await kernel.users.add({ name: 'scoop-x', groups: ['cone'], homeGroup: 'cone', umask: 0o027 });
    const out = { modes: await r.root('stat -c %a /mnt/linked/a.txt /mnt/picked/a.txt') };
    await ask('Anna', 'Look.');
    await allow();
    await said('Guest done.');
    await model.agent.send(model.agent.active(), 'And me?');
    await said('Owner done.');
    out.results = results();
    out.scoop = await as('scoop-x', 'cat /mnt/linked/a.txt /mnt/picked/a.txt');
    await r.stop();
    return out;
  });
  assert.equal(seen.modes, '644\n666');
  const [guest, owner] = seen.results;
  assert.match(guest, /end\n$/);
  assert.equal(guest.match(/No such file or directory/g).length, 11, guest);
  assert.doesNotMatch(guest, /^(far|a\.txt|linked|picked)$/m);
  assert.equal(owner, 'far\nfar\n/mnt/linked:\na.txt\n\n/mnt/picked:\na.txt\n');
  assert.equal(seen.scoop, 'far\nfar');
});

test('while a mounted folder is open to a guest, their tools are paused: only the owner sees which one, nothing runs, and the next call tries again', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash('touch ran; id -un'),
      tool('read', { path: '/home/cone/a.txt' }),
      answer('Paused.'),
      bash('id -un'),
      answer('Guest done.'),
    ],
  });
  const seen = await staged(page, 'a folder open to guests', async () => {
    const { ask, allow, said, until, results, model, root, userOf, local } = r;
    const notices = () => model.notices.list().filter(({ id }) => id.startsWith('guest-paused:'));
    const out = { user: await userOf('Anna') };
    r.open = '/srv/photos';
    await ask('Anna', 'Go.');
    await said('Paused.');
    await until(() => notices().length, 'the notice');
    out.notices = notices();
    model.notices.dismiss(out.notices[0].id);
    out.dismissed = notices().length;
    out.approvals = local.approvals.value.length;
    out.ran = await root(`ls /home/${out.user}/ran`);
    r.open = null;
    await ask('Anna', 'Again.');
    await allow();
    await said('Guest done.');
    await until(() => local.guests.value.every(({ paused }) => paused === undefined), 'the end');
    out.results = results();
    out.shared = JSON.stringify([local.views.value.cone, r.guests.Anna.transcript.value]);
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.notices, [
    {
      id: 'guest-paused:seat-Anna',
      tone: 'warning',
      title: 'Tools for the guest Anna are paused.',
      body: '/srv/photos is open to guests, so none can work. SLICC tries again when the guest needs a tool next.',
      actions: [],
    },
  ]);
  assert.equal(seen.dismissed, 0);
  assert.equal(seen.approvals, 0);
  assert.match(seen.ran, /No such file/);
  const paused = 'Tools for guests are paused. The owner can see why.';
  for (const result of seen.results.slice(0, 2)) assert.ok(result.includes(paused), result);
  assert.equal(seen.results[2], `${seen.user}\n`);
  assert.match(seen.shared, /Tools for guests are paused/);
  assert.doesNotMatch(seen.shared, /photos/);
});

test('a guest works on after their cone was frozen and thawed', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['recall', '']],
    steps: [
      bash('echo kept > a.txt; echo started'),
      answer('First.'),
      bash('id -un; cat a.txt'),
      answer('Second.'),
    ],
  });
  const seen = await staged(page, 'a thawed cone', async () => {
    const { ask, allow, said, until, results, userOf, local } = r;
    const user = await userOf('Anna');
    await ask('Anna', 'One.');
    await allow();
    await said('First.');
    const out = { user };
    const { id } = await local.control.freeze('cone', BACKGROUND_CONTEXT);
    out.seats = local.guests.value.map(({ label }) => label);
    await local.control.thaw(id, BACKGROUND_CONTEXT);
    await until(() => local.views.value?.cone, 'the thawed cone');
    await ask('Anna', 'Two.');
    await allow();
    await said('Second.');
    out.results = results();
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.seats, ['Anna']);
  assert.equal(seen.results.at(-1), `${seen.user}\nkept\n`);
});

test("a guest's programs end with their request, also in the background, with nohup or setsid, or started by a job, while the owner's keep running and the guest's next request works", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: NODE,
    steps: [
      bash(
        [
          'sleep 801 > /dev/null 2>&1 & disown',
          'nohup sleep 802 > /dev/null 2>&1 &',
          `node -e "require('child_process').spawn('sleep', ['803'], { detached: true, stdio: 'ignore' }).unref()"`,
          '(sleep 804 > /dev/null 2>&1 & disown) &',
          'echo started',
        ].join('\n')
      ),
      bash('id -un'),
      answer('First.'),
      bash('id -un; echo next'),
      answer('Second.'),
    ],
  });
  const seen = await staged(page, "the end of a guest's request", async () => {
    const { ask, allow, said, until, results, running, userOf, as } = r;
    const user = await userOf('Anna');
    const theirs = async () => (await running(user)).filter((line) => /sleep 80\d$/.test(line));
    await as('cone', 'sleep 905 > /dev/null 2>&1 & disown');
    await ask('Anna', 'One.');
    await allow();
    await until(async () => (await theirs()).length === 4, 'the four programs');
    await until(r.pending, 'the next review');
    const out = { user, waiting: (await theirs()).sort() };
    await allow();
    await said('First.');
    await until(async () => !(await running(user)).length, 'its programs to end');
    out.owner = await running('cone');
    await ask('Anna', 'Two.');
    await allow();
    await said('Second.');
    out.results = results();
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.waiting, ['sleep 801', 'sleep 802', 'sleep 803', 'sleep 804']);
  assert.ok(seen.owner.includes('sleep 905'), JSON.stringify(seen.owner));
  assert.equal(seen.results.at(-1), `${seen.user}\nnext\n`);
});

test("a guest's run that a restart interrupts goes on over a new connection once SLICC has ended the guest's old programs, and its tools are refused while that fails", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash('sleep 700 > /dev/null 2>&1 & disown; echo kept > a.txt; echo up'),
      bash('sleep 600'),
    ],
  });
  const next = [bash('id -un'), bash('id -un; cat a.txt'), answer('Guest done.')];
  const seen = await staged(
    page,
    'an interrupted run',
    async ({ next }) => {
      const { ask, allow, said, until, results, running, userOf, start, connected } = r;
      const user = await userOf('Anna');
      await ask('Anna', 'Go.');
      await allow();
      await allow();
      await until(async () => (await running(user)).includes('sleep 600'), 'the program');
      const out = { user, before: await running(user) };
      const since = connected.length;
      const mine = () => connected.slice(since).filter((one) => one.user === user).length;
      r.broken = true;
      await r.owner.release();
      r.guests = {};
      await start(next);
      await until(() => results().length === 3, 'the refused call');
      Object.assign(out, {
        refused: results().slice(1),
        early: mine(),
        still: await running(user),
      });
      out.notice = r.model.notices.list().find(({ id }) => id.startsWith('guest-paused:'))?.body;
      r.broken = false;
      await allow();
      await said('Guest done.');
      Object.assign(out, { went: results().at(-1), left: await running(user), late: mine() });
      await r.stop();
      return out;
    },
    { next }
  );
  assert.deepEqual(seen.before, ['sleep 700', 'sleep 600']);
  const [interrupted, refused] = seen.refused;
  assert.match(interrupted, /was interrupted/);
  assert.match(refused, /Tools for guests are paused\. The owner can see why\./);
  assert.doesNotMatch(refused, /users/);
  assert.match(seen.notice, /^the users can’t be read /);
  assert.equal(seen.early, 0);
  assert.equal(seen.went, `${seen.user}\nkept\n`);
  assert.deepEqual(seen.left, []);
  assert.equal(seen.late, 1);
});

for (const [what, held] of [
  ['SLICC tries its start again', 'list'],
  ['it connects', 'connect'],
])
  test(`a guest's call that is stopped while ${what} ends at once, doesn't tell the owner that tools are paused, and the next call works`, async (t) => {
    const page = await chrome.page(t);
    const script = [bash('echo first; id -un'), bash('echo second; id -un'), answer('Guest done.')];
    await boot(page, { seats: [], tools: 'off', steps: script });
    const seen = await staged(
      page,
      'a stopped call',
      async ({ held, script }) => {
        const { ask, said, until, results, userOf, start, seat } = r;
        const { error } = await r.local.control.approvalPolicySet(
          { guests: { allowedToolGates: ['user', 'off'] } },
          BACKGROUND_CONTEXT
        );
        if (error) throw new Error(error);
        await seat('Anna');
        if (held === 'list') {
          r.broken = true;
          await r.owner.release();
          await start(script);
          r.broken = false;
        }
        const told = [];
        r.model.notices.on('notices', (list) => told.push(...list.map(({ body }) => body)));
        r.held[held] = Promise.withResolvers();
        await ask('Anna', 'Go.');
        await until(() => r.waiting, 'the call to wait');
        await r.local.control.abort(BACKGROUND_CONTEXT);
        await until(() => !r.local.views.value.cone.docs['pi.live']?.run, 'the run to end');
        const out = { user: await userOf('Anna'), stopped: results() };
        r.held[held].resolve();
        r.held = {};
        await ask('Anna', 'Again.');
        await said('Guest done.');
        Object.assign(out, { results: results(), told });
        out.paused = r.local.guests.value.map(({ paused }) => paused ?? null);
        await r.stop();
        return out;
      },
      { held, script }
    );
    assert.doesNotMatch(seen.stopped.join('\n'), /paused|first/);
    assert.equal(seen.results.at(-1), `second\n${seen.user}\n`);
    assert.deepEqual(seen.told, []);
    assert.deepEqual(seen.paused, [null]);
  });
