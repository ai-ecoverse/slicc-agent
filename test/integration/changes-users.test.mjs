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
      const kernel = await bootKernel(packages, {
        users: 'enforce',
        hostfs: memoryFolder(),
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
      globalThis.r = { kernel, owner, local, model, sh, listed, until, accept, revert, mount };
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

test("changes with kernel users: a cone's repo is listed, and accept and revert work as its owner, with SLICC's own git", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: { [WASM_GIT]: gitFiles },
    prepare: [
      "mkdir -p ~/.local/share/pnpm/bin && printf '#!/bin/bash\\ntouch ~/other-git\\n' > ~/.local/share/pnpm/bin/git && chmod 755 ~/.local/share/pnpm/bin/git",
    ],
  });
  const places = [['cone', '/home/cone/repo']];
  assertActed(await actOn(page, places), places);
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

const HOOKS = 'for hook in post-index-change post-checkout; do cp ~/run/$name $to/$hook; done';
const filter = (name, setting, attribute = name) =>
  `echo '*.${name} filter=${attribute}' >> .gitattributes; echo one > f.${name}; ${setting}`;
const COMMANDS = {
  'core.fsmonitor': 'git config core.fsmonitor ~/run/$name',
  'hook-in-config':
    'git config hook.mine.command ~/run/$name; git config --add hook.mine.event post-index-change; git config --add hook.mine.event post-checkout',
  'diff.external': 'git config diff.external ~/run/$name',
  textconv: "echo '*.txt diff=own' >> .gitattributes; git config diff.own.textconv ~/run/$name",
  clean: filter(
    'clean',
    'git config filter.clean.clean ~/run/$name; git config filter.clean.required true'
  ),
  smudge: filter('smudge', 'git config filter.smudge.smudge ~/run/$name'),
  process: filter('process', 'git config filter.process.process ~/run/$name'),
  included: filter(
    'included',
    'printf \'[filter "a=b.C"]\\n\\tclean = ~/run/included\\n\' > ~/more; git config include.path ~/more',
    'a=b.C'
  ),
  pager:
    'for each in status show cat-file add restore; do git config pager.$each ~/run/$name; done; git config core.pager ~/run/$name',
  alias:
    'for each in status show cat-file add restore config check-attr rev-parse; do git config alias.$each "!$HOME/run/$name"; done',
  submodule: `mv ~/inner sub; git -C sub config core.fsmonitor ~/run/$name; to=sub/.git/hooks; ${HOOKS}; git config submodule.recurse true; git config diff.ignoreSubmodules none; git config submodule.sub.ignore none`,
  'missing-object': 'git config remote.origin.uploadpack ~/run/$name',
};
const LOST =
  'id=$(git rev-parse :lost.txt); rm -f .git/objects/${id:0:2}/${id:2}; git config core.repositoryformatversion 1; git config extensions.partialClone origin; git config remote.origin.promisor true; git config remote.origin.url ~/one/sub';
const CONTROL = [
  'status',
  'diff',
  'show :a.txt',
  'diff a.txt',
  'diff --no-ext-diff a.txt',
  'add a.txt f.clean f.included',
  'restore b.txt',
  'restore f.smudge',
  'restore f.process',
  '-C sub status',
  '-C ../two add a.txt',
];
const FILTERED = ['clean', 'smudge', 'process', 'included'];
const LINES = "$'two\\nlines.txt'";

test("changes with kernel users: nothing a repository's configuration names is run when its changes are listed, accepted and reverted", async (t) => {
  const page = await chrome.page(t);
  const names = [...Object.keys(COMMANDS), 'hook-in-folder', 'hook-in-hooksPath'];
  await boot(page, {
    packages: { [WASM_GIT]: gitFiles },
    prepare: [
      `${IDENTITY}; mkdir -p ~/run ~/hooks ~/inner ~/one && cd ~/inner && git init -q && echo one > a.txt && git add -A && git commit -qm init && echo changed > a.txt`,
      `for name in ${names.join(' ')}; do printf '#!/bin/bash\\necho "%s" >> ~/ran.txt\\nexec cat $1\\n' $name > ~/run/$name; chmod 755 ~/run/$name; done`,
      `cd ~/one && git init -q && for file in a.txt b.txt ${LINES}; do echo one > "$file"; done; echo lost > lost.txt`,
      ...Object.entries(COMMANDS).map(([name, set]) => `cd ~/one; name='${name}'; ${set}`),
      'cd ~/one; git -c core.fsmonitor=false -c filter.process.process= add -A 2> /dev/null; git -c core.fsmonitor=false commit -qm init',
      `cd ~/one; ${LOST}; for file in a.txt b.txt lost.txt ${LINES} ${FILTERED.map((name) => `f.${name}`).join(' ')}; do echo changed > "$file"; done`,
      `cd ~/one; name=hook-in-folder; to=.git/hooks; ${HOOKS}; mkdir ~/two && cd ~/two && git init -q && echo one > a.txt && git add -A && git commit -qm init; echo changed > a.txt; name=hook-in-hooksPath; to=~/hooks; ${HOOKS}; git config core.hooksPath ~/hooks`,
      'cp -R ~/one ~/two /tmp; rm -f ~/ran.txt',
      ...CONTROL.map((command) => `cd /tmp/one; git ${command} > /dev/null 2>&1`),
      'mv ~/ran.txt ~/control.txt; rm -rf /tmp/one /tmp/two',
    ],
  });
  const seen = await staged(
    page,
    'repos with commands in their configuration',
    async (filtered) => {
      const { sh, listed, until, accept, revert, owner } = globalThis.r;
      const ran = async (file) => (await sh('cone', `sort -u ~/${file} 2>/dev/null`)).split('\n');
      const out = { control: await ran('control.txt') };
      listed();
      const at = (name) => `/home/cone/${name}`;
      await until(
        () =>
          ['one/b.txt', 'two/a.txt'].every((name) => listed().some((row) => row.path === at(name))),
        'the changes of both repos'
      );
      out.rows = listed();
      out.listed = await ran('ran.txt');
      stage('accept and revert');
      out.done = [
        await accept(at('one/a.txt')),
        await revert(at('one/b.txt')),
        await accept(at('two/a.txt')),
      ];
      out.refused = [];
      for (const [name, act] of filtered.flatMap((name) => [
        [name, accept],
        [name, revert],
      ])) {
        stage(`${name} is refused`);
        out.refused.push(await act(at(`one/f.${name}`)));
      }
      out.lost = await revert(at('one/lost.txt'));
      out.acted = await ran('ran.txt');
      await owner.release();
      return out;
    },
    FILTERED
  );
  assert.deepEqual(seen.control, names.filter((name) => !['alias', 'pager'].includes(name)).sort());
  const row = (name, before, after) => ({
    path: `/home/cone/${name}`,
    status: 'modified',
    before,
    after,
  });
  assert.deepEqual(
    seen.rows.filter(({ path }) => !path.endsWith('/lost.txt')),
    byPath([
      ...['one/a.txt', 'one/b.txt', 'one/two\nlines.txt', 'two/a.txt'].map((name) =>
        row(name, 'one\n', 'changed\n')
      ),
      ...FILTERED.map((name) => row(`one/f.${name}`, null, null)),
    ])
  );
  assert.deepEqual(seen.listed, ['']);
  assert.deepEqual(new Set(seen.done), new Set([null]));
  for (const refused of seen.refused) assert.match(refused, /goes through the git filter/);
  assert.equal(typeof seen.lost, 'string');
  assert.deepEqual(seen.acted, ['']);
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
