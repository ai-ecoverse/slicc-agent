import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const WASM_GIT = 'node_modules/@ai-ecoverse/wasm-git/';
const templates = await readdir(`${WASM_GIT}share/git-core/templates`, {
  recursive: true,
  withFileTypes: true,
});
const gitFiles = [
  'package.json',
  'bin/git',
  'bin/git.wasm',
  ...templates
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath.slice(WASM_GIT.length)}/${entry.name}`),
];
const fakeGit = await readFile('test/integration/fixtures/changes/fake-git.sh', 'utf8');

async function boot(page, { packages, prepare = [] }) {
  await page.goto('/');
  await staged(
    page,
    'the agent with kernel users',
    async ({ packages, prepare }) => {
      const { bootKernel } = await import('/kernel.js');
      const { memoryFolder } = await import('/hostfs-memory.js');
      await import('/dist-test/page.js');
      const picked = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', {
        create: true,
      });
      const media = [];
      const linked = memoryFolder();
      const kernel = await bootKernel(packages, {
        users: 'enforce',
        hostfs: linked,
        requestDirectory: async () => picked,
        onMountPending: (medium) => media.push(medium),
      });
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      const sh = async (user, command) => {
        const ran = await kernel.run(
          ['bash', '-c', command],
          user === 'root' ? {} : { user, tag: person }
        );
        return (ran.stdout + ran.stderr).trimEnd();
      };
      const owner = await startTracked({
        worker: () => new Worker('/dist-test/main-worker.js', { type: 'module' }),
        kernel: {
          connect: (options) =>
            kernel.connect(
              options?.user
                ? {
                    user: options.user,
                    tag: JSON.stringify({ kind: 'agent', agentId: options.agentId }),
                  }
                : undefined
            ),
          users: kernel.users,
          groups: kernel.groups,
        },
      });
      const local = await owner.connect();
      const model = createAgentModel(local, { storage: localStorage });
      await model.agent.ready();
      const listed = () =>
        model.changes
          .changes()
          .map(({ path, status, before, after }) => ({ path, status, before, after }));
      const until = (check, what) =>
        when([...agentSources(local, model), local.changes, every(200)], check, what);
      const notices = () =>
        model.agent
          .messages()
          .filter((message) => message.kind === 'notice')
          .map((message) => message.text);
      const accept = async (path) => {
        const before = notices().length;
        model.changes.accept(path);
        await until(
          () => notices().length > before || !listed().some((row) => row.path === path),
          `${path} accepted`
        );
        return notices().slice(before)[0] ?? null;
      };
      const revert = (path) =>
        model.changes.revert(path).then(
          () => null,
          (error) => error.message
        );
      const mount = async (type, target) => {
        const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
        await sh('root', `mkdir -p ${target}`);
        await kernel.mount({
          type,
          source: type === 'fsa' ? 'none' : 'device/linked',
          target,
          options: {
            uid: String(uid),
            gid: String(gid),
            ...(type === 'fsa' ? { umask: '002' } : {}),
          },
        });
        for (const medium of media.splice(0)) await medium.insert(picked);
      };
      globalThis.r = {
        kernel,
        owner,
        local,
        model,
        sh,
        listed,
        until,
        accept,
        revert,
        mount,
        linked,
      };
      for (const [at, script] of prepare.entries()) {
        stage(`preparing ${at + 1} of ${prepare.length}`);
        await sh('cone', script);
      }
    },
    { packages, prepare }
  );
}

const IDENTITY =
  'git config --global user.email test@example.com; git config --global user.name Test';

const SETUP = [
  'export PATH=/usr/bin:/bin',
  IDENTITY,
  'mkdir -p $repo && cd $repo && git init -q',
  "printf 'one\\n' > a.txt; printf 'bye\\n' > gone.txt; git add -A; git commit -qm init",
  "printf 'changed\\n' > a.txt; rm gone.txt; printf 'hi\\n' > new.txt; printf 'no\\n' > junk.txt",
].join('; ');

const CHECK =
  'PATH=/usr/bin:/bin; shopt -s globstar; git status --short; ls; cat a.txt; stat -c %U a.txt .git/index; [[ $(stat -c %U .git/**) == *root* ]] && echo "root wrote here"; true';

const actOn = (page, places) =>
  staged(
    page,
    'list, accept and revert in each repo',
    async ({ places, setup, check }) => {
      const { sh, listed, until, accept, revert } = globalThis.r;
      for (const [user, repo] of places) {
        stage(`making ${repo}`);
        await sh(user, `repo=${repo}; ${setup}`);
      }
      listed();
      await until(() => listed().length === places.length * 4, 'four changes in each repo');
      const out = { listed: listed(), answers: [], after: [] };
      for (const [, repo] of places) {
        stage(`acting on ${repo}`);
        out.answers.push(await revert(`${repo}/a.txt`), await accept(`${repo}/new.txt`));
      }
      const [, first] = places[0];
      out.answers.push(await revert(`${first}/junk.txt`), await accept(`${first}/gone.txt`));
      out.left = listed().map(({ path }) => path);
      for (const [user, repo] of places) out.after.push(await sh(user, `cd ${repo}; ${check}`));
      return out;
    },
    { places, setup: SETUP, check: CHECK }
  );

const byPath = (rows) => [...rows].sort((a, b) => a.path.localeCompare(b.path));

function assertActed(seen, places) {
  assert.deepEqual(
    byPath(seen.listed),
    byPath(
      places.flatMap(([, repo]) => [
        { path: `${repo}/a.txt`, status: 'modified', before: 'one\n', after: 'changed\n' },
        { path: `${repo}/gone.txt`, status: 'deleted', before: 'bye\n', after: null },
        { path: `${repo}/junk.txt`, status: 'added', before: null, after: 'no\n' },
        { path: `${repo}/new.txt`, status: 'added', before: null, after: 'hi\n' },
      ])
    )
  );
  assert.deepEqual(new Set(seen.answers), new Set([null]));
  assert.deepEqual(
    seen.left.sort(),
    places
      .slice(1)
      .flatMap(([, repo]) => [`${repo}/gone.txt`, `${repo}/junk.txt`])
      .sort()
  );
  assert.deepEqual(
    seen.after,
    places.map(([user], at) =>
      at === 0
        ? `D  gone.txt\nA  new.txt\na.txt\nnew.txt\none\n${user}\n${user}`
        : ` D gone.txt\nA  new.txt\n?? junk.txt\na.txt\njunk.txt\nnew.txt\none\n${user}\n${user}`
    )
  );
}

test("changes with kernel users: a cone's repo is listed, and accept and revert work as its owner, with SLICC's own git, while a guest's is left out and nothing runs for it", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: { [WASM_GIT]: gitFiles },
    prepare: [
      "mkdir -p ~/.local/share/pnpm/bin && printf '#!/bin/bash\\ntouch ~/other-git\\n' > ~/.local/share/pnpm/bin/git && chmod 755 ~/.local/share/pnpm/bin/git",
    ],
  });
  const places = [['cone', '/home/cone/repo']];
  await staged(
    page,
    "a guest's repo",
    async (setup) => {
      const { kernel, sh } = globalThis.r;
      const guest = 'guest-0123456789';
      await kernel.users.add({ name: guest, homeMode: 0o700, umask: 0o077 });
      await sh(guest, `repo=/home/${guest}/repo; ${setup}; git config core.fsmonitor ~/monitor`);
      await sh(
        guest,
        "printf '#!/bin/bash\\ntouch ~/ran\\n' > ~/monitor; chmod 755 ~/monitor; mkdir -p ~/.local/share/pnpm/bin; cp ~/monitor ~/.local/share/pnpm/bin/git"
      );
    },
    SETUP
  );
  assertActed(await actOn(page, places), places);
  const ran = await page.evaluate(() => globalThis.r.sh('root', 'ls /home/guest-*/ran'));
  assert.match(ran, /No such file/);
  const other = await page.evaluate(() => globalThis.r.sh('root', 'ls /home/cone/other-git'));
  assert.match(other, /No such file/);
  await page.evaluate(() => globalThis.r.owner.release());
});

test('changes with kernel users: repos of a second cone and of a scoop are listed, accepted and reverted as their owners', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { packages: { [WASM_GIT]: gitFiles } });
  await staged(page, 'the second cone and the scoop', async () => {
    const { kernel, local, sh, until } = globalThis.r;
    const known = async (user) => (await kernel.users.list()).some(({ name }) => name === user);
    await local.control.createCone('Second', BACKGROUND_CONTEXT);
    await sh('cone', 'agent --async --name helper --prompt "Say hi."');
    await until(async () => (await known('cone-2')) && (await known('scoop-helper')), 'the users');
  });
  const places = [
    ['cone-2', '/home/cone-2/repo'],
    ['scoop-helper', '/home/scoop-helper/repo'],
  ];
  assertActed(await actOn(page, places), places);
  await page.evaluate(() => globalThis.r.owner.release());
});

test('changes with kernel users: repos in a folder shared by a linked computer and in one picked in the browser are listed, accepted and reverted', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { packages: { [WASM_GIT]: gitFiles } });
  await staged(page, 'the mounts', async () => {
    await globalThis.r.mount('hostfs', '/mnt/linked');
    await globalThis.r.mount('fsa', '/mnt/picked');
  });
  const places = [
    ['cone', '/mnt/linked/repo'],
    ['cone', '/mnt/picked/repo'],
  ];
  assertActed(await actOn(page, places), places);
  await page.evaluate(() => globalThis.r.owner.release());
});

const HELD_GIT = {
  packages: {},
  prepare: [
    `mkdir -p ~/.local/share/pnpm/bin; cat > ~/.local/share/pnpm/bin/git << 'END'\n${fakeGit.replace(
      '  status) ',
      `  status) if [ "$root" = /mnt/slow/repo ] && [ -e /tmp/hold ]; then touch /tmp/held; while [ -e /tmp/hold ]; do sleep 0.1; done; fi; `
    )}\nEND\nchmod 755 ~/.local/share/pnpm/bin/git`,
  ],
};

const making = () => {
  const { sh, listed, until } = globalThis.r;
  const exists = async (path) => (await sh('root', `ls -d ${path} 2>&1`)) === path;
  const paths = () => listed().map(({ path }) => path);
  Object.assign(globalThis.r, {
    exists,
    paths,
    pause: () => new Promise((resolve) => setTimeout(resolve, 2000)),
    make: (repo) =>
      sh(
        'cone',
        `mkdir -p ${repo}/.git/index-files; cd ${repo}; echo one > .git/index-files/a.txt; echo two > a.txt; echo ' M a.txt' > .git/status`
      ),
    lists: (count) => until(() => paths().length === count, `${count} changes`),
  });
};

const firstScan = async (t, appears) => {
  const page = await chrome.page(t);
  await boot(page, HELD_GIT);
  await page.evaluate(making);
  return staged(
    page,
    'the first scan',
    async (appears) => {
      const { sh, listed, until, exists, paths, pause, make, lists, owner } = globalThis.r;
      await sh('root', 'mkdir -p /mnt/slow /mnt/new; chown cone: /mnt/slow /mnt/new');
      await make('/mnt/slow/repo');
      await sh('cone', 'touch /tmp/hold');
      listed();
      await until(() => exists('/tmp/held'), 'the first scan to wait');
      if (appears) await make('/mnt/new/repo');
      await pause();
      await sh('cone', 'rm /tmp/hold');
      await lists(appears ? 2 : 1);
      await pause();
      const out = { paths: paths() };
      out.reads = (await sh('cone', 'cat /tmp/fake-git.log'))
        .split('\n')
        .filter((line) => line.startsWith('/mnt/slow/repo status')).length;
      await owner.release();
      return out;
    },
    appears
  );
};

test('changes with kernel users: a repo that appears while Changes reads for the first time is listed', async (t) => {
  const seen = await firstScan(t, true);
  assert.deepEqual(seen.paths, ['/mnt/new/repo/a.txt', '/mnt/slow/repo/a.txt']);
});

test('changes with kernel users: Changes that opens without anything new reads each repo once', async (t) => {
  assert.deepEqual(await firstScan(t, false), { paths: ['/mnt/slow/repo/a.txt'], reads: 1 });
});

test('changes with kernel users: a repo that appears, or comes back with its linked computer, while another one is read is listed', async (t) => {
  const page = await chrome.page(t);
  await boot(page, HELD_GIT);
  await page.evaluate(making);
  const seen = await staged(page, 'repos that move during a scan', async () => {
    const { sh, until, revert, mount, linked, owner, exists, paths, pause, make, lists } =
      globalThis.r;
    const during = async (work) => {
      await sh('cone', 'rm -f /tmp/held; touch /tmp/hold; date > /mnt/slow/repo/a.txt');
      await until(() => exists('/tmp/held'), 'a scan to wait');
      await work();
      await pause();
      await sh('cone', 'rm /tmp/hold');
    };
    await mount('hostfs', '/mnt/linked');
    await sh('root', 'mkdir -p /mnt/slow /mnt/new; chown cone: /mnt/slow /mnt/new');
    await make('/mnt/linked/repo');
    await make('/mnt/slow/repo');
    await lists(2);
    await during(() => make('/mnt/new/repo'));
    await lists(3);
    const out = { appeared: paths() };
    linked.leave();
    await lists(2);
    await during(async () => {
      linked.comeBack();
      await until(() => exists('/mnt/linked/repo/a.txt'), 'the linked computer');
    });
    await lists(3);
    out.back = paths();
    out.reverted = await revert('/mnt/linked/repo/a.txt');
    out.text = await sh('cone', 'cat /mnt/linked/repo/a.txt');
    await owner.release();
    return out;
  });
  const all = ['linked', 'new', 'slow'].map((name) => `/mnt/${name}/repo/a.txt`);
  assert.deepEqual(seen, { appeared: all, back: all, reverted: null, text: 'one' });
});

const HOOKS = 'for hook in post-index-change post-checkout; do cp ~/run/$name $to/$hook; done';
const FILE = "$'two\\nlines.txt'";

async function assertNothingRuns(
  page,
  { commands, never = [], commit = 'git', control, files, act }
) {
  const names = Object.keys(commands);
  await boot(page, {
    packages: { [WASM_GIT]: gitFiles },
    prepare: [
      `${IDENTITY}; mkdir -p ~/run ~/hooks ~/site; cd ~/site && git init -q; for file in ${files.join(' ')}; do echo one > "$file"; done; echo lost > lost.txt; for name in ${names.join(' ')}; do printf '#!/bin/bash\\necho "%s" >> ~/ran.txt\\nexec cat $1\\n' $name > ~/run/$name; chmod 755 ~/run/$name; done`,
      `cd ~/site; ${names.map((name) => `name=${name}; ${commands[name]}`).join('; ')}`,
      `cd ~/site; ${commit} add -A 2> /dev/null; ${commit} commit -qm init; for file in ${files.join(' ')}; do echo changed > "$file"; done; cp -R ~/site /tmp; rm -f ~/ran.txt`,
      ...control.map((command) => `cd /tmp/site; ${command} > /dev/null 2>&1`),
      'mv ~/ran.txt ~/control.txt; rm -rf /tmp/site',
    ],
  });
  const seen = await staged(
    page,
    'a repo with commands in its configuration',
    async (act) => {
      const { sh, listed, until, owner, ...actions } = globalThis.r;
      const ran = async (file) => (await sh('cone', `sort -u ~/${file} 2>/dev/null`)).split('\n');
      const out = { control: await ran('control.txt'), answers: [] };
      listed();
      await until(() => listed().length > 0, 'the changes');
      out.rows = listed();
      for (const [verb, name] of act) {
        stage(`${verb} ${name}`);
        out.answers.push(await actions[verb](`/home/cone/site/${name}`));
      }
      out.ran = await ran('ran.txt');
      await owner.release();
      return out;
    },
    act
  );
  assert.deepEqual(seen.control, names.filter((name) => !never.includes(name)).sort());
  assert.deepEqual(seen.ran, ['']);
  return seen;
}

const changed = (name, before = 'one\n', after = 'changed\n') => ({
  path: `/home/cone/site/${name}`,
  status: 'modified',
  before,
  after,
});

test("changes with kernel users: no hook, monitor, diff program, pager, alias or submodule command of a repo's configuration runs", async (t) => {
  const page = await chrome.page(t);
  const { rows, answers } = await assertNothingRuns(page, {
    commands: {
      'hook-in-config':
        'git config hook.mine.command ~/run/$name; git config --add hook.mine.event post-index-change; git config --add hook.mine.event post-checkout',
      'hook-in-hooksPath': `to=~/hooks; ${HOOKS}; git config core.hooksPath ~/hooks`,
      'hook-in-folder': `to=.git/hooks; ${HOOKS}`,
      external: 'git config diff.external ~/run/$name',
      textconv: "echo '*.txt diff=own' > .gitattributes; git config diff.own.textconv ~/run/$name",
      pager: 'git config pager.status ~/run/$name; git config core.pager ~/run/$name',
      alias:
        'for each in status show cat-file add restore; do git config alias.$each "!$HOME/run/$name"; done',
      submodule:
        'git init -q sub; echo one > sub/a.txt; git -C sub add -A; git -C sub commit -qm init; echo changed > sub/a.txt; git -C sub config core.fsmonitor ~/run/$name; git config submodule.recurse true; git config diff.ignoreSubmodules none',
      monitor: 'git config core.fsmonitor ~/run/$name',
    },
    never: ['pager', 'alias'],
    commit: 'git -c core.fsmonitor=false',
    control: [
      'git diff a.txt',
      'git diff --no-ext-diff a.txt',
      'git add a.txt',
      'git -c core.hooksPath=.git/hooks add b.txt',
      'git -C sub status',
    ],
    files: ['a.txt', 'b.txt', FILE],
    act: [
      ['accept', 'a.txt'],
      ['revert', 'b.txt'],
    ],
  });
  assert.deepEqual(
    rows,
    ['a.txt', 'b.txt', 'two\nlines.txt'].map((name) => changed(name))
  );
  assert.deepEqual(answers, [null, null]);
});

test('changes with kernel users: no filter runs, and nothing is fetched for a missing object', async (t) => {
  const page = await chrome.page(t);
  const filter = (attribute, setting) =>
    `echo "*.$name filter=${attribute}" >> .gitattributes; ${setting}`;
  const { rows, answers } = await assertNothingRuns(page, {
    commands: {
      clean: filter(
        'clean',
        'git config filter.clean.clean ~/run/$name; git config filter.clean.required true'
      ),
      smudge: filter('smudge', 'git config filter.smudge.smudge ~/run/$name'),
      process: filter('process', 'git config filter.process.process ~/run/$name'),
      included: filter(
        'a=b.C',
        'printf \'[filter "a=b.C"]\\n\\tclean = ~/run/included\\n\' > ~/more; git config include.path ~/more'
      ),
      fetch: 'git config remote.origin.uploadpack ~/run/$name',
    },
    commit: 'git -c filter.process.process=',
    control: [
      'git add f.clean f.included',
      'git restore f.smudge',
      'git restore f.process',
      'id=$(git rev-parse :lost.txt); for repo in . ~/site; do cd $repo; rm -f .git/objects/${id:0:2}/${id:2}; git config core.repositoryformatversion 1; git config extensions.partialClone origin; git config remote.origin.promisor true; git config remote.origin.url ~/run; echo changed > lost.txt; done; cd /tmp/site; git cat-file blob :lost.txt',
    ],
    files: ['f.clean', 'f.included', 'f.process', 'f.smudge'],
    act: [
      ['accept', 'f.clean'],
      ['revert', 'f.smudge'],
      ['accept', 'f.process'],
      ['revert', 'f.included'],
      ['revert', 'lost.txt'],
    ],
  });
  assert.deepEqual(
    rows.filter(({ path }) => !path.endsWith('lost.txt')),
    ['f.clean', 'f.included', 'f.process', 'f.smudge'].map((name) => changed(name, null, null))
  );
  for (const answer of answers.slice(0, 4)) assert.match(answer, /goes through the git filter/);
  assert.equal(typeof answers[4], 'string');
});

test('changes with kernel users: a file that needs a git filter is listed without its text and neither staged nor restored, while other files are', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: { [WASM_GIT]: gitFiles },
    prepare: [
      [
        IDENTITY,
        'mkdir -p ~/art && cd ~/art && git init -q',
        "git config filter.upper.clean 'tr a-z A-Z'; git config filter.upper.smudge 'tr A-Z a-z'",
        "printf '*.psd filter=upper\\n*.raw filter=unknown\\n' > .gitattributes",
        "for name in a.psd b.psd gone.psd c.raw; do printf 'one\\n' > $name; done; git add -A; git commit -qm init",
        "for name in a.psd b.psd new.psd junk.psd c.raw; do printf 'changed\\n' > $name; done; rm gone.psd",
      ].join('; '),
    ],
  });
  const seen = await staged(page, 'a repo with a filter', async () => {
    const { sh, listed, until, accept, revert, owner } = globalThis.r;
    const at = (name) => `/home/cone/art/${name}`;
    const index = (name) => sh('cone', `cd ~/art; git cat-file blob :${name}`);
    listed();
    await until(() => listed().length === 6, 'the changes');
    const out = { listed: listed() };
    out.refused = [
      await accept(at('a.psd')),
      await accept(at('new.psd')),
      await revert(at('b.psd')),
      await revert(at('gone.psd')),
    ];
    out.kept = [await index('a.psd'), await index('new.psd'), await sh('cone', 'cat ~/art/b.psd')];
    out.done = [await accept(at('gone.psd')), await revert(at('junk.psd'))];
    out.done.push(await accept(at('c.raw')), await index('c.raw'));
    await sh('cone', 'cd ~/art; rm .gitattributes');
    await until(() => listed().some(({ path }) => path.endsWith('.gitattributes')), 'the removal');
    out.staged = await revert(at('b.psd'));
    out.files = await sh('cone', 'cd ~/art; ls; cat b.psd');
    await owner.release();
    return out;
  });
  const needs = (name) =>
    `/home/cone/art/${name} goes through the git filter "upper", and Changes runs no commands from a git configuration. Stage or restore it with git in a terminal.`;
  const row = (name, status, before = null, after = null) => ({
    path: `/home/cone/art/${name}`,
    status,
    before,
    after,
  });
  assert.deepEqual(seen.listed, [
    row('a.psd', 'modified'),
    row('b.psd', 'modified'),
    row('c.raw', 'modified', 'one\n', 'changed\n'),
    row('gone.psd', 'deleted'),
    row('junk.psd', 'added'),
    row('new.psd', 'added'),
  ]);
  assert.deepEqual(seen.refused, [
    `Couldn't accept changes: ${needs('a.psd')}`,
    `Couldn't accept changes: ${needs('new.psd')}`,
    needs('b.psd'),
    needs('gone.psd'),
  ]);
  assert.equal(seen.kept[0], 'ONE');
  assert.match(seen.kept[1], /new\.psd/);
  assert.equal(seen.kept[2], 'changed');
  assert.deepEqual(seen.done, [null, null, null, 'changed']);
  assert.equal(seen.staged, needs('b.psd'));
  assert.equal(seen.files, 'a.psd\nb.psd\nc.raw\nnew.psd\nchanged');
});

