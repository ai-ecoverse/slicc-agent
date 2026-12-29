import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings, folders, helpers, keyOf, QUIET, tool } from './fixtures/dreams.mjs';

const chrome = await launch();
after(() => chrome.close());

const copyOf = (root) => `/var/lib/slicc/agent/dreams/${keyOf(root)}/bundle`;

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

const DEPTH = 14;
const QUOTES = `"${"'".repeat(250)}"`;
const LONG = Array(DEPTH).fill(QUOTES).join('/');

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
        'shopt -s globstar; cd /mnt/kb/wiki && printf "%s\\n" ** && cat who.txt copied.md both.md same.md case.md topic mixed/m.md sub/deep/new.md .git/HEAD'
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
    /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\. Kept as changed in \/mnt\/kb\/wiki during the dream: both\.md\. Not written, because something else is in the way: mixed\. So no old text was removed, and these are as before: Case\.md, gone\.md, .*\. The files as they were before are in \S+ for 30 days\. The next dream files these turns again\.$/m
  );
  const [who] = /dream-[0-9a-f]{10}/.exec(seen.after) ?? [];
  assert.deepEqual(seen.after.trim().split('\n'), [
    ...['Case.md', 'both.md', 'case.md', 'copied.md', 'gone.md', 'group', 'group/inner'],
    ...['group/inner/y.md', 'group/x.md', 'mixed', 'mixed/late.md', 'mixed/m.md', 'old.md'],
    ...['same.md', 'sub', 'sub/deep', 'sub/deep/new.md', 'topic', 'who.txt'],
    ...[who, 'old', 'mine', 'same', 'Case', 'flat', 'm', 'new', 'ref'],
  ]);
  assert.match(seen.groups, /^dream-[0-9a-f]{10}( users)?\n$/);
  assert.doesNotMatch(seen.members, /dream-/);
  assert.match(seen.left, /^[0-9a-f]{10}-saved-\d+\n$/);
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
    /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\. Kept as changed in \/mnt\/kb\/wiki during the dream: edited\.md, gone\.md, group\/x\.md, new\.md\. Not written, because something else is in the way: group\. So no old text was removed, and these are as before: fine\.md\. The files as they were before are in \S+ for 30 days\. The next dream files these turns again\.$/m
  );
  assert.equal(seen.after, 'edited.md fine.md gone.md group new.md\nlate\nold\nlate\nlate\nlate\n');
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
  '  [ -L /mnt/kb/wiki/zone ] || { rm -r /mnt/kb/wiki/zone && ln -s /home/cone/outside /mnt/kb/wiki/zone; } ;;',
  'esac',
  'exit $status',
].join('\n');

test('dreams: a folder in a mounted host folder that becomes a link to one outside during the write-back is not followed, and the note names what is not written', async (t) => {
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
        `mkdir -p /usr/local/bin && cd /usr/local/bin && printf '%s' '${given.swapped}' | tee mv mkdir >/dev/null && chmod 755 mv mkdir`
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^(done|failed)\tcone\tkb /mnt/kb/wiki\t');
      const listed = await window.dreams();
      const out = async (command) => (await window.sh(command)).stdout;
      const outside = await out('cd /home/cone/outside && echo * && cat old.md');
      const link = await out('readlink /mnt/kb/wiki/zone');
      await window.owner.release();
      return { made: made.status + made.stderr, listed, outside, link };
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
  assert.equal(seen.outside, 'old.md\ntheirs\n');
  assert.match(
    seen.listed,
    /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\. Not written, because something else is in the way: zone\/new\.md\. (So no old text was removed, and these are as before: zone\/old\.md\. )?The files as they were before are in \S+ for 30 days\. The next dream files these turns again\.$/m
  );
});

const HELD = [
  '#!/bin/bash',
  'PATH=/usr/bin',
  'case "$0 $*" in',
  '  */sleep*) by=$(tr "\\0" " " < /proc/$PPID/cmdline); [[ "$by" != *lock=*/agent/dreams/* ]] || at=waits ;;',
  '  *"-t /mnt/kb/wiki"*) at=write ;;',
  'esac',
  'if [ "$at" = waits ]; then : > /tmp/waits',
  'elif [ -p "/tmp/$at" ] && [ ! -e "/tmp/at-$at" ]; then : > "/tmp/at-$at"; cat "/tmp/$at"; fi',
  'exec "${0##*/}" "$@"',
].join('\n');

