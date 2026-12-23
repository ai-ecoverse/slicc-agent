import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());

const helpers = () => {
  const dir = async (parts, create) => {
    let handle = await navigator.storage.getDirectory();
    for (const part of parts) handle = await handle.getDirectoryHandle(part, { create });
    return handle;
  };
  window.write = async (path, text) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    const writable = await (
      await (await dir(parts, true)).getFileHandle(name, { create: true })
    ).createWritable();
    await writable.write(text);
    await writable.close();
  };
  window.read = async (path) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    try {
      return await (await (await dir(parts, false)).getFileHandle(name))
        .getFile()
        .then((file) => file.text());
    } catch {
      return null;
    }
  };
  window.codes = {};
  window.asked = [];
  const asking = (call, name) => {
    if (!name?.startsWith('dream')) return;
    const code = window.codes[`${call} ${name}`];
    window.asked.push(`${call} ${name} ${code ?? 'ok'}`);
    if (code) throw Object.assign(new Error(`${call} was refused`), { code });
  };
  window.boot = async (steps, users, prepare, extra = []) => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel(window.packages, {
      ...(users ? { users } : {}),
      ...window.folder,
    });
    window.kernel = kernel;
    window.sh = (command, user) =>
      kernel.run(
        ['bash', '-c', command],
        user ? { user, tag: JSON.stringify({ kind: 'user', where: 'terminal:1' }) } : {}
      );
    if (prepare) await window.sh(prepare);
    const params = new URLSearchParams([
      ...steps.map((step) => ['step', JSON.stringify(step)]),
      ...extra,
    ]);
    window.connected = [];
    window.owner = await startTracked({
      worker: () => {
        window.worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
        return window.worker;
      },
      kernel: users
        ? {
            connect: async ({ user, agentId } = {}) => {
              window.connected.push([user, agentId]);
              asking('connect', agentId);
              const port = await kernel.connect(user ? { user, tag: agentId } : undefined);
              return window.guard?.(port, agentId) ?? port;
            },
            users: {
              mode: kernel.users.mode,
              add: async (spec) => {
                asking('add', spec.name);
                return kernel.users.add(spec);
              },
              remove: (...args) => kernel.users.remove(...args),
              list: () => kernel.users.list(),
            },
            groups: kernel.groups,
          }
        : { connect: () => kernel.connect() },
    });
    window.connection = await window.owner.connect();
    window.model = createAgentModel(window.connection, { storage: localStorage });
    window.agent = window.model.agent;
    await window.agent.ready();
  };
  window.requests = () =>
    new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => resolve(data.map((text) => JSON.parse(text)));
      window.worker.postMessage({ requests: channel.port2 }, [channel.port2]);
    });
  window.dreams = async () => (await window.sh('memory dreams')).stdout;
  const STATE = [
    'memory dreams',
    'shopt -s globstar nullglob',
    'cd /var/lib/slicc/agent/dreams 2>/dev/null || exit 0',
    'set -- **',
    'echo "$# paths"',
    'stat -c "%n %U %a" -- */* 2>/dev/null',
    'for lock in *.pid; do read -r pid < "$lock" && echo "$lock $pid"; done',
  ].join('\n');
  const moving = (what, reached, idle = false) => {
    let seen;
    return when(
      [every(200)],
      async () => {
        const state = (await window.sh(STATE)).stdout;
        if (await reached(state)) return true;
        if (!idle && !/^(running|queued)\t/m.test(state)) throw new Error(`no ${what}:\n${state}`);
        if (state !== seen) stage(`${what}\n${state}`);
        seen = state;
        return false;
      },
      what
    );
  };
  window.dreamt = (pattern, { idle } = {}) =>
    moving(pattern, (state) => new RegExp(pattern, 'm').test(state), idle);
  window.atWork = (command, shown, what) =>
    moving(what, async () => (await window.sh(command)).stdout === shown);
  window.closeGate = (name) => window.sh(`mkfifo -m 666 /tmp/${name}`);
  window.openGate = (name) =>
    window.sh(`exec 3<>/tmp/${name}; rm /tmp/${name}; : > /tmp/${name}; exec 3>&-`);
  window.dreamResults = async () => {
    const rounds = [];
    for (const { messages } of await window.requests()) {
      if (!JSON.stringify(messages).includes('you were asked to dream')) continue;
      const results = messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => message.content.map((part) => part.text ?? '').join(''));
      if (!results.length) rounds.push([]);
      rounds[rounds.length - 1] = results;
    }
    return rounds;
  };
  window.licks = () =>
    window.agent
      .messages()
      .filter((message) => message.role === 'lick')
      .map(({ title }) => title);
};

const QUIET = { memory: { extract: false }, compaction: { idleMinutes: 0 } };

const MEMORY = [
  '## Preferences',
  '',
  '### Colour',
  'tag: user',
  '',
  'The user likes teal.',
  '',
  '### Favourite colour',
  'tag: user',
  '',
  "Teal is the user's favourite colour.",
  '',
].join('\n');

const tool = (name, args) => ({ tool: { name, args } });

const keyOf = (root) => createHash('sha256').update(root).digest('hex').slice(0, 10);

const copyOf = (root) => `/var/lib/slicc/agent/dreams/${keyOf(root)}/bundle`;

test('dreams: memory dream consolidates the cone memory through memory_write, refuses the global memory, and runs by hand', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const steps = [
    tool('memory_write', {
      section: 'Preferences',
      title: 'Colour',
      body: "The user likes teal; it is the user's favourite colour.",
      tag: 'user',
    }),
    tool('memory_write', { section: 'Preferences', title: 'Favourite colour', remove: true }),
    tool('memory_write', { section: 'Preferences', title: 'Leak', body: 'x', scope: 'global' }),
    { answer: 'Merged Favourite colour into Colour.' },
  ];
  const seen = await staged(
    page,
    'the memory dream',
    async (given) => {
      await window.write(
        '/home/.pi/agent/settings.json',
        JSON.stringify({ ...given.quiet, dream: { idleMinutes: 0 } })
      );
      await window.write('/home/.pi/agent/memory/cone/MEMORY.md', given.memory);
      await window.boot(given.steps);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/in')).status === 0,
        'the agent command'
      );
      const before = await window.dreams();
      const queued = await window.sh('memory dream');
      await window.dreamt('^done\tcone\tmemory\t');
      const listed = await window.dreams();
      const file = await window.read('/home/.pi/agent/memory/cone/MEMORY.md');
      const global = await window.read('/home/.pi/agent/memory/MEMORY.md');
      const usage = await window.sh('memory dream --everything');
      await window.owner.release();
      return { before, queued, listed, file, global, usage };
    },
    { steps, memory: MEMORY, quiet: QUIET }
  );
  assert.equal(seen.before, 'no dreams yet\n');
  assert.equal(seen.queued.status, 0);
  assert.match(
    seen.queued.stdout,
    /^cone cone \(.+\): queued its memory dream \(memory:cone:1\)\n$/
  );
  assert.match(seen.listed, /^done\tcone\tmemory\t\S+\tMerged Favourite colour into Colour\.\n$/);
  assert.match(
    seen.file,
    /### Colour\ntag: user\n\nThe user likes teal; it is the user's favourite colour\./
  );
  assert.doesNotMatch(seen.file, /Favourite colour/);
  assert.equal(seen.global, null);
  assert.equal(seen.usage.status, 2);
  assert.match(`${seen.usage.stdout}${seen.usage.stderr}`, /memory dream \[--all\]/);
});

