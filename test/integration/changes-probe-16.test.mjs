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
        worker: () => {
          globalThis.logging = new Worker('/dist-test/main-worker.js', { type: 'module' });
          return globalThis.logging;
        },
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

for (const run of [1, 2, 3])
  test(`shared folders, run ${run}`, async (t) => {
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
    const seen = await actOn(page, places);
    const log = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          globalThis.logging.postMessage({ logged: port2 }, [port2]);
        })
    );
    console.log('DBG answers', JSON.stringify(seen.answers));
    const failed = seen.answers.some(Boolean);
    for (const line of log.filter((text) => text.startsWith('DBGX')))
      if (failed || !/^DBGX (scan|click)/.test(line)) console.log('DBG', line.slice(0, 1800));
    assertActed(seen, places);
    await page.evaluate(() => globalThis.r.owner.release());
  });