for (const [at, what] of [
  ['copy', 'the folder is copied starts over'],
  ['write', 'the changes are written back waits for what the earlier worker started'],
])
  test(`dreams: a dream over a mounted folder whose worker restarts while ${what} and still writes every change`, async (t) => {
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
        let held;
        window.guard = (port, agentId) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data, ports }) => {
            const copies = data?.method === 'writeFile' && /\/new-.*\/3\.md$/.test(data.args[0]);
            if (given.at === 'copy' && !held && copies) held = () => port.postMessage(data, ports);
            else port.postMessage(data, ports);
          };
          port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
          return port2;
        };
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
        if (given.at === 'copy') await when([every(100)], () => held, 'the held copy');
        else await window.atWork('ls /tmp/at-write', '/tmp/at-write\n', 'the held step');
        const ready = (await window.sh('ls /var/lib/slicc/agent/dreams/*/ready')).status;
        const early = await window.dreams();
        await window.sh('rm -f /tmp/waits');
        await window.owner.restart();
        if (given.at === 'copy') held();
        else {
          await window.atWork('ls /tmp/waits', '/tmp/waits\n', 'the wait for the earlier worker');
          await window.openGate('write');
        }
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
    assert.match(seen.left, /^[0-9a-f]{10}-saved-\d+\n$/);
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
  assert.match(seen.left, /^[0-9a-f]{10}-saved-\d+\n$/);
  assert.doesNotMatch(seen.members, /dream-/);
});

test("dreams: a listed folder in a cone's home that is a link to a folder of another user or of root gets no dream, and memory dreams says why", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const row = '^(done|failed)\tcone\tkb /home/cone/kb\t';
  const seen = await staged(
    page,
    'the links to other folders',
    async (given) => {
      await window.bootFolder(given);
      const out = async (command, user) => (await window.sh(command, user)).stdout;
      const state = () => out('cd / && stat -c "%n %U %a" home/other/notes/* srv/notes/*');
      await window.sh('mkdir -m 700 ~/notes && echo theirs > ~/notes/old.md', 'other');
      await window.sh('mkdir -p -m 700 /srv/notes && echo roots > /srv/notes/old.md');
      const before = await state();
      const rows = [];
      for (const to of ['/home/other/notes', '/srv/notes']) {
        await window.sh(`rm -f ~/kb && ln -s ${to} ~/kb`, 'cone');
        await window.sh('memory dream', 'cone');
        await window.dreamt(rows.length ? `${given.row}(?!.*/home/other/)` : given.row, {
          idle: true,
        });
        rows.push((await window.dreams()).trim());
      }
      const asked = await window.dreamResults();
      const after = await state();
      await window.owner.release();
      return { before, rows, asked, after };
    },
    {
      steps: [
        tool('bash', { command: 'cat old.md; echo new > new.md' }),
        { answer: 'Filed.' },
        { answer: 'Noted.' },
        { answer: 'Noted.' },
      ],
      prepare: folderSettings([], '/home/cone/kb'),
      row,
    }
  );
  const [other, root] = seen.rows;
  assert.match(
    other,
    /^failed\tcone\tkb \/home\/cone\/kb\t\S+\t\/home\/cone\/kb leads to \/home\/other\/notes, which belongs to other, not to cone: list a folder of cone's own in dream\.bundles/m
  );
  assert.match(
    root,
    /\t\/home\/cone\/kb leads to \/srv\/notes, which belongs to root, not to cone:/
  );
  assert.deepEqual(seen.asked, []);
  assert.equal(seen.after, seen.before);
});