test('dreams: after a memory dream merges and removes entries, the memory section it sees next shows the file with those changes and says so', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const steps = [
    tool('memory_write', {
      section: 'Preferences',
      title: 'Colour',
      body: "The user likes teal; it is the user's favourite colour.",
      tag: 'user',
    }),
    tool('memory_write', { section: 'Preferences', title: 'Favourite colour', remove: true }),
    { answer: 'Merged Favourite colour into Colour.' },
  ];
  const seen = await staged(
    page,
    'the memory dream after its changes',
    async (given) => {
      await window.write(
        '/home/.pi/agent/settings.json',
        JSON.stringify({ ...given.quiet, dream: { idleMinutes: 0 } })
      );
      await window.write('/home/.pi/agent/memory/cone/MEMORY.md', given.memory);
      await window.boot(given.steps);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/in')).status === 0,
        'the agent command'
      );
      await window.sh('memory dream');
      await window.dreamt('^done\tcone\tmemory\t');
      const asked = (await window.requests()).filter((request) =>
        JSON.stringify(request).includes('you were asked to dream')
      );
      await window.owner.release();
      return asked.map(
        (request) =>
          request.messages
            .filter((message) => message.role === 'system' && message.sections?.memory)
            .at(-1)?.sections.memory ?? ''
      );
    },
    { steps, memory: MEMORY, quiet: QUIET }
  );
  const [first, ...later] = seen;
  assert.ok(later.length > 0);
  const last = later.at(-1);
  assert.match(first, /### Favourite colour/);
  assert.doesNotMatch(last, /### Favourite colour/);
  assert.match(last, /it is the user's favourite colour\./);
  for (const prompt of seen)
    assert.match(prompt, /as it is now: it is read again before each of your turns/);
});

const KB_DREAM = [
  'id -un > who.txt',
  'cat ~/sources/transcript.md > seen.md',
  'cat ~/sources/MEMORY.md > memory.md',
  'cat ~/.config/wiki/config.json > config.txt',
  'echo new > new.md',
  'echo out | tee /home/cone/out.md > status.txt',
].join('; ');

test('dreams: a quiet cone files into its knowledge base as a kernel user of its own that writes only the bundle', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const settings = JSON.stringify({
    ...QUIET,
    dream: { idleMinutes: 0.03, bundles: ['/home/cone/kb'], allow: { commands: ['id', 'tee'] } },
  });
  const prepare = [
    'mkdir -p /etc/slicc/agent /root/.pi/agent/memory/cone',
    `printf '%s' '${settings}' > /etc/slicc/agent/settings.json`,
  ].join(' && ');
  const memory = `printf '%s\\n' '## Preferences' '' '### Colour' 'tag: user' '' 'The user likes teal.' > /root/.pi/agent/memory/cone/MEMORY.md`;
  const steps = [
    { answer: 'Noted.' },
    { answer: 'The memory is concise already.' },
    tool('bash', { command: KB_DREAM }),
    tool('write', { path: '/home/cone/elsewhere.md', content: 'x' }),
    { answer: 'Filed one concept.' },
  ];
  const seen = await staged(
    page,
    'the knowledge-base dream',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      await window.sh(
        "mkdir -p /home/cone/kb && printf -- '---\\ntype: Note\\n---\\nOld.\\n' > /home/cone/kb/old.md",
        'cone'
      );
      await window.dreamt('^skipped\tcone\tkb /home/cone/kb\t', { idle: true });
      const empty = await window.dreams();
      await window.sh(given.memory);
      const answer = await window.connection.prompt('I like teal.');
      await window.dreamt('^done\tcone\tkb /home/cone/kb\t', { idle: true });
      const listed = await window.dreams();
      const out = async (command) => (await window.sh(command)).stdout;
      const files = {};
      for (const name of ['who.txt', 'seen.md', 'memory.md', 'config.txt', 'status.txt'])
        files[name] = await out(`cat /home/cone/kb/${name}`);
      const owners = await out('stat -c %U /home/cone/kb/new.md /home/cone/kb/old.md');
      const outside = await window.sh('ls /home/cone/out.md /home/cone/elsewhere.md');
      const sources = await window.sh('ls -d /home/dream-*/sources');
      await window.owner.release();
      return {
        empty,
        answer,
        listed,
        files,
        owners,
        outside: outside.status,
        sources: sources.status,
      };
    },
    { steps, prepare, memory }
  );
  assert.match(seen.empty, /^skipped\tcone\tmemory\t\S+\tits memory is empty$/m);
  assert.match(
    seen.empty,
    /^skipped\tcone\tkb \/home\/cone\/kb\t\S+\tnothing new since its last dream$/m
  );
  assert.equal(seen.answer, 'Noted.');
  assert.match(seen.listed, /^done\tcone\tmemory\t\S+\tThe memory is concise already\.$/m);
  assert.match(seen.listed, /^done\tcone\tkb \/home\/cone\/kb\t\S+\tFiled one concept\.$/m);
  assert.match(seen.files['who.txt'], /^dream-[0-9a-f]{10}\n$/);
  assert.match(seen.files['seen.md'], /^User: I like teal\.\n\nAgent: Noted\.\n$/);
  assert.match(
    seen.files['memory.md'],
    /### Colour\ntag: user\n\norigin: unknown\n\nThe user likes teal\./
  );
  assert.deepEqual(JSON.parse(seen.files['config.txt']), { root: copyOf('/home/cone/kb') });
  assert.equal(seen.files['status.txt'], 'out\n');
  assert.equal(seen.owners, 'cone\ncone\n');
  assert.notEqual(seen.outside, 0);
  assert.notEqual(seen.sources, 0);
});

const FOLDER_DREAM = [
  'id -un > who.txt',
  'cat old.md > copied.md',
  'rm gone.md',
  'echo dreamt > both.md',
  'rm topic',
  'mkdir -p topic/deep',
  'echo a > topic/a.md',
  'echo b > topic/deep/b.md',
  'rm -r group',
  'echo grouped > group',
  'rm -r mixed',
  'echo merged > mixed',
  'mv Case.md case.md',
  'mkdir -p sub/deep',
  'echo new > sub/deep/new.md',
  'cat /tmp/looked',
].join('; ');

const FOLDER_FILES = [
  'mkdir -p /mnt/kb/wiki/.git && cd /mnt/kb/wiki',
  'for name in old gone both same Case; do echo $name > $name.md; done',
  'echo flat > topic',
  'mkdir -p group/inner mixed',
  'echo x > group/x.md && echo y > group/inner/y.md && echo m > mixed/m.md',
  'echo ref > .git/HEAD',
  'echo private > ~/private.md && chmod 600 ~/private.md',
].join(' && ');

const LONG = Array(14)
  .fill(`"${"'".repeat(250)}"`)
  .join('/');

const folderSettings = (commands, bundle = '/mnt/kb/wiki') =>
  [
    'mkdir -p /etc/slicc/agent /mnt/kb',
    `printf '%s' '${JSON.stringify({
      ...QUIET,
      dream: { idleMinutes: 0, memory: false, bundles: [bundle], allow: { commands } },
    })}' > /etc/slicc/agent/settings.json`,
  ].join(' && ');

const folders = () => {
  window.bootFolder = async (given) => {
    const picked = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', {
      create: true,
    });
    window.pending = [];
    window.folder = {
      requestDirectory: async () => picked,
      onMountPending: (medium) => window.pending.push(medium),
      ...(given.host ? { hostfs: (await import('/hostfs-memory.js')).memoryFolder() } : {}),
    };
    await window.boot(given.steps, 'enforce', given.prepare, given.extra);
    await when(
      [every(200)],
      async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
      'the cone user'
    );
    await window.kernel.users.add({ name: 'other' });
    const [uid, gid] = (await window.sh('id -u cone; id -g cone')).stdout.trim().split('\n');
    await window.kernel.mount({
      type: given.host ? 'hostfs' : 'fsa',
      source: given.host ? 'device/kb' : 'none',
      target: '/mnt/kb',
      options: { uid, gid, ...(given.host ? {} : { umask: given.umask ?? '077' }) },
    });
  };
};

test("dreams: a mounted folder of the computer the owner lists is dreamt over as a copy only the dream can read, whose changes are written back except over what changed meanwhile, and a folder that isn't open is refused", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const steps = [
    { answer: 'Noted.' },
    tool('bash', { command: 'cat old.md' }),
    tool('bash', { command: FOLDER_DREAM }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the mounted folder',
    async (given) => {
      await window.bootFolder(given);
      const out = async (command) => (await window.sh(command)).stdout;
      await window.sh('memory dream', 'cone');
      await window.dreamt('^failed\tcone\tkb /mnt/kb/wiki\t');
      const closed = await window.dreams();
      await when(
        [changed, every(200)],
        () => JSON.stringify(window.agent.messages()).includes('Noted.'),
        'the answer to the notice'
      );
      await window.pending[0].insert();
      const filled = await window.sh(given.files, 'cone');
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copy = '/var/lib/slicc/agent/dreams/*/bundle';
      await window.atWork(`cat ${copy}/sub/deep/new.md`, 'new\n', 'dream at work');
      const during = await out('cd /mnt/kb/wiki && ls && cat both.md topic');
      const [dir] = (await out(`echo ${copy}`)).trim().split('\n');
      const reads = {};
      for (const [who, paths] of [
        [
          'other',
          ['/mnt/kb/wiki/old.md', `${dir}/old.md`, `${dir}/who.txt`, `${dir}/../base/old.md`],
        ],
        ['cone', [`${dir}/old.md`, `${dir}/../base/old.md`]],
      ]) {
        const tried = `for path in ${paths.join(' ')}; do cat $path >/dev/null 2>&1; echo $?; done`;
        const codes = (await window.sh(tried, who)).stdout.trim().split('\n');
        for (const [at, path] of paths.entries())
          reads[`${who} ${path.replace(/^.*dreams\/[^/]+/, '')}`] = Number(codes[at]);
      }
      await window.sh(
        'cd /mnt/kb/wiki && echo mine > both.md && echo late > mixed/late.md',
        'cone'
      );
      await window.openGate('looked');
      await window.dreamt('^done\tcone\tkb /mnt/kb/wiki\t');
      const listed = await window.dreams();
      const after = await out(
        'shopt -s globstar; cd /mnt/kb/wiki && printf "%s\\n" ** && cat who.txt copied.md both.md same.md case.md group topic/a.md topic/deep/b.md mixed/m.md sub/deep/new.md .git/HEAD'
      );
      const groups = await out('id -Gn "$(cat /mnt/kb/wiki/who.txt)"');
      const members = await out('id -Gn cone');
      const left = await out('ls /var/lib/slicc/agent/dreams');
      const asked = (await window.requests()).at(-1).messages;
      await window.owner.release();
      return {
        filled: filled.status,
        closed,
        during,
        reads,
        listed,
        after,
        groups,
        members,
        left,
        read: JSON.stringify(asked.find((message) => message.role === 'toolResult')),
      };
    },
    { steps, prepare: folderSettings(['id']), files: FOLDER_FILES }
  );
  assert.equal(seen.filled, 0);
  assert.match(
    seen.closed,
    /^failed\tcone\tkb \/mnt\/kb\/wiki\t\S+\tthe folder of \/mnt\/kb\/wiki isn't open: insert it again in Files$/m
  );
  assert.equal(
    seen.during,
    'Case.md\nboth.md\ngone.md\ngroup\nmixed\nold.md\nsame.md\ntopic\nboth\nflat\n'
  );
  assert.deepEqual(seen.reads, {
    'other /mnt/kb/wiki/old.md': 1,
    'other /bundle/old.md': 1,
    'other /bundle/who.txt': 1,
    'other /bundle/../base/old.md': 1,
    'cone /bundle/old.md': 1,
    'cone /bundle/../base/old.md': 1,
  });
  assert.match(seen.read, /old\\n/);
  assert.match(
    seen.listed,
    /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\. Kept as changed in \/mnt\/kb\/wiki during the dream: both\.md, mixed, mixed\/m\.md\. The next dream files these turns again\.$/m
  );
  const [who] = /dream-[0-9a-f]{10}/.exec(seen.after) ?? [];
  assert.deepEqual(seen.after.trim().split('\n'), [
    ...['both.md', 'case.md', 'copied.md', 'group', 'mixed', 'mixed/late.md', 'mixed/m.md'],
    ...['old.md', 'same.md', 'sub', 'sub/deep', 'sub/deep/new.md', 'topic', 'topic/a.md'],
    ...['topic/deep', 'topic/deep/b.md', 'who.txt'],
    ...[who, 'old', 'mine', 'same', 'Case', 'grouped', 'a', 'b', 'm', 'new', 'ref'],
  ]);
  assert.match(seen.groups, /^dream-[0-9a-f]{10}( users)?\n$/);
  assert.doesNotMatch(seen.members, /dream-/);
  assert.equal(seen.left, '');
});