test('changes with kernel users: accept and revert say that a file has a merge conflict and leave it, while other files work, and so does the file once it is resolved', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: { [WASM_GIT]: gitFiles },
    prepare: [
      [
        IDENTITY,
        'mkdir -p ~/site && cd ~/site && git init -q -b main',
        "for name in both.txt gone.txt moved.txt; do printf '%s\\n' $name one > $name; done; git add -A; git commit -qm init",
        "git checkout -q -b other; printf 'theirs\\n' > both.txt; git rm -q gone.txt; git mv moved.txt theirs.txt; git commit -qam other",
        "git checkout -q main; printf 'ours\\n' > both.txt; printf 'ours\\n' > gone.txt; git mv moved.txt ours.txt; git commit -qam main",
        "git merge other > /dev/null 2>&1; printf 'hi\\n' > new.txt",
      ].join('; '),
    ],
  });
  const seen = await staged(page, 'a merge with conflicts', async () => {
    const { sh, listed, until, accept, revert, owner } = globalThis.r;
    const at = (name) => `/home/cone/site/${name}`;
    const state = () => sh('cone', 'cd ~/site; git status --short; cat both.txt');
    const has = (name) => listed().some(({ path }) => path === at(name));
    listed();
    await until(() => has('both.txt') && has('new.txt'), 'the changes');
    const out = { before: await state(), rows: listed().map(({ path }) => path.slice(16)) };
    out.said = [];
    for (const name of ['both.txt', 'gone.txt', 'moved.txt'])
      out.said.push([await accept(at(name)), await revert(at(name))]);
    out.after = await state();
    out.other = await accept(at('new.txt'));
    await sh(
      'cone',
      "cd ~/site; printf 'both\\n' > both.txt; git add both.txt; echo more >> both.txt"
    );
    await until(() => listed().some(({ after }) => after === 'both\nmore\n'), 'the resolved file');
    out.resolved = await revert(at('both.txt'));
    out.text = await sh('cone', 'cat ~/site/both.txt');
    await owner.release();
    return out;
  });
  assert.match(seen.before, /^UU both\.txt\nUD gone\.txt\nDD moved\.txt\n/);
  for (const name of ['both.txt', 'gone.txt', 'moved.txt']) assert.ok(seen.rows.includes(name));
  assert.deepEqual(
    seen.said,
    ['both.txt', 'gone.txt', 'moved.txt'].map((name) => {
      const told = `/home/cone/site/${name} has a merge conflict; resolve it with git first.`;
      return [`Couldn't accept changes: ${told}`, told];
    })
  );
  assert.equal(seen.after, seen.before);
  assert.deepEqual([seen.other, seen.resolved, seen.text], [null, null, 'both']);
});