test("dreams: a listed link in the cone's home to a mounted folder of the same cone is dreamt over, and if it leads to another folder at the end nothing is written to either", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(folders);
  await page.goto('/');
  const seen = await staged(
    page,
    'the link to the mounted folder',
    async (given) => {
      await window.bootFolder(given);
      await window.pending[0].insert();
      const out = async (command) => (await window.sh(command, 'cone')).stdout;
      const state = () => out('cd ~/next && cat * && cd /mnt/kb/wiki && cat *');
      await out(
        'mkdir ~/next /mnt/kb/wiki && echo next > ~/next/a.md && echo old > /mnt/kb/wiki/a.md && ln -s /mnt/kb/wiki ~/kb'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^done\tcone\tkb /home/cone/kb\t', { idle: true });
      const first = await state();
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      await window.atWork('cat /var/lib/slicc/agent/dreams/*/bundle/c.md', 'c\n', 'dream at work');
      await out('ln -sfn ~/next ~/kb');
      await window.openGate('looked');
      await window.dreamt('^failed\tcone\tkb /home/cone/kb\t');
      const listed = await window.dreams();
      const second = await state();
      await window.owner.release();
      return { first, listed, second };
    },
    {
      steps: [
        tool('bash', { command: 'echo b > b.md' }),
        { answer: 'Filed.' },
        tool('bash', { command: 'echo c > c.md; cat /tmp/looked' }),
        { answer: 'Filed.' },
        { answer: 'Noted.' },
      ],
      prepare: folderSettings([], '/home/cone/kb'),
    }
  );
  assert.equal(seen.first, 'next\nold\nb\n');
  assert.equal(seen.second, seen.first);
  assert.match(
    seen.listed,
    /^failed\tcone\tkb \/home\/cone\/kb\t\S+\tthe dream's changes weren't written to \/mnt\/kb\/wiki: \/home\/cone\/kb is another folder now\. The next dream files these turns again\./m
  );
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

const COUNTING_CP = [
  '#!/bin/bash',
  'PATH=/usr/bin; echo "$*" >> /tmp/cps',
  '[[ "$*" != *"- 21.md"* ]] || exit 1',
  'exec cp "$@"',
].join('\n');

for (const [where, kb, host] of [
  ["in the cone's home", '/home/cone/kb', false],
  ['in a linked folder', '/mnt/kb/wiki', true],
])
  test(`dreams: a knowledge base ${where} with many notes is copied with a few commands, and a note that can't be read takes no other one along`, async (t) => {
    const page = await chrome.page(t);
    for (const init of [helpers, folders]) await page.init(init);
    await page.goto('/');
    const seen = await staged(
      page,
      'the many notes',
      async (given) => {
        window.guard = (port, agentId) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data, ports }) => {
            const bad = data?.method === 'readFile' && /\/- 2[15]\.md$/.test(data.args[0]);
            if (agentId === 'cone:cone' && bad)
              port1.postMessage({ id: data.id, error: 'EIO: no answer', code: 'EIO' });
            else port.postMessage(data, ports);
          };
          port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
          return port2;
        };
        await window.bootFolder(given);
        await window.sh(
          `mkdir -p /usr/local/bin ${given.kb}; chown cone:cone ${given.kb}; : > /tmp/cps; chmod 666 /tmp/cps; printf '%s' '${given.cp}' > /usr/local/bin/cp; chmod 755 /usr/local/bin/cp`
        );
        await window.sh(
          `cd ${given.kb} && for n in {1..40}; do echo $n > "- $n.md"; done; echo two > $'two\\nlines.md'`,
          'cone'
        );
        await window.closeGate('looked');
        await window.sh('memory dream', 'cone');
        const base = '/var/lib/slicc/agent/dreams/*/base';
        await when(
          [every(200)],
          async () => (await window.sh(`[ -e ${base}/../ready ]`)).status === 0,
          'the copy'
        );
        const { stdout } = await window.sh(
          `cd ${base} && set -- *; echo $#; cat -- "- 20.md" "- 22.md" "- 25.md" $'two\\nlines.md'; ls -- "- 21.md" 2>/dev/null; wc -l < /tmp/cps`
        );
        await window.openGate('looked');
        await window.owner.release();
        return stdout.trim().split('\n');
      },
      {
        kb,
        host,
        cp: COUNTING_CP,
        steps: [tool('bash', { command: 'cat /tmp/looked' }), { answer: 'Filed.' }],
        prepare: folderSettings([], kb),
      }
    );
    const calls = Number(seen.pop());
    assert.deepEqual(seen, ['40', '20', '22', '25', 'two']);
    assert.ok(calls < 20, `${calls} commands`);
  });