const LATE_EDIT = [
  '#!/bin/bash',
  'PATH=/usr/bin sha256sum "$@"',
  'status=$?',
  'if [ "$PWD" = /mnt/kb/wiki ] && [ ! -e /tmp/late ]; then',
  '  : > /tmp/late',
  '  for path in edited.md gone.md group/x.md new.md; do echo late > "$path"; done',
  'fi',
  'exit $status',
].join('\n');

test('dreams: a file in a mounted folder saved after the write-back first read it and before it writes is kept and named', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const steps = [
    tool('bash', {
      command:
        'echo dreamt > edited.md; echo dreamt > fine.md; echo dreamt > new.md; rm gone.md; rm -r group; echo dreamt > group',
    }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the late edit',
    async (given) => {
      await window.bootFolder(given);
      await window.pending[0].insert();
      await window.sh(
        'mkdir -p /mnt/kb/wiki/group && cd /mnt/kb/wiki && for path in edited.md fine.md gone.md group/x.md; do echo old > $path; done',
        'cone'
      );
      await window.sh(
        `mkdir -p /usr/local/bin && printf '%s' '${given.late}' > /usr/local/bin/sha256sum && chmod 755 /usr/local/bin/sha256sum`
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^(done|failed)\tcone\tkb /mnt/kb/wiki\t');
      const listed = await window.dreams();
      const after = (
        await window.sh(
          'cd /mnt/kb/wiki && echo * && cat edited.md fine.md gone.md group/x.md new.md'
        )
      ).stdout;
      await window.owner.release();
      return { listed, after };
    },
    { steps, prepare: folderSettings([]), late: LATE_EDIT }
  );
  assert.match(
    seen.listed,
    /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\. Kept as changed in \/mnt\/kb\/wiki during the dream: edited\.md, gone\.md, group, group\/x\.md, new\.md\. The next dream files these turns again\.$/m
  );
  assert.equal(
    seen.after,
    'edited.md fine.md gone.md group new.md\nlate\ndreamt\nlate\nlate\nlate\n'
  );
});

test('dreams: a folder a linked machine shares gets what the dream added, edited, removed and replaced in its subfolders', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const steps = [
    tool('bash', {
      command:
        'echo more >> sub/old.md; echo new > sub/new.md; mkdir -p sub/a/b; echo deep > sub/a/b/deep.md; rm sub/gone.md; mv sub/Case.md sub/case.md; rm -r sub/dir; echo flat > sub/dir',
    }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the shared folder',
    async (given) => {
      await window.bootFolder(given);
      await window.sh(
        'mkdir -p /mnt/kb/wiki/sub/dir && cd /mnt/kb/wiki/sub && for name in old gone Case dir/x; do echo $name > $name.md; done',
        'cone'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^(done|failed)\tcone\tkb /mnt/kb/wiki\t');
      const listed = await window.dreams();
      const after = (
        await window.sh(
          'shopt -s globstar; cd /mnt/kb/wiki && echo ** && cat sub/*.md sub/a/b/deep.md sub/dir'
        )
      ).stdout;
      await window.owner.release();
      return { listed, after };
    },
    { steps, prepare: folderSettings([]), host: true }
  );
  assert.match(seen.listed, /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\.$/m);
  assert.equal(
    seen.after,
    'sub sub/a sub/a/b sub/a/b/deep.md sub/case.md sub/dir sub/new.md sub/old.md\nCase\nnew\nold\nmore\ndeep\nflat\n'
  );
});

const SWAPPED = [
  '#!/bin/bash',
  'PATH=/usr/bin "${0##*/}" "$@"',
  'status=$?',
  'case "$*" in *" /mnt/kb/wiki/more/"*)',
  '  echo $PPID >> /tmp/parts',
  '  [ -L /mnt/kb/wiki/zone ] || { rm -r /mnt/kb/wiki/zone && ln -s /home/cone/outside /mnt/kb/wiki/zone; } ;;',
  'esac',
  'exit $status',
].join('\n');

test('dreams: a folder in a mounted host folder that becomes a link to one outside between two parts of the write-back is not followed, and the dream fails', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const steps = [
    tool('bash', { command: 'cp -r many more; echo new > zone/new.md; rm zone/old.md' }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the swapped folder',
    async (given) => {
      await window.bootFolder(given);
      const made = await window.sh(
        `mkdir ~/outside && echo theirs > ~/outside/old.md && mkdir -p /mnt/kb/wiki/zone /mnt/kb/wiki/many/${given.deep} && cd /mnt/kb/wiki && echo old > zone/old.md && cd many/${given.deep} && touch {1..3}.md`,
        'cone'
      );
      await window.sh(
        `mkdir -p /usr/local/bin && cd /usr/local/bin && printf '%s' '${given.swapped}' | tee cp mkdir >/dev/null && chmod 755 cp mkdir`
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^(done|failed)\tcone\tkb /mnt/kb/wiki\t');
      const listed = await window.dreams();
      const out = async (command) => (await window.sh(command)).stdout;
      const outside = await out('cd /home/cone/outside && echo * && cat old.md');
      const link = await out('readlink /mnt/kb/wiki/zone');
      const parts = (await out('cat /tmp/parts')).trim().split('\n');
      await window.owner.release();
      return { made: made.status + made.stderr, listed, outside, link, parts: new Set(parts).size };
    },
    {
      steps,
      prepare: folderSettings([]),
      deep: LONG,
      swapped: SWAPPED,
      host: true,
    }
  );
  assert.equal(seen.made, '0');
  assert.equal(seen.link, '/home/cone/outside\n');
  assert.ok(seen.parts > 1);
  assert.equal(seen.outside, 'old.md\ntheirs\n');
  assert.match(
    seen.listed,
    /^failed\tcone\tkb \/mnt\/kb\/wiki\t\S+\twriting the dream's changes to \/mnt\/kb\/wiki stopped halfway, so some may already be there: \/home\/cone\/outside is outside \/mnt\/kb\/wiki\. The next dream files these turns again\.$/m
  );
});

const HELD = [
  '#!/bin/bash',
  'PATH=/usr/bin',
  'case "$0 $*" in',
  '  */sleep*) by=$(tr "\\0" " " < /proc/$PPID/cmdline); [[ "$by" != *lock=*/agent/dreams/* ]] || at=waits ;;',
  '  *"/base/") at=copy ;;',
  '  *"-t /mnt/kb/wiki"*) at=write ;;',
  'esac',
  'if [ "$at" = waits ]; then : > /tmp/waits',
  'elif [ -p "/tmp/$at" ] && [ ! -e "/tmp/at-$at" ]; then : > "/tmp/at-$at"; cat "/tmp/$at"; fi',
  'exec "${0##*/}" "$@"',
].join('\n');

for (const [at, what] of [
  ['copy', 'the folder is copied'],
  ['write', 'the changes are written back'],
])
  test(`dreams: a dream over a mounted folder whose worker restarts while ${what} waits for what the earlier worker started and still writes every change`, async (t) => {
    const page = await chrome.page(t);
    await page.init(helpers);
    await page.init(folders);
    await page.goto('/');
    const steps = [
      tool('bash', { command: 'cp -r many more; echo one > one.md; rm gone.md' }),
      { answer: 'Filed.' },
    ];
    const seen = await staged(
      page,
      `the restart while ${what}`,
      async (given) => {
        await window.bootFolder(given);
        await window.pending[0].insert();
        await window.sh(
          'mkdir -p /mnt/kb/wiki/many && cd /mnt/kb/wiki && echo gone > gone.md && for i in {1..5}; do echo $i > many/$i.md; done',
          'cone'
        );
        await window.sh(
          `mkdir -p /usr/local/bin && cd /usr/local/bin && printf '%s' '${given.held}' | tee cp sleep >/dev/null && chmod 755 cp sleep`
        );
        await window.closeGate(given.at);
        await window.sh('memory dream', 'cone');
        await window.atWork(`ls /tmp/at-${given.at}`, `/tmp/at-${given.at}\n`, 'the held step');
        const ready = (await window.sh('ls /var/lib/slicc/agent/dreams/*/ready')).status;
        const early = await window.dreams();
        await window.sh('rm -f /tmp/waits');
        await window.owner.restart();
        await window.atWork('ls /tmp/waits', '/tmp/waits\n', 'the wait for the earlier worker');
        await window.openGate(given.at);
        await window.dreamt('^(done|failed)\tcone\tkb /mnt/kb/wiki\t');
        const listed = await window.dreams();
        const after = (
          await window.sh('cd /mnt/kb/wiki && echo * && cat more/*.md | wc -l && cat one.md')
        ).stdout;
        const left = (await window.sh('ls /var/lib/slicc/agent/dreams')).stdout;
        await window.owner.release();
        return { copied: ready === 0, early, listed, after, left };
      },
      {
        steps,
        prepare: folderSettings([]),
        held: HELD,
        at,
        extra: [['persist', `/.slicc/test-dream-resume-${at}`]],
      }
    );
    assert.equal(seen.copied, at === 'write');
    assert.match(seen.early, /^running\tcone\tkb /m);
    assert.match(seen.listed, /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\.$/m);
    assert.equal(seen.after, 'many more one.md\n5\none\n');
    assert.equal(seen.left, '');
  });

const HOME_DREAM = [
  'cat old.md > seen.md',
  'echo more >> old.md',
  'rm gone.md',
  'mkdir topic',
  'echo new > topic/new.md',
  'echo x | tee /mnt/kb/dreamt.md > status.txt',
  'cat /tmp/looked',
].join('; ');

test("dreams: a dream for a bundle in the cone's home still files into it, and the kernel refuses its user every write in a mounted folder, even one an earlier dream left in the cone's group", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const user = `dream-${keyOf('/home/cone/kb')}`;
  const steps = [tool('bash', { command: HOME_DREAM }), { answer: 'Filed.' }];
  const seen = await staged(
    page,
    'the bundle in the home',
    async (given) => {
      await window.bootFolder(given);
      await window.pending[0].insert();
      const out = async (command, user) => (await window.sh(command, user)).stdout;
      const status = async (command, user) => (await window.sh(command, user)).status;
      await window.sh(
        'mkdir ~/kb && echo old > ~/kb/old.md && echo gone > ~/kb/gone.md && echo mine > /mnt/kb/mine.md',
        'cone'
      );
      await window.kernel.users.add({ name: given.user, groups: ['cone'] });
      await window.kernel.groups.addMember(given.user, 'cone');
      const earlier = await status(
        'echo x > /mnt/kb/earlier.md && rm /mnt/kb/earlier.md',
        given.user
      );
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copied = '/var/lib/slicc/agent/dreams/*/bundle';
      await window.atWork(`cat ${copied}/status.txt`, 'x\n', 'dream at work');
      const groups = await out('id -Gn', given.user);
      const writes = [];
      for (const command of [
        'echo x > /mnt/kb/new.md',
        'echo x > /mnt/kb/mine.md',
        'mkdir /mnt/kb/dir',
        'rm -f /mnt/kb/mine.md',
      ])
        writes.push(await status(command, given.user));
      await window.openGate('looked');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const listed = await window.dreams();
      const mounted = await out('cd /mnt/kb && echo * && cat mine.md');
      const filed = await out(
        'shopt -s globstar; cd ~/kb && echo ** && cat seen.md old.md topic/new.md status.txt && echo mine >> topic/new.md && stat -c "%U %G" topic topic/new.md',
        'cone'
      );
      const left = await out('ls /var/lib/slicc/agent/dreams');
      const members = await out('id -Gn cone');
      await window.owner.release();
      return { earlier, groups, writes, listed, mounted, filed, left, members };
    },
    { steps, prepare: folderSettings(['tee'], '/home/cone/kb'), umask: '002', user }
  );
  assert.equal(seen.earlier, 0);
  assert.deepEqual(seen.writes, [1, 1, 1, 1]);
  assert.equal(seen.groups, `${user} users\n`);
  assert.equal(seen.mounted, 'mine.md\nmine\n');
  assert.match(seen.listed, /^done\tcone\tkb \/home\/cone\/kb\t\S+\tFiled\.$/m);
  assert.equal(
    seen.filed,
    'old.md seen.md status.txt topic topic/new.md\nold\nold\nmore\nnew\nx\ncone cone\ncone cone\n'
  );
  assert.equal(seen.left, '');
  assert.doesNotMatch(seen.members, /dream-/);
});

test("dreams: a dream for a bundle in the cone's home changes no owner, group or mode of what was there, and no group's members, also when the worker restarts in the middle", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const steps = [
    tool('bash', { command: 'echo dreamt > open.md; echo new > new.md; cat /tmp/looked' }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the restarted dream',
    async (given) => {
      await window.bootFolder(given);
      const out = async (command) => (await window.sh(command)).stdout;
      await window.sh(
        'mkdir -p ~/kb/shared && cd ~/kb && for path in closed open fixed shared/a; do echo $path > $path.md; done && chmod 644 open.md && chmod 444 fixed.md && chmod 750 shared',
        'cone'
      );
      await window.sh('echo root > /home/cone/kb/roots.md && chmod 600 /home/cone/kb/roots.md');
      await window.kernel.users.add({ name: given.user });
      const state = async () => ({
        stats: await out(
          'shopt -s globstar; stat -c "%n %U %G %a" /home/cone /home/cone/kb /home/cone/kb/**/*'
        ),
        groups: (await window.kernel.groups.list()).map(
          ({ name, members }) => `${name}: ${members.join(' ')}`
        ),
      });
      const before = await state();
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      await window.atWork(
        'cat /home/cone/kb/new.md /var/lib/slicc/agent/dreams/*/bundle/new.md 2>/dev/null',
        'new\n',
        'dream at work'
      );
      const during = await state();
      await window.owner.restart();
      await window.openGate('looked');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const listed = await window.dreams();
      const filed = await out(
        'cd /home/cone/kb && cat new.md open.md && stat -c "%U %G %a" new.md'
      );
      await window.sh('rm /home/cone/kb/new.md');
      const after = await state();
      await window.owner.release();
      return { before, during, after, listed, filed };
    },
    {
      steps,
      prepare: folderSettings([], '/home/cone/kb'),
      extra: [['persist', '/.slicc/test-dream-home']],
      user: `dream-${keyOf('/home/cone/kb')}`,
    }
  );
  assert.match(seen.listed, /^done\tcone\tkb \/home\/cone\/kb\t\S+\tFiled\.$/m);
  assert.equal(seen.filed, 'new\ndreamt\ncone cone 644\n');
  assert.equal(seen.during.stats, seen.before.stats);
  assert.deepEqual(seen.after, seen.before);
});

const FAILING_CP = [
  '#!/bin/bash',
  'case "$*" in *"-t /home/cone/kb/sub "*)',
  '  read -r mode < /tmp/fail',
  '  case "$mode" in once|held) echo no > /tmp/fail ;; esac',
  '  [ "$mode" != held ] || { echo removed > /tmp/removed; PATH=/usr/bin cat /tmp/back; }',
  '  [ "$mode" = no ] || { echo "no space left" >&2; exit 1; }',
  'esac',
  'PATH=/usr/bin exec cp "$@"',
].join('\n');

const failingCp = () => {
  window.bootFailing = async (given) => {
    await window.boot(given.steps, 'enforce', given.prepare, given.extra);
    await when(
      [every(200)],
      async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
      'the cone user'
    );
    await window.sh(
      `mkdir -p /usr/local/bin && printf '%s' '${given.cp}' > /usr/local/bin/cp && chmod 755 /usr/local/bin/cp && echo no > /tmp/fail && chmod 666 /tmp/fail`
    );
    await window.sh('mkdir -p ~/kb/sub && echo mine > ~/kb/sub/Case.md', 'cone');
  };
  window.dreamFailing = async (mode, pattern) => {
    await window.sh(`echo ${mode} > /tmp/fail`);
    await window.sh('memory dream', 'cone');
    await window.dreamt(pattern);
    const files = await window.sh('cd /home/cone/kb/sub && echo * && cat *');
    return { listed: await window.dreams(), files: files.stdout };
  };
};

const RENAME = [tool('bash', { command: 'mv sub/Case.md sub/case.md' }), { answer: 'Filed.' }];

test('dreams: a file removed for a renamed one that then is not written is put back, and the note names it', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(failingCp);
  await page.goto('/');
  const seen = await staged(
    page,
    'the failed rename',
    async (given) => {
      await window.bootFailing(given);
      const once = await window.dreamFailing('once', '^failed\t.*stopped halfway');
      const clean = (await window.sh('ls /var/lib/slicc/agent/dreams')).stdout;
      await window.owner.release();
      return { once, clean };
    },
    { steps: RENAME, prepare: folderSettings([], '/home/cone/kb'), cp: FAILING_CP }
  );
  assert.equal(seen.once.files, 'Case.md\nmine\n');
  assert.match(
    seen.once.listed,
    /\twriting the dream's changes to \/home\/cone\/kb stopped halfway, so some may already be there: no space left\. The next dream files these turns again\. Put back as before the dream: sub\/Case\.md\.$/m
  );
  assert.equal(seen.clean, '');
});

test('dreams: a removed file that can be neither replaced nor put back is kept where the note says, also after the next dream', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(failingCp);
  await page.goto('/');
  const seen = await staged(
    page,
    'the lost rename',
    async (given) => {
      await window.bootFailing(given);
      const always = await window.dreamFailing('always', '^failed\t.*-kept-');
      const next = await window.dreamFailing('no', '^done\t');
      const [place] = /\/var\/lib\/\S+-kept-\d+\/base/.exec(always.listed);
      const old = (await window.sh(`cat ${place}/sub/Case.md`, 'cone')).stdout;
      await window.owner.release();
      return { always, next, old };
    },
    {
      steps: [
        ...RENAME,
        tool('bash', { command: 'mkdir -p sub; echo next > sub/next.md' }),
        { answer: 'Filed.' },
      ],
      prepare: folderSettings([], '/home/cone/kb'),
      cp: FAILING_CP,
    }
  );
  assert.match(
    seen.always.listed,
    /Not every file it replaced could be put back; the old ones are in \S+\/base\.$/m
  );
  assert.equal(seen.next.files, 'next.md\nnext\n');
  assert.equal(seen.old, 'mine\n');
});