test('changes with kernel users: git that only a cone has installed is found', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { packages: {} });
  const seen = await staged(
    page,
    "the cone's git",
    async (git) => {
      const { kernel, model, sh, listed, until, owner } = globalThis.r;
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const { fs } = await attachKernel(await kernel.connect());
      listed();
      await until(() => model.changes.unavailable() !== null, 'the empty state');
      const empty = model.changes.unavailable();
      await fs.writeFile('/tmp/git', git);
      await sh('root', 'chmod 644 /tmp/git');
      await sh(
        'cone',
        "mkdir -p ~/.local/share/pnpm/bin; cat /tmp/git > ~/.local/share/pnpm/bin/git; chmod 755 ~/.local/share/pnpm/bin/git; mkdir -p ~/site/.git/index-files; echo one > ~/site/.git/index-files/a.txt; echo two > ~/site/a.txt; echo ' M a.txt' > ~/site/.git/status"
      );
      await until(() => listed().length === 1, 'the change');
      const out = {
        empty,
        listed: listed(),
        log: await sh('root', 'stat -c %U /tmp/fake-git.log'),
      };
      await owner.release();
      return out;
    },
    fakeGit
  );
  assert.match(seen.empty, /^Changes needs git, and git isn't installed\./);
  assert.deepEqual(seen.listed, [
    { path: '/home/cone/site/a.txt', status: 'modified', before: 'one\n', after: 'two\n' },
  ]);
  assert.equal(seen.log, 'cone');
});