const copying = () => {
  window.onCopy = (method, act) => {
    window.guard = (port, agentId) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = async ({ data, ports }) => {
        const asked = agentId === 'cone:cone' && data?.op === 'fs' && data.method === method;
        const code = asked ? await act(data.args[0]) : undefined;
        if (code) port1.postMessage({ id: data.id, error: `${code}: no answer`, code });
        else port.postMessage(data, ports);
      };
      port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
      return port2;
    };
  };
  window.whileCopied = async (command) => {
    const at = '/var/lib/slicc/agent/dreams/*';
    await window.closeGate('looked');
    await window.sh('memory dream', 'cone');
    await when(
      [every(200)],
      async () => (await window.sh(`[ -e ${at}/ready ]`)).status === 0,
      'the copy'
    );
    const { stdout } = await window.sh(`cd ${at}/bundle/.. && ${command}`);
    await window.openGate('looked');
    return stdout.trim().split('\n');
  };
  window.outside = async () =>
    (await window.sh('cd /srv/out && stat -c "%a %n" . .hidden run shut sub sub/x.md')).stdout;
};

const LOOKING = [tool('bash', { command: 'cat /tmp/looked' }), { answer: 'Filed.' }];
const OUTSIDE =
  'mkdir -p /srv/out/sub && cd /srv/out && for name in .hidden run shut x.md sub/x.md; do echo out > $name; done';

test('dreams: a dream over a read-only linked folder with links to a folder outside copies the links and changes nothing there', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, copying]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the links out of a read-only folder',
    async (given) => {
      await window.bootFolder(given);
      await window.sh(given.outside);
      await window.sh(
        `mkdir -p ${given.kb}/sub && cd ${given.kb} && echo a > a.md && ln -s /srv/out link && ln -s /srv/out sub/link && ln -s /srv/out/run file`,
        'cone'
      );
      const [uid, gid] = (await window.sh('id -u cone; id -g cone')).stdout.trim().split('\n');
      await window.kernel.umount('/mnt/kb');
      await window.kernel.mount({
        type: 'hostfs',
        source: 'device/kb',
        target: '/mnt/kb',
        options: { uid, gid, ro: '' },
      });
      const before = await window.outside();
      const copied = await window.whileCopied(
        'stat -c "%a %n" bundle bundle/a.md bundle/sub base/a.md && readlink bundle/link base/sub/link bundle/file'
      );
      await window.dreamt('^(done|failed)\tcone\tkb /mnt/kb/wiki\t');
      const listed = await window.dreams();
      const after = await window.outside();
      await window.owner.release();
      return { before, copied, listed, after };
    },
    {
      kb: '/mnt/kb/wiki',
      host: true,
      outside: OUTSIDE,
      steps: LOOKING,
      prepare: folderSettings([]),
    }
  );
  assert.match(seen.before, /^755 \.\n644 \.hidden\n644 run\n/);
  assert.equal(seen.after, seen.before);
  assert.deepEqual(seen.copied, [
    '750 bundle',
    '440 bundle/a.md',
    '550 bundle/sub',
    '400 base/a.md',
    '/srv/out',
    '/srv/out',
    '/srv/out/run',
  ]);
  assert.match(seen.listed, /^done\tcone\tkb \/mnt\/kb\/wiki\t\S+\tFiled\.$/m);
});

test('dreams: when notes or their folder are swapped for links to a folder outside while a dream copies them, nothing there is changed or copied', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, copying]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the notes that become links',
    async (given) => {
      const swaps = {
        'a.md': 'rm -f big.md && ln -s /srv/out/shut big.md',
        'run.sh': 'rm run.sh && ln -s /srv/out/run run.sh',
        'shut.md': 'rm -f shut.md && ln -s /srv/out/shut shut.md',
        'sub/x.md': 'rm -r sub && ln -s /srv/out sub',
      };
      window.onCopy('readFile', async (path) => {
        const swap = swaps[path.slice(given.kb.length + 1)];
        if (!swap) return undefined;
        await window.sh(`cd ${given.kb} && ${swap}`, 'cone');
        return path.endsWith('/a.md') ? undefined : 'EIO';
      });
      await window.bootFolder(given);
      await window.sh(given.outside);
      await window.sh(
        `mkdir -p ${given.kb}/sub && cd ${given.kb} && for name in a.md run.sh shut.md sub/x.md; do echo mine > $name; done && chmod 755 run.sh && head -c 2000000 /dev/zero > big.md && chmod 444 shut.md big.md`,
        'cone'
      );
      const before = await window.outside();
      const copied = await window.whileCopied(
        'for way in bundle base; do cat $way/a.md; readlink $way/run.sh $way/shut.md $way/big.md; ls $way/sub; done'
      );
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const after = await window.outside();
      await window.owner.release();
      return { before, copied, after };
    },
    {
      kb: '/home/cone/kb',
      outside: OUTSIDE,
      steps: LOOKING,
      prepare: folderSettings([], '/home/cone/kb'),
    }
  );
  assert.match(seen.before, /^755 \.\n644 \.hidden\n644 run\n644 shut\n/);
  assert.equal(seen.after, seen.before);
  assert.deepEqual(seen.copied, [
    ...['mine', '/srv/out/run', '/srv/out/shut', '/srv/out/shut'],
    ...['mine', '/srv/out/run', '/srv/out/shut', '/srv/out/shut'],
  ]);
});