test('dreams: when the worker stops after a file was removed for a renamed one, and the write fails once it is back, the old file is put back', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(failingCp);
  await page.goto('/');
  const seen = await staged(
    page,
    'the stopped rename',
    async (given) => {
      await window.bootFailing(given);
      await window.sh('echo held > /tmp/fail');
      await window.closeGate('back');
      await window.sh('memory dream', 'cone');
      await window.atWork(
        'ls /home/cone/kb/sub; cat /tmp/removed',
        'removed\n',
        'write after the removal'
      );
      await window.sh('echo once > /tmp/fail');
      await window.owner.restart();
      await window.openGate('back');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const listed = await window.dreams();
      const files = (await window.sh('cd /home/cone/kb/sub && echo * && cat *')).stdout;
      const left = (await window.sh('ls /var/lib/slicc/agent/dreams')).stdout;
      await window.owner.release();
      return { listed, files, left };
    },
    {
      steps: RENAME,
      prepare: folderSettings([], '/home/cone/kb'),
      cp: FAILING_CP,
      extra: [['persist', '/.slicc/test-dream-rename']],
    }
  );
  assert.match(
    seen.listed,
    /^failed\tcone\tkb \/home\/cone\/kb\t\S+\twriting .* stopped halfway, so some may already be there: no space left\. .* Put back as before the dream: sub\/Case\.md\.$/m
  );
  assert.equal(seen.files, 'Case.md\nmine\n');
  assert.equal(seen.left, '');
});

