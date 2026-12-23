import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const WASM_GIT = 'node_modules/@ai-ecoverse/wasm-git/';
const templates = await readdir(`${WASM_GIT}share/git-core/templates`, {
  recursive: true,
  withFileTypes: true,
});
const GIT = {
  [WASM_GIT]: [
    'package.json',
    'bin/git',
    'bin/git.wasm',
    ...templates
      .filter((entry) => entry.isFile())
      .map((entry) => `${entry.parentPath.slice(WASM_GIT.length)}/${entry.name}`),
  ],
};
const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const VALUE = 'a value only the vault knows';
const VAULT = [{ name: 'KEY', value: VALUE, placeholder: 'fnox_proxy_0123456789abcdef01234567' }];
const COMMIT =
  'git init -q . && git add -A && git -c user.name=o -c user.email=o@example.com commit -qm start';

async function boot(page, { owner, packages = {}, vault = [], names = 'exact' }) {
  await page.goto('/');
  await staged(
    page,
    'an owner with a folder',
    async ({ owner, packages, vault, names }) => {
      const { agentSource, bootKernel } = await import('/kernel.js');
      const { memoryFolder } = await import('/hostfs-memory.js');
      await import('/dist-test/page.js');
      const { fakeVault } = await import('/dist-test/scrub-receipts.js');
      const kernel = await bootKernel(packages, {
        users: 'enforce',
        hostfs: memoryFolder({ names }),
      });
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      const r = { kernel };
      r.as = async (user, command) => {
        const options = user === 'root' ? {} : { user, tag: person };
        const ran = await kernel.run(['bash', '-c', command], options);
        return (ran.stdout + ran.stderr).trimEnd();
      };
      await kernel.users.add({ name: 'cone', groups: ['sudo'], homeMode: 0o710, umask: 0o077 });
      await r.as('root', 'mkdir -p /mnt/linked; chown root:cone /mnt; chmod 750 /mnt');
      const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
      await kernel.mount({
        type: 'hostfs',
        source: 'device/linked',
        target: '/mnt/linked',
        options: { uid: String(uid), gid: String(gid) },
      });
      r.prepared = await r.as('cone', `set -e; ${owner}`);
      r.start = async () => {
        const query = new URLSearchParams([
          ['persist', '/session'],
          ['novault', ''],
        ]);
        r.owner = await startTracked({
          worker: () => {
            const worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
            r.vault = fakeVault(vault);
            worker.postMessage({ vault: r.vault.port, scrub: r.vault.pair }, [r.vault.port]);
            r.vault.welcome({ scrub: r.vault.pair, locked: false });
            return worker;
          },
          kernel: agentSource(kernel),
        });
        r.local = await r.owner.connect();
        r.model = createAgentModel(r.local);
        r.port = r.model.guestFolders;
        await r.model.agent.ready();
      };
      r.stop = async () => {
        await r.local.close();
        await r.owner.release();
      };
      r.until = (check, what) => when([changed, every(100)], check, what);
      r.lock = async (locked) => {
        r.vault.welcome({ scrub: r.vault.pair, locked });
        await r.until(
          () => (r.local.vault.value.locked === 'passkey') === locked,
          locked ? 'the locked vault' : 'the open vault'
        );
      };
      await r.start();
      globalThis.r = r;
    },
    { owner, packages, vault, names }
  );
}

const leftOf = ({ left }) =>
  left.map(({ path, why, found, handle }) => [path, why, found ?? null, Boolean(handle)]);