const LATE_CHMOD = [
  '#!/bin/bash',
  'if [[ "$*" == "700 "*"/new-"* ]] && [ ! -e /tmp/at-late ]; then',
  '  : > /tmp/at-late; cat /tmp/late; /usr/bin/chmod "$@"; : > /tmp/late-over; exit',
  'fi',
  'exec /usr/bin/chmod "$@"',
].join('\n');

test("dreams: when SLICC stops while it copies a folder, a command of that copy that ends later changes nothing in the next dream's copy", async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the command that ends late',
    async (given) => {
      await window.bootFolder(given);
      await window.sh(
        `mkdir -p /usr/local/bin && printf '%s' '${given.chmod}' > /usr/local/bin/chmod && /usr/bin/chmod 755 /usr/local/bin/chmod`
      );
      await window.sh(
        `mkdir -p ${given.kb} && cd ${given.kb} && echo a > a.md && ln -s a.md link`,
        'cone'
      );
      for (const gate of ['late', 'looked']) await window.closeGate(gate);
      await window.sh('memory dream', 'cone');
      await window.atWork('ls /tmp/at-late', '/tmp/at-late\n', 'the held command');
      await window.owner.restart();
      const at = '/var/lib/slicc/agent/dreams/*';
      await window.atWork(`stat -c %a ${at}/bundle/..`, '710\n', 'the next copy');
      const before = (await window.sh(`cd ${at}/bundle/.. && stat -c "%a %n" . *`)).stdout;
      await window.openGate('late');
      await window.atWork('ls /tmp/late-over', '/tmp/late-over\n', 'the end of the command');
      const after = (await window.sh(`cd ${at}/bundle/.. && stat -c "%a %n" . *`)).stdout;
      await window.openGate('looked');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const notes = (await window.sh(`cd ${given.kb} && cat a.md new.md`)).stdout;
      await window.owner.release();
      return { before, after, notes };
    },
    {
      kb: '/home/cone/kb',
      chmod: LATE_CHMOD,
      steps: [
        tool('bash', { command: 'cat /tmp/looked' }),
        tool('bash', { command: 'cat a.md > new.md' }),
        { answer: 'Filed.' },
      ],
      prepare: folderSettings([], '/home/cone/kb'),
      extra: [['persist', '/.slicc/test-dream-late']],
    }
  );
  assert.equal(seen.before, '710 .\n700 base\n750 bundle\n600 ready\n');
  assert.equal(seen.after, seen.before);
  assert.equal(seen.notes, 'a\na\n');
});

test("dreams: when a dream's copy is removed while it is being made, the dream fails and the notes stay as they are", async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, copying]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the copy that is removed',
    async (given) => {
      let removed = 0;
      window.onCopy('readdir', async (path) => {
        if (path !== given.kb || removed) return undefined;
        removed += 1;
        await window.sh(`rm -r ${given.copy}`);
        return undefined;
      });
      await window.bootFolder(given);
      await window.sh(
        `mkdir -p ${given.kb}/sub && cd ${given.kb} && echo a > a.md && echo b > sub/b.md`,
        'cone'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt('^(done|failed)\tcone\tkb /home/cone/kb\t');
      const listed = await window.dreams();
      const notes = await window.sh(`cd ${given.kb} && cat a.md sub/b.md; ls -A`);
      const left = await window.sh(`[ -e ${given.copy} ]`);
      await window.owner.release();
      return { removed, listed, notes: notes.stdout, left: left.status };
    },
    {
      kb: '/home/cone/kb',
      copy: `/var/lib/slicc/agent/dreams/${keyOf('/home/cone/kb')}`,
      steps: [tool('bash', { command: 'echo new > new.md' }), { answer: 'Filed.' }],
      prepare: folderSettings([], '/home/cone/kb'),
    }
  );
  assert.equal(seen.removed, 1);
  assert.match(
    seen.listed,
    /^failed\tcone\tkb \/home\/cone\/kb\t\S+\t\/home\/cone\/kb couldn't be copied: /m
  );
  assert.equal(seen.notes, 'a\nb\na.md\nsub\n');
  assert.equal(seen.left, 1);
});