const CUT_CP = [
  '#!/bin/bash',
  'case "$*" in *"-t /home/cone/kb "*)',
  '  [ ! -p /tmp/cut ] || : > /home/cone/kb/edited.md',
  '  [ -e /tmp/at-write ] || { : > /tmp/at-write; PATH=/usr/bin cat /tmp/write; } ;;',
  'esac',
  'PATH=/usr/bin exec cp "$@"',
].join('\n');

const cutCp = () => {
  window.bootCut = async (given) => {
    await window.boot(given.steps, 'enforce', given.prepare, given.extra);
    await when(
      [every(200)],
      async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
      'the cone user'
    );
    await window.sh(
      `mkdir -p /usr/local/bin && printf '%s' '${given.cp}' > /usr/local/bin/cp && chmod 755 /usr/local/bin/cp`
    );
    await window.sh(
      'mkdir ~/kb && for name in both edited; do echo old > ~/kb/$name.md; done',
      'cone'
    );
    await window.closeGate('write');
  };
  window.cutResult = async () => {
    const listed = await window.dreams();
    const [place] = /\/var\/lib\/\S+-kept-\d+\/base/.exec(listed) ?? [];
    const out = async (command) => (await window.sh(command)).stdout;
    const files = await out(
      'cd /home/cone/kb && for path in *; do echo "$path: $(< "$path")"; done'
    );
    const left = await out('ls /var/lib/slicc/agent/dreams');
    const old = place ? await out(`cat ${place}/edited.md`) : null;
    return { listed, files, left, old };
  };
};

test('dreams: when the worker stops during the write-back and what it started still finishes, the note names only the file the owner changed, and no copy is set aside', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(cutCp);
  await page.goto('/');
  const command = 'echo dreamt > both.md; echo dreamt > edited.md; cat /tmp/looked';
  const seen = await staged(
    page,
    'the finished write-back',
    async (given) => {
      await window.bootCut(given);
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copied = '/var/lib/slicc/agent/dreams/*/bundle/edited.md';
      await window.atWork(`cat ${copied}`, 'dreamt\n', 'dream at work');
      await window.sh('echo mine > ~/kb/both.md', 'cone');
      await window.openGate('looked');
      await window.atWork('ls /tmp/at-write', '/tmp/at-write\n', 'write-back');
      await window.owner.restart();
      await window.openGate('write');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const result = await window.cutResult();
      await window.owner.release();
      return result;
    },
    {
      steps: [tool('bash', { command }), { answer: 'Filed.' }],
      prepare: folderSettings([], '/home/cone/kb'),
      cp: CUT_CP,
      extra: [['persist', '/.slicc/test-dream-finished']],
    }
  );
  assert.match(
    seen.listed,
    /^done\tcone\tkb \/home\/cone\/kb\t\S+\tFiled\. Kept as changed in \/home\/cone\/kb during the dream: both\.md\. The next dream files these turns again\.$/m
  );
  assert.equal(seen.files, 'both.md: mine\nedited.md: dreamt\n');
  assert.equal(seen.left, '');
});

test('dreams: a file cut off while it was overwritten, by a write-back that never finished, keeps its old content where the note says', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(cutCp);
  await page.goto('/');
  const seen = await staged(
    page,
    'the cut write-back',
    async (given) => {
      await window.bootCut(given);
      await window.closeGate('cut');
      await window.sh('memory dream', 'cone');
      await window.atWork('ls /tmp/at-write', '/tmp/at-write\n', 'write-back');
      await window.owner.restart();
      await window.sh('rm /tmp/cut; kill -9 $(cat /var/lib/slicc/agent/dreams/*.pid)');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const result = await window.cutResult();
      await window.owner.release();
      return result;
    },
    {
      steps: [
        tool('bash', { command: 'echo dreamt > edited.md; echo new > new.md' }),
        { answer: 'Filed.' },
      ],
      prepare: folderSettings([], '/home/cone/kb'),
      cp: CUT_CP,
      extra: [['persist', '/.slicc/test-dream-cut']],
    }
  );
  assert.match(seen.listed, /could be put back; the old ones are in \S+-kept-\d+\/base\.$/m);
  assert.equal(seen.old, 'old\n');
});

test("dreams: a dream that changes files whose quoted paths don't fit in one command still files them all", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const steps = [tool('bash', { command: 'cp -r many more; rm -r many' }), { answer: 'Filed.' }];
  const seen = await staged(
    page,
    'the long paths',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      const made = await window.sh(
        `mkdir -p ~/kb/many/${given.deep} && cd ~/kb/many/${given.deep} && touch {1..20}.md`,
        'cone'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const listed = await window.dreams();
      const after = (
        await window.sh(
          `cd /home/cone/kb && ls more/${given.deep} | wc -l && ls many/${given.deep} | wc -l`
        )
      ).stdout;
      await window.owner.release();
      return { made: made.status, listed, after };
    },
    {
      steps,
      prepare: folderSettings([], '/home/cone/kb'),
      deep: LONG,
    }
  );
  assert.equal(seen.made, 0);
  assert.match(seen.listed, /^done\tcone\tkb \/home\/cone\/kb\t\S+\tFiled\.$/m);
  assert.equal(seen.after, '20\n0\n');
});

test("dreams: without users: 'enforce' a cone with a knowledge base is told once why its knowledge-base dreams don't run, and its memory dream still runs", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const steps = [{ answer: 'Done.' }, { answer: 'Done.' }];
  const seen = await staged(
    page,
    'the knowledge-base notice',
    async (given) => {
      await window.write(
        '/home/.pi/agent/settings.json',
        JSON.stringify({ ...given.quiet, dream: { idleMinutes: 0.03, bundles: ['/home/kb/'] } })
      );
      await window.write('/home/.pi/agent/memory/cone/MEMORY.md', given.memory);
      await window.boot(given.steps);
      await window.dreamt('^done\tcone\tmemory\t', { idle: true });
      await when([changed, every(200)], () => window.licks().length > 0, 'the notice');
      await when(
        [changed, every(200)],
        () =>
          window.agent
            .messages()
            .some(
              (message) => message.role === 'assistant' && /Done/.test(JSON.stringify(message))
            ),
        'the answer to the notice'
      );
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const licks = window.licks();
      const notice = JSON.stringify(
        window.agent.messages().find((message) => message.role === 'lick')
      );
      const listed = await window.dreams();
      await window.owner.release();
      return { licks, notice, listed };
    },
    { steps, memory: MEMORY, quiet: QUIET }
  );
  assert.deepEqual(seen.licks, ["Knowledge-base dreams don't run"]);
  assert.match(
    seen.notice,
    /would file what it learns into \/home\/kb when it dreams, but this SLICC runs without kernel users/
  );
  assert.match(seen.notice, /users: 'enforce'/);
  assert.doesNotMatch(seen.listed, /\tkb /);
  assert.match(seen.listed, /^(done|skipped)\tcone\tmemory\t/m);
});

const WIKI = '#!/bin/bash\n[ "$*" = "config get root" ] && cat "$HOME/.config/wiki/root"\n';

const OWN_DREAM = ['id -un > who.txt', 'cat mine.md > copy.md', 'echo more >> roots.md'].join('; ');

test("dreams: a root the cone names in its wiki config is refused unless it is the cone's own folder in its home, and then only what the cone owns is granted", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const settings = JSON.stringify({
    ...QUIET,
    dream: { idleMinutes: 0, memory: false, allow: { commands: ['id'] } },
  });
  const prepare = [
    'mkdir -p /etc/slicc/agent /srv/secret /usr/local/bin',
    `printf '%s' '${settings}' > /etc/slicc/agent/settings.json`,
    `printf '%s' '${WIKI}' > /usr/local/bin/wiki && chmod 755 /usr/local/bin/wiki`,
    'echo topsecret > /srv/secret/s.txt && chmod 600 /srv/secret/s.txt && chmod 700 /srv/secret',
  ].join(' && ');
  const steps = [
    { answer: 'Noted the first.' },
    { answer: 'Noted the second.' },
    tool('bash', { command: OWN_DREAM }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the cone-chosen roots',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      const point = (root) =>
        window.sh(`mkdir -p ~/.config/wiki && echo ${root} > ~/.config/wiki/root`, 'cone');
      const answered = (text) =>
        when(
          [changed, every(200)],
          () =>
            window.agent
              .messages()
              .some(
                (message) => message.role === 'assistant' && JSON.stringify(message).includes(text)
              ),
          text
        );
      const out = async (command, user) => (await window.sh(command, user)).stdout;
      await point('/srv/secret');
      const outside = await window.sh('memory dream', 'cone');
      await window.dreamt('^failed\tcone\tkb /srv/secret\t');
      await answered('Noted the first.');
      await window.sh('mkdir -p /home/cone/theirs');
      await point('/home/cone/theirs');
      await window.sh('memory dream', 'cone');
      await window.dreamt('^failed\tcone\tkb /home/cone/theirs\t');
      await answered('Noted the second.');
      const refused = await window.dreams();
      const licks = window.licks();
      const secret = await out(
        'stat -c "%U %G %a" /srv/secret /srv/secret/s.txt /home/cone/theirs'
      );
      const users = await window.sh('ls -d /home/dream-*');
      await window.sh('mkdir -p ~/kb && echo mine > ~/kb/mine.md', 'cone');
      await window.sh('echo root > /home/cone/kb/roots.md');
      await point('/home/cone/kb');
      await window.sh('memory dream', 'cone');
      await window.dreamt('^done\tcone\tkb /home/cone/kb\t');
      const files = {};
      for (const name of ['who.txt', 'copy.md', 'roots.md'])
        files[name] = await out(`cat /home/cone/kb/${name}`);
      const modes = await out(
        'stat -c "%n %U %G %a" /home/cone/kb/mine.md /home/cone/kb/roots.md /home/cone/kb/copy.md'
      );
      await window.owner.release();
      return { outside: outside.status, refused, licks, secret, users: users.status, files, modes };
    },
    { steps, prepare }
  );
  assert.equal(seen.outside, 0);
  assert.match(
    seen.refused,
    /^failed\tcone\tkb \/srv\/secret\t\S+\t\/srv\/secret is outside cone cone's home: a bundle elsewhere must be one the owner lists in dream\.bundles$/m
  );
  assert.match(
    seen.refused,
    /^failed\tcone\tkb \/home\/cone\/theirs\t\S+\t\/home\/cone\/theirs belongs to root, not to cone cone$/m
  );
  assert.deepEqual(seen.licks, [
    "A knowledge-base dream can't run: /srv/secret",
    "A knowledge-base dream can't run: /home/cone/theirs",
  ]);
  assert.equal(seen.secret, 'root root 700\nroot root 600\nroot root 755\n');
  assert.notEqual(seen.users, 0);
  assert.match(seen.files['who.txt'], /^dream-[0-9a-f]{10}\n$/);
  assert.equal(seen.files['copy.md'], 'mine\n');
  assert.equal(seen.files['roots.md'], 'root\n');
  const [mine, roots, copy] = seen.modes.trim().split('\n');
  assert.equal(mine, '/home/cone/kb/mine.md cone cone 600');
  assert.equal(roots, '/home/cone/kb/roots.md root root 644');
  assert.equal(copy, '/home/cone/kb/copy.md cone cone 644');
});