test("before a folder is copied for a guest, the owner sees how much it is and each file that stays out with the reason; only a file that looks like a secret can be chosen, and nothing the repository's configuration names is started", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: GIT,
    vault: VAULT,
    owner: [
      'mkdir -p ~/site/docs ~/site/node_modules/x ~/site/.ssh ~/site/inner ~/away ~/private/deep ~/gcloud; cd ~/site',
      'mkdir -p old/deep lost .aws; echo x > lost/a.md; echo x > old/readme.md; echo x > old/deep/b.md; echo "[default]" > .aws/credentials; echo PRIVATE > ~/private/readme.md; echo PRIVATE > ~/private/deep/b.md',
      'printf "node_modules\\n.env\\n*.log\\n.aws/credentials\\n" > .gitignore; echo KEY=1 > .env; echo x > .env.example; echo x > a.log',
      `echo x > node_modules/x/i.js; echo x > .ssh/config; echo "key ${KEY}" > docs/notes.txt; echo "it is ${VALUE}" > docs/plan.txt`,
      'echo one > docs/a.md; echo two > "docs/b c.md"; ln -s docs/a.md link.md; ln -s ~/away out; head -c 11000000 /dev/zero > film.bin; echo x > gone.txt',
      COMMIT,
      'rm -r gone.txt old lost; ln -s ~/private old; echo new > new.txt; (cd inner; git init -q; echo x > x)',
      'printf "#!/bin/bash\\ntouch ~/started-by-git\\n" > ~/monitor; chmod +x ~/monitor; git config core.fsmonitor ~/monitor',
    ].join('; '),
  });
  const seen = await staged(page, 'the preview', async () => {
    const { port, as } = r;
    const out = { prepared: r.prepared, offered: await port.offered('cone') };
    out.preview = await port.preview('cone', '~/site');
    await as('cone', 'cd ~/site; echo old >> .git/info/exclude');
    out.quiet = await port.preview('cone', '~/site');
    out.credentials = await port.preview('cone', '~/gcloud');
    out.started = await as('cone', 'ls ~/started-by-git');
    out.guests = await as('root', 'ls /home; ls -A /home/cone/site');
    await as('cone', 'cd ~/site; git ls-files > /dev/null');
    out.control = await as('cone', 'ls ~/started-by-git');
    await r.stop();
    return out;
  });
  assert.equal(seen.prepared, '');
  assert.deepEqual(seen.offered, [
    '/home/cone/away',
    '/home/cone/private',
    '/home/cone/site',
    '/mnt/linked',
  ]);
  assert.deepEqual(leftOf(seen.preview), [
    ['.env', 'secret', 'name', true],
    ['docs/notes.txt', 'secret', 'key', true],
    ['docs/plan.txt', 'secret', 'vault', true],
    ['.aws', 'secret', null, false],
    ['.ssh', 'secret', null, false],
    ['film.bin', 'large', null, false],
    ['inner', 'repository', null, false],
    ['old', 'link', null, false],
    ['out', 'link', null, false],
  ]);
  assert.deepEqual(leftOf(seen.quiet), leftOf(seen.preview));
  assert.match(seen.credentials.refused, /holds credentials/);
  const { path, files, bytes, ignored, handle } = seen.preview;
  assert.deepEqual([path, files, bytes, ignored], ['/home/cone/site', 6, 55, 2]);
  assert.equal(typeof handle, 'string');
  assert.match(seen.started, /No such file/);
  assert.equal(seen.control, '/home/cone/started-by-git');
  assert.ok(!seen.guests.includes('guest-'), seen.guests);
});

test('a folder that is no repository leaves out hidden files, installed packages and the repositories in it; one whose repository git cannot list, one that is not there and a whole home folder are refused', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner: [
      'mkdir -p ~/notes/.cache ~/notes/venv/lib ~/notes/web/node_modules/x ~/notes/project/.git ~/notes/web/.Aws ~/broken/.git ~/broken/src',
      'cd ~/notes; echo x > .cache/a; echo x > .hidden; echo x > .netrc; echo x > venv/pyvenv.cfg; echo x > venv/lib/a.py; echo x > web/node_modules/x/i.js; echo x > project/a; echo x > web/.Aws/config; echo x > web/index.html; echo x > ~/broken/src/ignored.txt',
      'cp -r web /mnt/linked/web; echo x > /mnt/linked/Id_RSA',
    ].join('; '),
  });
  const seen = await staged(page, 'other folders', async () => {
    const out = {};
    for (const path of ['~/notes', '/mnt/linked', '~/broken', '~/broken/src', '~/none', '~'])
      out[path] = await r.port.preview('cone', path);
    await r.stop();
    return out;
  });
  assert.deepEqual(leftOf(seen['~/notes']), [
    ['.netrc', 'secret', 'name', true],
    ['web/.Aws', 'secret', null, false],
    ['.cache', 'hidden', null, false],
    ['.hidden', 'hidden', null, false],
    ['project', 'repository', null, false],
  ]);
  assert.deepEqual([seen['~/notes'].files, seen['~/notes'].ignored], [1, 2]);
  assert.deepEqual(leftOf(seen['/mnt/linked']), [
    ['Id_RSA', 'secret', 'name', true],
    ['web/.Aws', 'secret', null, false],
  ]);
  assert.equal(seen['/mnt/linked'].files, 1);
  const refusals = {
    '~/broken': /Git couldn't list the files/,
    '~/broken/src': /Git couldn't list the files/,
    '~/none': /no such folder/,
    '~': /whole home folder/,
  };
  for (const [path, why] of Object.entries(refusals)) {
    assert.match(seen[path].refused, why, path);
    assert.deepEqual([seen[path].left, seen[path].handle], [[], undefined], path);
  }
});

test('while the vault is locked no folder is previewed, and unlocking it is enough to go on', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { owner: 'mkdir ~/site; echo x > ~/site/a.txt', vault: VAULT });
  const seen = await staged(page, 'the locked vault', async () => {
    const { port, lock } = r;
    await lock(true);
    const out = { locked: await port.preview('cone', '~/site') };
    await lock(false);
    out.open = await port.preview('cone', '~/site');
    await r.stop();
    return out;
  });
  const { refused, ...locked } = seen.locked;
  assert.match(refused, /Unlock the vault/);
  assert.deepEqual(locked, {
    path: '~/site',
    files: 0,
    bytes: 0,
    ignored: 0,
    left: [],
    locked: true,
  });
  assert.deepEqual([seen.open.files, seen.open.refused], [1, undefined]);
});