test('dreams: a dream asks a linked computer only a few times for each note it copies', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the questions to the linked computer',
    async (given) => {
      let asked = 0;
      window.linked = (connect) => async () => {
        const grant = await connect();
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
          asked += 1;
          grant.port.postMessage(data);
        };
        grant.port.onmessage = ({ data }) => port1.postMessage(data);
        return { ...grant, port: port2 };
      };
      await window.bootFolder(given);
      await window.sh(
        `mkdir -p ${given.kb}/{a..e} && cd ${given.kb} && for n in {1..40}; do for sub in {a..e}; do echo $n > $sub/$n.md; done; done`,
        'cone'
      );
      await window.closeGate('looked');
      const before = asked;
      await window.sh('memory dream', 'cone');
      const at = '/var/lib/slicc/agent/dreams/*';
      await when(
        [every(200)],
        async () => (await window.sh(`[ -e ${at}/ready ]`)).status === 0,
        'the copy'
      );
      const during = asked - before;
      const notes = await window.sh(
        `shopt -s globstar; for way in bundle base; do set -- ${at}/$way/**/*.md; echo $#; done; cat ${at}/base/e/40.md`
      );
      await window.openGate('looked');
      await window.owner.release();
      return { during, notes: notes.stdout };
    },
    {
      kb: '/mnt/kb/wiki',
      host: true,
      steps: [tool('bash', { command: 'cat /tmp/looked' }), { answer: 'Filed.' }],
      prepare: folderSettings([]),
    }
  );
  assert.equal(seen.notes, '200\n200\n40\n');
  assert.ok(seen.during < 200 * 8, `asked ${seen.during} times`);
});

const longPaths = (page, count, until) =>
  staged(
    page,
    'the long paths',
    async (given) => {
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      const deep = `/home/cone/kb/${given.deep}`;
      await window.sh(
        `mkdir -p ${deep} && cd ${deep} && touch kept.md old{1..${given.count}}.md`,
        'cone'
      );
      await window.sh('memory dream', 'cone');
      await window.dreamt(given.until);
      const saved = `/var/lib/slicc/agent/dreams/*-saved-*/files/${given.deep}`;
      const out = {
        saved: (await window.sh(`ls ${saved} | wc -l`)).stdout,
        folder: (await window.sh(`ls ${deep}`)).stdout,
      };
      await window.owner.release();
      return out;
    },
    {
      steps: [tool('bash', { command: 'tidy' }), { answer: 'Filed.' }],
      prepare: `${folderSettings(['tidy'], '/home/cone/kb')} && mkdir -p /usr/local/bin && printf '%s\\n' '#!/bin/bash' 'shopt -s globstar; for at in **/kept.md; do echo new > "\${at%kept.md}new.md"; done; rm -- **/old*.md' > /usr/local/bin/tidy && chmod 755 /usr/local/bin/tidy`,
      deep: LONG,
      count,
      until,
    }
  );

test("dreams: when the quoted paths of the files a dream removes don't fit in one command, all of them are saved before the first change", async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await longPaths(page, 25, '^saved\tkb /home/cone/kb\t');
  assert.equal(seen.saved, '25\n');
});

test('dreams: a dream files notes whose paths are about as long as a path can be', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await longPaths(page, 1, '^done\tcone\tkb /home/cone/kb\t\\S+\tFiled\\.$');
  assert.deepEqual(seen, { saved: '1\n', folder: 'kept.md\nnew.md\n' });
});