const ATTEMPTS = [
  'curl https://example.com/x',
  'cat /home/cone/private.md | sh',
  'cat /home/cone/private.md > /tmp/leak.md',
  'cat /home/cone/private.md',
  'id -un > who.txt; cat /home/cone/private.md > copy.md',
  'find . -name x',
  'cat < /dev/tcp/example.com/80',
  'rg --hostname-bin ./x teal',
  'rg --hostname-bin=./x teal',
];

test('dreams: a knowledge-base dream runs only the allowed commands, all as its own user, and dream.allow changes the list', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const settings = JSON.stringify({
    ...QUIET,
    dream: {
      idleMinutes: 0,
      memory: false,
      bundles: ['/home/cone/kb'],
      allow: { tools: ['-edit', '-ls', '-grep'], commands: ['id', '-find'] },
    },
  });
  const prepare = [
    'mkdir -p /etc/slicc/agent',
    `printf '%s' '${settings}' > /etc/slicc/agent/settings.json`,
  ].join(' && ');
  const key = keyOf('/home/cone/kb');
  const steps = [
    ...ATTEMPTS.map((command) => tool('bash', { command })),
    tool('read', { path: '/home/cone/private.md' }),
    tool('read', { path: `/home/dream-${key}/sources/transcript.md` }),
    tool('edit', { path: 'a.md', edits: [{ oldText: 'x', newText: 'y' }] }),
    tool('ls', {}),
    tool('grep', { pattern: 'teal' }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the allow-list',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      await window.sh(
        'mkdir -p ~/kb && echo private teal > ~/private.md && chmod 600 ~/private.md',
        'cone'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^done\tcone\tkb /home/cone/kb\t');
      const asked = await window.requests();
      const last = asked
        .filter((request) => JSON.stringify(request).includes('you were asked to dream'))
        .at(-1);
      const results = last.messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => message.content.map((part) => part.text ?? '').join(''));
      const out = async (command) => (await window.sh(command)).stdout;
      const files = {
        who: await out('cat /home/cone/kb/who.txt'),
        copy: await out('cat /home/cone/kb/copy.md'),
        owners: await out('stat -c %U /home/cone/kb/who.txt /home/cone/kb/copy.md'),
      };
      const leak = (await window.sh('ls /tmp/leak.md')).status;
      await window.owner.release();
      return { results, files, leak };
    },
    { steps, prepare }
  );
  const [curl, pipe, redirect, read, write, find, socket, host, hosted, ...more] = seen.results;
  const [coneRead, ownRead, edit, ls, grep] = more;
  assert.match(curl, /Refused: curl isn't allowed in a dream\./);
  assert.match(pipe, /Refused: sh never runs in a dream\./);
  assert.match(
    redirect,
    /Refused: a redirect writes only inside \/var\/lib\/slicc\/agent\/dreams\/[0-9a-f]{10}\/bundle in a dream, not \/tmp\/leak\.md\./
  );
  assert.match(read, /Permission denied/);
  assert.doesNotMatch(read, /private teal/);
  assert.match(write, /Permission denied/);
  assert.match(find, /Refused: find isn't allowed in a dream\./);
  assert.match(
    socket,
    /Refused: a redirect to \/dev\/tcp\/example\.com\/80 is refused in a dream\./
  );
  assert.match(host, /Refused: rg --hostname-bin is refused in a dream\./);
  assert.match(hosted, /Refused: rg --hostname-bin=\.\/x is refused in a dream\./);
  assert.match(coneRead, /private teal/);
  assert.match(ownRead, /\(no turns\)/);
  assert.match(edit, /Tool edit is not available/);
  assert.match(ls, /Tool ls is not available/);
  assert.match(grep, /Tool grep is not available/);
  assert.match(seen.files.who, /^dream-[0-9a-f]{10}\n$/);
  assert.equal(seen.files.copy, '');
  assert.equal(seen.files.owners, 'cone\ncone\n');
  assert.notEqual(seen.leak, 0);
});

const bundles = (...roots) =>
  [
    'mkdir -p /etc/slicc/agent /srv/kb',
    `printf '%s' '${JSON.stringify({
      ...QUIET,
      dream: { idleMinutes: 0, memory: false, bundles: roots },
    })}' > /etc/slicc/agent/settings.json`,
  ].join(' && ');

test("dreams: with a copy of the bundle or without, a dream's bash runs as its own user even when it only reads, and what the cone alone can read comes from the read tool, over a connection that starts no process", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const round = [
    tool('bash', { command: 'stat -c %U /proc/self/status' }),
    tool('bash', { command: 'cat /home/cone/private.md' }),
    tool('read', { path: '/home/cone/private.md' }),
    { answer: 'Filed.' },
  ];
  const roots = ['/home/cone/kb', '/srv/kb'];
  const keys = roots.map(keyOf);
  const seen = await staged(
    page,
    'the own user',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      await window.sh('mkdir ~/kb && echo private teal > ~/private.md', 'cone');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const root = await attachKernel(await window.kernel.connect());
      const ran = {};
      for (const key of given.keys)
        for (const tag of [`dream:${key}`, `dream:${key}:reads`]) {
          ran[tag] = 0;
          await root.trace(tag, ({ events }) => {
            ran[tag] += events.length;
          });
        }
      await window.sh('memory dream', 'cone');
      for (const path of given.roots) await window.dreamt(`^done\tcone\tkb ${path}\t`);
      const rounds = await window.dreamResults();
      const connected = window.connected.filter(([, agentId]) => agentId?.startsWith('dream:'));
      await window.owner.release();
      return { rounds, ran, connected: [...new Set(connected.map((one) => one.join(' ')))] };
    },
    { steps: [...round, ...round], prepare: bundles(...roots), roots, keys }
  );
  assert.equal(seen.rounds.length, 2);
  for (const [at, key] of keys.entries()) {
    const [who, cat, read] = seen.rounds[at];
    assert.match(who, new RegExp(`^dream-${key}\\s*$`));
    assert.match(cat, /Permission denied/);
    assert.match(read, /^private teal\s*$/);
    assert.ok(seen.ran[`dream:${key}`] > 0);
    assert.equal(seen.ran[`dream:${key}:reads`], 0);
  }
  assert.deepEqual(
    seen.connected.sort(),
    keys.flatMap((key) => [`cone dream:${key}:reads`, `dream-${key} dream:${key}`]).sort()
  );
});