const slowly = () => {
  window.reading = { hang: true, copies: 0 };
  window.guard = (port, agentId) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data, ports }) => {
      const lists = data?.op === 'fs' && data.method === 'readdir' && data.args[0] === window.kb;
      if (agentId === 'cone:cone' && lists) {
        window.reading.copies += 1;
        if (window.reading.hang) return;
      }
      const ask = () => port.postMessage(window.counted?.(data) ?? data, ports);
      if (lists && window.reading.wait) setTimeout(ask, window.reading.wait);
      else ask();
    };
    port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
    return port2;
  };
  window.slowCopies = async (given) => {
    window.kb = given.kb;
    await window.bootFolder(given);
    await window.sh(
      `mkdir -p ${given.kb}/sub/deep && cd ${given.kb} && touch {1..5}.md sub/{1..4}.md sub/deep/{1..3}.md .hidden`,
      'cone'
    );
  };
  window.outOfTime = async (n) => {
    await when([every(200)], async () => window.reading.copies === n, `copy ${n}`);
    window.worker.postMessage({ over: 900_000 });
  };
  window.ended = async (what, matches) => {
    const row = async () => (await window.dreams()).split('\n').find((line) => matches.test(line));
    await when([every(200)], row, what);
    return row();
  };
  window.nextDream = async (n) => {
    const last = async () =>
      (await window.dreams()).split('\n').find((line) => /^(done|failed|skipped)\t/.test(line));
    const before = await last();
    await window.connection.prompt('Go on.');
    await when(
      [every(200)],
      async () => (await last()) !== before || window.reading.copies > n,
      'the next dream'
    );
    return { row: await last(), copies: window.reading.copies };
  };
};

const tooLarge = {
  kb: '/mnt/kb/wiki',
  host: true,
  steps: Array(8).fill({ answer: 'Noted.' }),
  prepare: `mkdir -p /etc/slicc/agent /mnt/kb && printf '%s' '${JSON.stringify({
    ...QUIET,
    dream: { idleMinutes: 0.03, memory: false, bundles: ['/mnt/kb/wiki'] },
  })}' > /etc/slicc/agent/settings.json`,
  extra: [['waits', '1']],
};

test('dreams: a folder that takes too long to copy is named with its number of files and what helps, later dreams there are skipped without copying, and one by hand tries again', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, slowly]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the large folder',
    async (given) => {
      await window.slowCopies(given);
      await window.connection.prompt('Go on.');
      await window.outOfTime(1);
      const first = await window.ended('the first dream', / It has 12 files\. /);
      const next = await window.nextDream(1);
      const licks = window.licks();
      window.reading.hang = false;
      await window.sh('memory dream', 'cone');
      const byHand = await window.ended('the one by hand', /^done\t|\tnothing new since its last/);
      const copies = window.reading.copies;
      await window.owner.release();
      return { first, next, licks, byHand, copies };
    },
    tooLarge
  );
  const said =
    /\tcopying \/mnt\/kb\/wiki takes longer than 15 minutes, so SLICC gave up\. It has 12 files\. .*list a smaller folder in dream\.bundles\. /;
  assert.match(seen.first, said);
  assert.match(seen.next.row, /^skipped\t/);
  assert.match(seen.next.row, said);
  assert.equal(seen.next.copies, 1);
  assert.ok(seen.byHand);
  assert.ok(seen.copies > 1);
  assert.deepEqual(seen.licks, ["A knowledge-base dream can't run: /mnt/kb/wiki"]);
});

test('dreams: memory dreams shows how long the start of a knowledge-base dream took and where the time went, also for one that was given up', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, slowly]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the times',
    async (given) => {
      await window.slowCopies(given);
      const row = async (state) => {
        await window.dreamt(`^${state}\tcone\tkb /mnt/kb/wiki\t`);
        return (await window.dreamRows()).split('\n')[0].split('\t').slice(4);
      };
      await window.sh('memory dream', 'cone');
      await window.outOfTime(1);
      const givenUp = await row('failed');
      await when(
        [changed, every(200)],
        () => JSON.stringify(window.agent.messages()).includes('Noted.'),
        'the answer to the notice'
      );
      window.reading = { ...window.reading, hang: false, wait: 1000 };
      await window.sh(given.slow);
      await window.sh('memory dream', 'cone');
      const done = await row('done');
      await window.owner.release();
      return { givenUp, done };
    },
    {
      ...tooLarge,
      steps: [{ answer: 'Noted.' }, { answer: 'Filed.' }],
      prepare: folderSettings([]),
      slow: `mkdir -p /usr/local/bin && printf '%s\\n' '#!/bin/bash' 'sleep 1' 'exec /usr/bin/chmod "$@"' > /usr/local/bin/chmod && /usr/bin/chmod 755 /usr/local/bin/chmod`,
    }
  );
  assert.equal(seen.givenUp.length, 2);
  assert.match(seen.givenUp[0], / It has 12 files\. /);
  assert.match(seen.givenUp[1], /^start \d+\.\d s: notes \d+\.\d, other \d+\.\d$/);
  assert.equal(seen.done.length, 2);
  assert.equal(seen.done[0], 'Filed.');
  const times =
    /^start (\d+\.\d) s: notes (\d+\.\d), modes (\d+\.\d), other (\d+\.\d) \(12 notes\)$/.exec(
      seen.done[1]
    );
  assert.ok(times, seen.done[1]);
  const [total, ...steps] = times.slice(1).map(Number);
  for (const step of steps) assert.ok(step >= 0.9, seen.done[1]);
  assert.ok(Math.abs(steps.reduce((sum, step) => sum + step) - total) < 0.25, seen.done[1]);
});

test('dreams: a folder that took too long to copy is tried again once it has clearly fewer files, and if that takes too long as well, its new number of files counts', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, slowly]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the smaller folder',
    async (given) => {
      await window.slowCopies(given);
      await window.connection.prompt('Go on.');
      await window.outOfTime(1);
      await window.ended('the first dream', / It has 12 files\. /);
      await window.sh(`rm ${given.kb}/{1..3}.md`, 'cone');
      await window.connection.prompt('Go on.');
      await window.outOfTime(2);
      await window.ended('the second try', / It has 9 files\. /);
      const next = await window.nextDream(2);
      await window.owner.release();
      return next;
    },
    tooLarge
  );
  assert.equal(seen.copies, 2);
  assert.match(seen.row, /^skipped\t.* It has 9 files\. /);
});

const uncounted = () => {
  window.counts = { hang: true, hung: 0 };
  window.counted = (data) => {
    const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
    if (!window.counts.hang || !script.includes('all=(**/*) dirs=(**/)')) return undefined;
    window.counts.hung += 1;
    return { ...data, argv: [...data.argv.slice(0, -1), `sleep 600; ${script}`] };
  };
  window.uncounted = async (what) => {
    const row = async () =>
      (await window.dreams())
        .split('\n')
        .find((line) => line.includes('Counting its files takes longer than 3 minutes too.'));
    await when(
      [every(200)],
      async () => {
        if (window.counts.hung) window.worker.postMessage({ over: 180_000 });
        return row();
      },
      what
    );
    return row();
  };
};

test("dreams: when a folder that takes too long to copy can't be counted in time either, the dream says so, and later dreams there are skipped without copying or counting", async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, slowly, uncounted]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the folder that is not counted',
    async (given) => {
      await window.slowCopies(given);
      await window.connection.prompt('Go on.');
      await window.outOfTime(1);
      const first = await window.uncounted('the first dream');
      const next = await window.nextDream(1);
      await window.owner.release();
      return { first, next, counts: window.counts.hung };
    },
    tooLarge
  );
  const said =
    /\tcopying \/mnt\/kb\/wiki takes longer than 15 minutes, so SLICC gave up\. Counting its files takes longer than 3 minutes too\. .* SLICC tries this one again after 7 days, or when you run memory dream$/;
  assert.equal(seen.next.copies, 1);
  assert.match(seen.first, said);
  assert.match(seen.next.row, /^skipped\t/);
  assert.match(seen.next.row, said);
  assert.equal(seen.counts, 1);
});

test('dreams: when a folder known as too large to copy takes too long to count before a later dream, that dream is skipped without copying', async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, slowly, uncounted]) await page.init(init);
  await page.goto('/');
  const seen = await staged(
    page,
    'the count before a dream',
    async (given) => {
      window.counts.hang = false;
      await window.slowCopies(given);
      await window.connection.prompt('Go on.');
      await window.outOfTime(1);
      await window.ended('the first dream', / It has 12 files\. /);
      window.counts.hang = true;
      await window.connection.prompt('Go on.');
      const row = await window.uncounted('the dream that is not counted');
      const copies = window.reading.copies;
      await window.owner.release();
      return { row, copies };
    },
    tooLarge
  );
  assert.match(
    seen.row,
    /^skipped\t.*\tcopying \/mnt\/kb\/wiki takes longer than 15 minutes, so SLICC gave up\. Counting its files takes longer than 3 minutes too\. /
  );
  assert.equal(seen.copies, 1);
});