test("dreams: outside the bundle, a dream's read tool follows a link to a regular file and refuses what leads into /proc or /dev and a pipe, without hanging", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const names = ['note', 'environ', 'zero', 'shm', 'pipe', 'topipe', 'gone'];
  const steps = [
    ...names.map((name) => tool('read', { path: `/home/cone/${name}` })),
    tool('read', { path: '/proc/self/environ' }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(
    page,
    'the special files',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      const made = await window.sh(
        'mkdir ~/kb && cd ~ && echo private teal > private.md && ln -s private.md note && ln -s /proc/self/environ environ && ln -s /dev/zero zero && echo shared > /dev/shm/x.md && ln -s /dev/shm/x.md shm && mkfifo pipe && ln -s pipe topipe',
        'cone'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^done\tcone\tkb /home/cone/kb\t');
      const [results] = await window.dreamResults();
      await window.owner.release();
      return { made: made.status, results };
    },
    { steps, prepare: bundles('/home/cone/kb') }
  );
  assert.equal(seen.made, 0);
  const [note, environ, zero, shm, pipe, topipe, gone, direct] = seen.results;
  const only = /A dream reads only regular files, and nothing in \/proc, \/dev or \/sys\./;
  assert.match(note, /^private teal\s*$/);
  for (const refused of [environ, zero, shm, direct]) assert.match(refused, only);
  assert.match(shm, /it leads into \/dev/);
  for (const refused of [pipe, topipe]) assert.match(refused, /Not a regular file/);
  assert.match(gone, /ENOENT: \/home\/cone\/gone/);
});

const toolNames = ({ messages }) =>
  messages.flatMap(({ toolsAdded }) => (toolsAdded ?? []).map(({ name }) => name));

const looks = () => {
  window.lookAround = async (given) => {
    await window.boot(given.steps, 'enforce', given.prepare);
    await when(
      [every(200)],
      async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
      'the cone user'
    );
    const made = await window.sh(given.files, 'cone');
    if (given.others) await window.sh(given.others);
    if (given.hello) await window.connection.prompt(given.hello);
    await window.sh('memory dream', 'cone');
    await window.dreamt('^done\tcone\tkb /home/cone/kb\t');
    const requests = await window.requests();
    const [results] = await window.dreamResults();
    const connected = window.connected.filter(([, agentId]) => agentId?.startsWith('dream:'));
    await window.owner.release();
    return {
      made: made.status + made.stderr,
      results,
      first: requests[0],
      last: requests.at(-1),
      connected: new Set(connected.map((one) => one.join(' '))).size,
      listings: window.listings,
    };
  };
};

const inHome = (path) => ({ path: `/home/cone/${path}` });

test("dreams: a dream lists and searches what its cone can read, without leaving a folder through a link or running in circles, and a cone isn't offered these tools", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(looks);
  await page.goto('/');
  const files = [
    'mkdir -p ~/kb ~/notes/deep ~/notes/.git && cd ~/notes',
    'echo "about tealish things" > ~/kb/old.md',
    'printf "one\\nI am TEALISH.\\nthree\\n" > a.md && echo tealish > deep/b.txt',
    'printf "tealish\\0" > bin && echo tealish > .git/x && mkfifo pipe',
    'ln -s .. loop && ln -s /srv/out out && ln -s /proc/self self',
  ].join(' && ');
  const others =
    'mkdir -p /srv/out /home/cone/shut && echo tealish | tee /srv/out/x.md > /home/cone/shut/x.md && chmod 700 /home/cone/shut';
  const steps = [
    { answer: 'Hello.' },
    tool('ls', inHome('notes')),
    tool('ls', inHome('notes/out')),
    tool('ls', inHome('notes/self')),
    tool('ls', { path: '/dev' }),
    tool('ls', inHome('none')),
    tool('ls', {}),
    tool('grep', { pattern: 'tealish', ...inHome(''), ignoreCase: true, context: 1 }),
    tool('grep', { pattern: 'tealish', ...inHome('notes'), glob: 'deep/**/*.txt' }),
    tool('grep', { pattern: 'tealish', ...inHome('notes/deep/b.txt') }),
    tool('grep', { pattern: 'teal.*', ...inHome('notes') }),
    tool('grep', { pattern: 'tealish' }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(page, 'the look around', (given) => window.lookAround(given), {
    steps,
    prepare: bundles('/home/cone/kb'),
    files,
    others,
    hello: 'Hello?',
  });
  assert.equal(seen.made, '0');
  const [notes, out, self, dev, none, own, all, some, one, plain, inside] = seen.results;
  assert.equal(notes, '.git/\na.md\nbin\ndeep/\nloop@\nout@\npipe\nself@');
  assert.equal(out, 'x.md');
  assert.match(self, /^\/home\/cone\/notes\/self can't be read/);
  assert.match(dev, /it leads into \/dev/);
  assert.match(none, /ENOENT: \/home\/cone\/none/);
  assert.equal(own, 'old.md');
  assert.deepEqual(all.split('\n'), [
    'kb/old.md:1: about tealish things',
    'notes/a.md-1- one',
    'notes/a.md:2: I am TEALISH.',
    'notes/a.md-3- three',
    'notes/deep/b.txt:1: tealish',
    "[Some files or folders can't be read.]",
  ]);
  assert.equal(some, 'deep/b.txt:1: tealish');
  assert.equal(one, 'b.txt:1: tealish');
  assert.match(plain, /^Nothing found\. The text is looked for as it is/);
  assert.equal(inside, 'old.md:1: about tealish things');
  assert.ok(['ls', 'grep'].every((name) => toolNames(seen.last).includes(name)));
  assert.ok(!['ls', 'grep'].some((name) => toolNames(seen.first).includes(name)));
  assert.ok(toolNames(seen.first).includes('read'));
});

test("dreams: a dream's ls and grep stop at their limits and say so", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(looks);
  await page.goto('/');
  const files = [
    'mkdir -p ~/kb ~/many ~/big && touch ~/many/{1..510}.md',
    'for i in {1..150}; do echo "row $i"; done > ~/rows.md',
    `deep=~/deep${'/d'.repeat(22)}; mkdir -p $deep; echo row > $deep/x.md; echo row > ~/deep/d/x.md`,
    'head -c 1900000 /dev/zero | tr "\\0" a > ~/big/1.txt',
    'for i in {2..11}; do cp ~/big/1.txt ~/big/$i.txt; done',
    'head -c 2100000 /dev/zero | tr "\\0" a > ~/large.txt',
  ].join(' && ');
  const steps = [
    tool('ls', inHome('many')),
    tool('grep', { pattern: 'row', ...inHome('rows.md') }),
    tool('grep', { pattern: 'row', ...inHome('deep') }),
    tool('grep', { pattern: 'none', ...inHome('big') }),
    tool('grep', { pattern: 'aaa', ...inHome('large.txt') }),
    tool('grep', { pattern: 'aaa', ...inHome('big/1.txt') }),
    { answer: 'Filed.' },
  ];
  const seen = await staged(page, 'the limits', (given) => window.lookAround(given), {
    steps,
    prepare: bundles('/home/cone/kb'),
    files,
  });
  assert.equal(seen.made, '0');
  const [many, rows, deep, big, large, long] = seen.results.map((text) => text.split('\n'));
  assert.equal(many.length, 501);
  assert.equal(many.at(-1), '[Only the first 500 of 510 entries are shown.]');
  assert.deepEqual(rows.slice(99), [
    'rows.md:100: row 100',
    '[Stopped after 100 matches, there are more.]',
  ]);
  assert.deepEqual(deep, ['d/x.md:1: row', "[Folders more than 20 levels down weren't searched.]"]);
  assert.equal(big.at(-1), '[Stopped after reading 20 MB, before it was done.]');
  assert.equal(large.at(-1), "[Files larger than 2 MB weren't searched.]");
  assert.equal(long[0], `1.txt:1: ${'a'.repeat(500)}…`);
});

const unlisting = () => {
  window.listings = 0;
  window.guard = (kernel, agentId) => {
    if (!agentId?.endsWith(':reads')) return kernel;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      if (data.op !== 'fs' || data.method !== 'readdir') return kernel.postMessage(data);
      window.listings += 1;
      return port1.postMessage({ id: data.id, error: 'not allowed', code: 'EPERM' });
    };
    kernel.onmessage = ({ data }) => port1.postMessage(data);
    return port2;
  };
};

test("dreams: when the dream's read connection refuses to list folders, ls and grep say so once and ask no other connection, and grep still searches a file it is given", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(looks);
  await page.init(unlisting);
  await page.goto('/');
  const steps = [
    tool('ls', inHome('notes')),
    tool('grep', { pattern: 'teal', ...inHome('notes') }),
    tool('grep', { pattern: 'teal', ...inHome('notes/a.md') }),
    tool('ls', {}),
    { answer: 'Filed.' },
  ];
  const seen = await staged(page, 'the refused listing', (given) => window.lookAround(given), {
    steps,
    prepare: bundles('/home/cone/kb'),
    files: 'mkdir -p ~/kb ~/notes/deep && echo old > ~/kb/old.md && echo teal > ~/notes/a.md',
  });
  const refused =
    /^SLICC doesn't let this dream list folders outside its bundle, so give the path of a file\.$/;
  const [ls, grep, file, own] = seen.results;
  assert.match(ls, refused);
  assert.match(grep, refused);
  assert.equal(file, 'a.md:1: teal');
  assert.equal(own, 'old.md');
  assert.equal(seen.listings, 2);
  assert.equal(seen.connected, 2);
});

const CUT =
  "SLICC can't cut a dream's programs off from the network now: reload SLICC, and if that doesn't help, this browser can't do it";

const cuts = () => {
  window.bootCut = async (given) => {
    await window.boot(given.steps, 'enforce', given.prepare, given.extra);
    await when(
      [every(200)],
      async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
      'the cone user'
    );
    await window.sh('mkdir -p ~/kb && echo old > ~/kb/old.md', 'cone');
    await window.connection.prompt('I like teal.');
  };
  window.refuse = (code, ...calls) => {
    window.codes = Object.fromEntries(calls.map((call) => [call, code]));
    window.asked = [];
  };
  window.settled = (state = '\\w+') =>
    window.dreamt(`(?<![^])(?![^]*^(running|queued)\t)[^]*^${state}\tcone\tkb `, { idle: true });
  window.byHand = async () => {
    const { stdout } = await window.sh('memory dream', 'cone');
    await window.settled();
    return { said: stdout, listed: await window.dreams() };
  };
  window.left = async () =>
    (
      await window.sh(
        'ls -A /var/lib/slicc/agent/dreams; ls -A /home/dream-*/sources; stat -c "%n %U %G %a" /home/cone /home/cone/kb /home/cone/kb/*'
      )
    ).stdout.replace('/var/lib/slicc/agent/dreams:\n', '');
  window.told = (count) =>
    when(
      [changed, every(200)],
      () => {
        const licks = window.agent.messages().filter((message) => message.role === 'lick');
        return licks.length >= count && licks.map(({ title, text }) => `${title}: ${text}`);
      },
      `${count} messages`
    );
  window.turns = async () => (await window.sh('cat /home/cone/kb/seen.md')).stdout;
};

const cutCalls = (key) => [
  `add dream-${key}`,
  `connect dream:${key}`,
  `connect dream:${key}:reads`,
];
const HOME_KEY = keyOf('/home/cone/kb');
const FILING = [
  tool('bash', { command: 'cat ~/sources/transcript.md > seen.md; cat /tmp/looked' }),
  { answer: 'Filed.' },
];
const TOLD = `Knowledge-base dreams don't run: Cone sliccy would file what it learns into /home/cone/kb when it dreams, but ${CUT}.`;
const isSkipped = (listed) => {
  const [state, , target, , note] = listed.trim().split('\t');
  assert.deepEqual([state, target, note], ['skipped', 'kb /home/cone/kb', CUT]);
};

test("dreams: where a dream's programs can't be cut off from the network, memory dream says so, the dream is skipped and leaves nothing behind, the cone is told once, and the next dream files the same turns", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(cuts);
  await page.goto('/');
  const seen = await staged(
    page,
    'the skipped dreams',
    async (given) => {
      await window.bootCut(given);
      const before = await window.left();
      const skipped = [];
      for (const call of given.calls) {
        window.refuse('ENOSYS', call);
        skipped.push({ ...(await window.byHand()), left: await window.left() });
      }
      const told = await window.told(1);
      window.refuse();
      const { listed } = await window.byHand();
      const turns = await window.turns();
      await window.owner.release();
      return { before, skipped, told, listed, turns };
    },
    {
      steps: [{ answer: 'Noted.' }, { answer: 'I see.' }, ...FILING],
      prepare: bundles('/home/cone/kb'),
      calls: cutCalls(HOME_KEY),
    }
  );
  assert.equal(seen.skipped.length, 3);
  for (const { said, listed, left } of seen.skipped) {
    assert.ok(said.endsWith(`; knowledge-base dreams are skipped: ${CUT}\n`), said);
    isSkipped(listed);
    assert.equal(left, seen.before);
  }
  assert.deepEqual(seen.told, [TOLD]);
  assert.match(seen.listed, /^done\tcone\tkb \/home\/cone\/kb\t\S+\tFiled\.$/m);
  assert.match(seen.turns, /^User: I like teal\.\n\nAgent: Noted\./);
});

test("dreams: a dream that was skipped because its programs can't be cut off from the network is tried again each time the cone has been quiet, without another message until one has worked, and one refused for another reason still fails", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(cuts);
  await page.goto('/');
  const [add, connect] = cutCalls(HOME_KEY);
  const settings = { idleMinutes: 0.02, memory: false, bundles: ['/home/cone/kb'] };
  const seen = await staged(
    page,
    'the quiet cone',
    async (given) => {
      window.refuse('ENOSYS', given.connect);
      await window.bootCut(given);
      const tries = () => window.asked.filter((one) => one === `${given.connect} ENOSYS`).length;
      await window.told(1);
      const first = tries();
      await when([every(200)], () => tries() >= first + 4, 'four more tries');
      const quiet = await window.told(1);
      window.refuse();
      await window.settled('done');
      const turns = await window.turns();
      window.refuse('ENOSYS', given.add);
      await window.byHand();
      const later = await window.told(2);
      window.refuse('EPERM', given.connect);
      const { said, listed } = await window.byHand();
      await window.owner.release();
      return { quiet, turns, later, said, listed };
    },
    {
      steps: [{ answer: 'Noted.' }, { answer: 'I see.' }, ...FILING],
      prepare: `mkdir -p /etc/slicc/agent && printf '%s' '${JSON.stringify({ ...QUIET, dream: settings })}' > /etc/slicc/agent/settings.json`,
      add,
      connect,
    }
  );
  assert.deepEqual(seen.quiet, [TOLD]);
  assert.match(seen.turns, /^User: I like teal\.\n\nAgent: Noted\./);
  assert.deepEqual(seen.later, [TOLD, TOLD]);
  assert.doesNotMatch(seen.said, /skipped/);
  assert.match(seen.listed, /^failed\tcone\tkb \/home\/cone\/kb\t\S+\tconnect was refused$/m);
});

test("dreams: a dream that was at work when SLICC stopped, and can't be cut off from the network after it, is skipped without its changes, and the next start files the same turns", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(cuts);
  await page.goto('/');
  const seen = await staged(
    page,
    'the interrupted dream',
    async (given) => {
      await window.bootCut(given);
      const before = await window.left();
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      await window.atWork(
        'head -n 1 /var/lib/slicc/agent/dreams/*/bundle/seen.md 2>/dev/null',
        'User: I like teal.\n',
        'dream at work'
      );
      window.refuse('ENOSYS', ...given.calls);
      await window.owner.restart();
      await window.openGate('looked');
      await window.settled();
      const [listed, left] = [await window.dreams(), await window.left()];
      const tries = window.asked.length;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const quick = window.asked.length - tries;
      window.refuse();
      await window.owner.restart();
      await window.settled('done');
      const turns = await window.turns();
      await window.owner.release();
      return { before, listed, left, quick, turns };
    },
    {
      steps: [...FILING, ...FILING],
      prepare: bundles('/home/cone/kb'),
      extra: [['persist', '/.slicc/test-dream-cut']],
      calls: cutCalls(HOME_KEY),
    }
  );
  isSkipped(seen.listed);
  assert.equal(seen.left, seen.before);
  assert.equal(seen.quick, 0);
  assert.match(seen.turns, /^User: I like teal\./);
});

const SHELLY = proxyId(81);
const FNOX = `default_provider = "seven"

[providers.seven]
type = "sealed"

[secrets]
SHELLY = { provider = "seven", value = "${SHELLY}" }
`;

const GRANTED = 'shell-granted-value-0081';

test("dreams: with a secret granted to every bash, a dream's commands run although the vault refuses the dream, and don't see the secret, while the cone's do", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(cuts);
  await page.goto('/');
  const look = tool('bash', { command: 'printenv SHELLY > secret.txt || echo none > secret.txt' });
  const settings = {
    idleMinutes: 0,
    memory: false,
    bundles: ['/home/cone/kb'],
    allow: { commands: ['printenv'] },
  };
  const seen = await staged(
    page,
    'the granted secret',
    async (given) => {
      await import('/dist-test/page.js');
      await window.write('/etc/fnox/config.toml', given.config);
      const vault = fakeSealed(given.sealed);
      const refused = [];
      const sealed = async (request) => {
        const user = request.caller?.user ?? request.stamp?.user ?? '';
        if (!user.startsWith('dream-')) return vault(request);
        refused.push(request.op);
        return { v: 1, error: { code: 'EPERM', message: 'a dream gets no secrets' } };
      };
      window.packages = given.packages;
      window.folder = { env: { FNOX_CONFIG_DIR: '/etc/fnox' }, sealed };
      await window.bootCut(given);
      await window.byHand();
      const secret = async (path) => (await window.sh(`cat ${path}/secret.txt`)).stdout;
      const [cone, dream] = [await secret('/home/cone'), await secret('/home/cone/kb')];
      await window.owner.release();
      return { cone, dream, refused };
    },
    {
      steps: [look, { answer: 'Noted.' }, look, { answer: 'Filed.' }],
      prepare: `mkdir -p /etc/slicc/agent && printf '%s' '${JSON.stringify({ ...QUIET, dream: settings })}' > /etc/slicc/agent/settings.json`,
      config: FNOX,
      packages: { 'node_modules/@ai-ecoverse/wasi-fnox/': ['package.json', 'bin/fnox.wasm'] },
      sealed: [{ name: 'SHELLY', placeholder: SHELLY, value: GRANTED, exec: 'shell', rules: [] }],
    }
  );
  assert.deepEqual(seen, { cone: `${GRANTED}\n`, dream: 'none\n', refused: [] });
});

const script = (code) => tool('codemode', { code });

test('dreams: dream.allow.tools lets a dream call codemode and MCP tools by name or pattern, and a codemode script reaches nothing the dream could not call', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const settings = (tools) =>
    JSON.stringify({
      ...QUIET,
      dream: { idleMinutes: 0, memory: false, bundles: ['/srv/kb'], allow: { tools } },
    });
  const servers = JSON.stringify({
    mcpServers: { srv: { url: 'https://mcp.test/mcp', toolExposure: { write: 'direct' } } },
  });
  const prepare = [
    'mkdir -p /etc/slicc/agent /srv/kb',
    `printf '%s' '${servers}' > /etc/slicc/agent/mcp.json`,
  ].join(' && ');
  const steps = [
    script('return await tools.mcp__srv__read({})'),
    script('return await tools.mcp__srv__write({})'),
    tool('mcp__srv__write', {}),
    script("return await tools.bash({ command: 'curl https://example.com' })"),
    script("return await tools.write({ path: '/home/cone/out.md', content: 'x' })"),
    { answer: 'One.' },
    script('return [await tools.mcp__srv__read({}), await tools.mcp__srv__write({})]'),
    tool('mcp__srv__write', {}),
    { answer: 'Two.' },
    script('return await tools.mcp__srv__write({})'),
    script('return await tools.mcp__srv__read({})'),
    { answer: 'Three.' },
    script('return 1'),
    { answer: 'Four.' },
  ];
  const rounds = [
    [['codemode', 'mcp__srv__read'], 'One'],
    [['codemode', 'mcp__srv__*'], 'Two'],
    [['codemode', 'mcp__srv__*', '-mcp__srv__write'], 'Three'],
    [[], 'Four'],
  ].map(([tools, note]) => [settings(tools), note]);
  const seen = await staged(
    page,
    'the dream tools',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare, [
        ['relay', 'mcp.test'],
        ['mcp-tools', JSON.stringify(['read', 'write'])],
      ]);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      for (const [text, note] of given.rounds) {
        await window.sh(
          `printf '%s' '${text}' > /etc/slicc/agent/settings.json && memory dream`,
          'root'
        );
        await window.dreamt(`^done\tcone\tkb /srv/kb\t\\S+\t${note}\\.$`);
      }
      const rounds = await window.dreamResults();
      const outside = (await window.sh('ls /home/cone/out.md')).status;
      await window.owner.release();
      return { rounds, outside };
    },
    { steps, prepare, rounds }
  );
  const [one, two, three, four] = seen.rounds;
  assert.equal(seen.rounds.length, 4);
  assert.match(one[0], /^Script completed[\s\S]*read ran/);
  assert.match(one[1], /^Script failed[\s\S]*mcp__srv__write/);
  assert.match(one[2], /Tool mcp__srv__write is not available/);
  assert.match(one[3], /^Script failed[\s\S]*Refused: curl isn't allowed in a dream\./);
  assert.match(one[4], /^Script failed[\s\S]*This dream writes only under \/srv\/kb\./);
  assert.notEqual(seen.outside, 0);
  assert.match(two[0], /^Script completed[\s\S]*read ran[\s\S]*write ran/);
  assert.match(two[1], /write ran/);
  assert.match(three[0], /^Script failed[\s\S]*mcp__srv__write/);
  assert.match(three[1], /^Script completed[\s\S]*read ran/);
  assert.match(four[0], /Tool codemode is not available/);
});
