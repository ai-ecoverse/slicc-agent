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

async function boot(
  page,
  {
    owner,
    packages = {},
    vault = [],
    names = 'exact',
    steps = [],
    guests = [],
    now = 0,
    source = 'device/linked',
    from,
  }
) {
  await page.goto('/');
  await staged(
    page,
    'an owner with a folder',
    async ({ owner, packages, vault, names, steps, guests, now, source, from }) => {
      const { agentSource, bootKernel } = await import('/kernel.js');
      const { memoryFolder } = await import('/hostfs-memory.js');
      await import('/dist-test/page.js');
      const { fakeVault } = await import('/dist-test/scrub-receipts.js');
      const linked = memoryFolder({ names, from });
      let others = 1000;
      const kernel = await bootKernel(packages, {
        users: 'enforce',
        hostfs: (...asked) => r.folder(...asked),
      });
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      const r = { kernel, linked, now, folder: linked };
      r.as = async (user, command) => {
        const options = user === 'root' ? {} : { user, tag: person };
        const ran = await kernel.run(['bash', '-c', command], options);
        return (ran.stdout + ran.stderr).trimEnd();
      };
      await kernel.users.add({ name: 'cone', groups: ['sudo'], homeMode: 0o710, umask: 0o077 });
      await r.as(
        'root',
        'mkdir -p /mnt/device/linked; chown root:cone /mnt; chown cone /mnt/device/linked; chmod 750 /mnt'
      );
      const { uid, gid } = (await kernel.users.list()).find(({ name }) => name === 'cone');
      r.link = async (more = {}) => {
        r.folder = more.folder ?? linked;
        await kernel.mount({
          type: 'hostfs',
          source: more.source ?? source,
          target: more.target ?? '/mnt/device/linked',
          options: { uid: String(uid), gid: String(gid) },
        });
      };
      r.eject = () => kernel.umount('/mnt/device/linked');
      r.another = (first) => {
        others += 5000;
        return memoryFolder({ names, from: first ?? others });
      };
      await r.link();
      r.prepared = await r.as('cone', `set -e; ${owner}`);
      const transfersIn = ({ port }) => (port instanceof MessagePort ? [port] : []);
      const placed = (users) => ({
        mode: users.mode,
        list: () => users.list(),
        remove: (...asked) => users.remove(...asked),
        quota: (name) => users.quota(name),
        add: async ({ name, ...spec }) => {
          if (!r.homes || !name.startsWith('guest-')) return users.add({ name, ...spec });
          const home = `${r.homes}/${name}`;
          const added = await users.add({ name, ...spec, home });
          await kernel.groups.addMember('slicc-guests', name);
          await r.as('root', `mkdir -p ${home}; chown ${name}:${name} ${home}; chmod 700 ${home}`);
          return added;
        },
      });
      const limited = (source) => ({
        ...source,
        users: placed(source.users),
        supports: (name) =>
          r.supports?.[name] ?? (name === 'guests-closed' || source.supports(name)),
        guests: { closed: async (name) => r.shut?.(name) ?? { closed: true } },
        connect: async (options) => {
          if (r.limit && options?.user?.startsWith('guest-'))
            await kernel.users.setQuota(options.user, r.limit);
          if (r.closed && options?.user?.startsWith('guest-'))
            await kernel.groups.addMember('slicc-guests', options.user);
          if (r.refuse && options?.user?.startsWith('guest-'))
            throw Object.assign(new Error(r.refuse), { code: 'ENOTSUP' });
          const port = await source.connect(options);
          const { port1: near, port2: far } = new MessageChannel();
          near.addEventListener('message', async ({ data }) => {
            const { id, op, method, args } = data;
            const guests = options?.user?.startsWith('guest-') === true;
            const full = guests && method === 'writeFile' && r.full?.(...args);
            const wrong = op === 'fs' && r.broken?.(method, args[0]);
            const code = full ? 'EDQUOT' : wrong && (await wrong);
            if (op === 'spawn') r.spawning?.(data);
            if (op === 'kill') await r.kill?.(data.pid);
            if (op === 'ps') listings.add(id);
            if (code) near.postMessage({ id, error: code, code });
            else if (op === 'kill' && r.more?.delete(data.pid)) near.postMessage({ id });
            else port.postMessage(data, transfersIn(data));
          });
          const listings = new Set();
          port.addEventListener('message', ({ data }) => {
            if (listings.delete(data.id) && data.result && r.more)
              data.result.push(...[...r.more].map(([pid, uid]) => ({ pid, uid, state: 'S' })));
            near.postMessage(data, transfersIn(data));
          });
          near.addEventListener('close', () => port.close());
          port.addEventListener('close', () => near.close());
          near.start();
          port.start();
          return far;
        },
      });
      r.start = async () => {
        const query = () =>
          new URLSearchParams([
            ['persist', '/session'],
            ['novault', ''],
            ...(r.now ? [['now', String(r.now)]] : []),
            ...(r.extra ?? []),
            ...(r.steps ?? steps).map((step) => ['step', JSON.stringify(step)]),
          ]);
        r.owner = await startTracked({
          worker: () => {
            const name = r.now ? 'clock-main-worker' : 'main-worker';
            const worker = new Worker(`/dist-test/${name}.js?${query()}`, { type: 'module' });
            r.worker = worker;
            r.vault = fakeVault(vault);
            worker.postMessage({ vault: r.vault.port, scrub: r.vault.pair }, [r.vault.port]);
            r.vault.welcome({ scrub: r.vault.pair, locked: r.locked === true });
            return worker;
          },
          kernel: limited(agentSource(kernel)),
        });
        r.local = await r.owner.connect();
        r.model = createAgentModel(r.local);
        r.port = r.model.guestFolders;
        await r.model.agent.ready();
        r.port.list();
      };
      r.stop = async () => {
        await r.local.close();
        await r.owner.release();
      };
      r.unhandled = () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) =>
            resolve(data.filter((line) => line.startsWith('unhandled:')));
          r.worker.postMessage({ logged: port2 }, [port2]);
        });
      r.multiply = async (label) => {
        const name = await r.userOf(label);
        const { uid } = (await kernel.users.list()).find((one) => one.name === name);
        const first = 900_000;
        r.more = new Map([[first, uid]]);
        const growing = setInterval(() => {
          if (!r.more.has(first)) return clearInterval(growing);
          for (let i = 0; i < 5; i++) r.more.set(first + r.more.size, uid);
        }, 50);
      };
      r.until = (check, what) => when([changed, every(100)], check, what);
      r.lock = async (locked) => {
        r.vault.welcome({ scrub: r.vault.pair, locked });
        await r.until(
          () => (r.local.vault.value.locked === 'passkey') === locked,
          locked ? 'the locked vault' : 'the open vault'
        );
      };
      r.close = async () => {
        await r.as(
          'root',
          'echo "slicc-guests:x:899:" >> /etc/group; chgrp slicc-guests /dev/shm; chmod 1707 /dev/shm'
        );
        Object.assign(r, {
          closed: true,
          limit: 2 ** 30,
          supports: { 'connect-network-false': true },
        });
      };
      r.asked = () => r.local.approvals.value.filter(({ state }) => state === 'pending');
      r.guest = async (label) => {
        const guest = { id: `seat-${label}`, label };
        const { control } = track(await connectGuest(await r.owner.port({ guest })));
        return (text) =>
          control.send({ text, whenBusy: 'followUp', requestId: null }, BACKGROUND_CONTEXT);
      };
      r.work = (label) => r.local.guests.value.find((one) => one.label === label)?.work;
      r.calls = () =>
        r.model.agent
          .messages('cone')
          .flatMap(({ parts = [] }) => parts)
          .flatMap(({ tool }) => (tool ? [tool] : []));
      r.seat = async (label, more = {}) => {
        const id = `seat-${label}`;
        const { error } = await r.local.control.guestOpen(
          {
            id,
            label,
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools: 'user' },
            ...more,
          },
          BACKGROUND_CONTEXT
        );
        if (error) throw new Error(error);
        return id;
      };
      r.userOf = async (label) => {
        const id = new TextEncoder().encode(`seat-${label}`);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', id));
        const hex = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
        return `guest-${hex.slice(0, 10)}`;
      };
      r.copy = (label, path) =>
        r.port.list().find((one) => one.seat.id === `seat-${label}` && one.path === path);
      r.ready = (label, path) =>
        r.until(() => {
          const copy = r.copy(label, path);
          return copy?.state === 'ready' && copy;
        }, `the copy of ${path} for ${label}`);
      r.give = async (label, path, choose = () => false) => {
        const seen = await r.port.preview('cone', path);
        if (seen.refused) throw new Error(seen.refused);
        const secrets = seen.left.filter(choose).map(({ handle }) => handle);
        await r.port.add(`seat-${label}`, { preview: seen.handle, secrets });
        return seen;
      };
      r.shown = ({ changes }) =>
        changes.map(({ path, status, blocked, handle }) => [
          path,
          status,
          blocked ?? null,
          Boolean(handle),
        ]);
      await r.start(steps);
      for (const label of guests) await r.seat(label);
      globalThis.r = r;
    },
    { owner, packages, vault, names, steps, guests, now, source, from }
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
    await as('cone', 'mkdir -p ~/broken/.git');
    out.broken = await port.preview('cone', '~/broken');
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
    '/mnt/device/linked',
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
  assert.match(seen.broken.refused, /Git couldn't list the files .* Try `git status`/);
  const { path, files, bytes, ignored, handle } = seen.preview;
  assert.deepEqual([path, files, bytes, ignored], ['/home/cone/site', 6, 55, 2]);
  assert.equal(typeof handle, 'string');
  assert.match(seen.started, /No such file/);
  assert.equal(seen.control, '/home/cone/started-by-git');
  assert.ok(!seen.guests.includes('guest-'), seen.guests);
});

test('a folder that is no repository leaves out hidden files, installed packages and the repositories in it; one in a repository without git, one that is not there and a whole home folder are refused', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner: [
      'mkdir -p ~/notes/.cache ~/notes/venv/lib ~/notes/web/node_modules/x ~/notes/project/.git ~/notes/web/.Aws ~/broken/.git ~/broken/src',
      'cd ~/notes; echo x > .cache/a; echo x > .hidden; echo x > .netrc; echo x > venv/pyvenv.cfg; echo x > venv/lib/a.py; echo x > web/node_modules/x/i.js; echo x > project/a; echo x > web/.Aws/config; echo x > web/index.html; echo x > ~/broken/src/ignored.txt',
      'cp -r web /mnt/device/linked/web; echo x > /mnt/device/linked/Id_RSA',
    ].join('; '),
  });
  const seen = await staged(page, 'other folders', async () => {
    const out = {};
    for (const path of ['~/notes', '/mnt/device/linked', '~/broken', '~/broken/src', '~/none', '~'])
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
  assert.deepEqual(leftOf(seen['/mnt/device/linked']), [
    ['Id_RSA', 'secret', 'name', true],
    ['web/.Aws', 'secret', null, false],
  ]);
  assert.equal(seen['/mnt/device/linked'].files, 1);
  const refusals = {
    '~/broken': /needs git to know .* git isn't installed\. Install it with `.*wasm-git`, then try/,
    '~/broken/src': /needs git to know .* git isn't installed/,
    '~/none': /no such folder/,
    '~': /whole home folder/,
  };
  for (const [path, why] of Object.entries(refusals)) {
    assert.match(seen[path].refused, why, path);
    assert.deepEqual([seen[path].left, seen[path].handle], [[], undefined], path);
  }
});

test('ignored files count neither towards the size a copy may have nor as files to copy; they are read to look for keys only up to 100 MB together, and one with the name of a secret is always offered', async (t) => {
  const page = await chrome.page(t);
  const repository = (path, count) =>
    [
      `mkdir -p ${path}; cd ${path}; git init -q; echo one > a.txt`,
      'printf "*.log\\n.env\\nlocal.txt\\n" > .gitignore; echo KEY=1 > .env',
      `echo "key ${KEY}" > local.txt; for i in {1..${count}}; do : > $i.log; done; truncate -s 1048576 *.log`,
    ].join('; ');
  await boot(page, {
    packages: GIT,
    owner: [repository('~/large', 505), repository('~/small', 3)].join('; '),
  });
  const seen = await staged(page, 'ignored files', async () => {
    const out = { prepared: r.prepared };
    for (const name of ['large', 'small']) out[name] = await r.port.preview('cone', `~/${name}`);
    await r.stop();
    return out;
  });
  assert.equal(seen.prepared, '');
  const { large, small } = seen;
  assert.deepEqual(
    [large.refused, large.files, large.bytes, large.ignored],
    [undefined, 2, 25, 506]
  );
  assert.deepEqual(leftOf(large), [['.env', 'secret', 'name', true]]);
  assert.deepEqual([small.files, small.bytes, small.ignored], [2, 25, 3]);
  assert.deepEqual(leftOf(small), [
    ['.env', 'secret', 'name', true],
    ['local.txt', 'secret', 'key', true],
  ]);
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

test("a guest works on a copy of a folder with exactly the files the owner saw and chose: it is the guest's, programs stay executable, the owner's folder stays as it is, and the model is told", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: GIT,
    vault: VAULT,
    guests: ['Anna'],
    steps: [{ answer: 'Seen.' }],
    owner: [
      'mkdir -p ~/site/docs ~/site/bin ~/site/way; cd ~/site; echo same > way/a.md; echo ".env*" > .gitignore; echo KEY=1 > .env; echo KEY=2 > .env.local',
      `echo "key ${KEY}" > docs/notes.txt; echo "it is ${VALUE}" > docs/plan.txt; echo one > docs/a.md; echo late > docs/late.md; echo secret > docs/turned.key`,
      'printf "#!/bin/bash\\necho it runs\\n" > bin/go; chmod 755 bin/go; ln -s docs/a.md link.md',
      COMMIT,
    ].join('; '),
  });
  const seen = await staged(page, 'the copy', async () => {
    const { port, as, give, ready, userOf, copy } = r;
    const mine = 'cd ~/site; find . -path ./.git -prune -o -type f -exec sha256sum {} + | sort';
    const list = 'cd ~/site; for f in $(git ls-files -co | sort); do stat -c "%n %a %Y" $f; done';
    const out = {};
    const user = await userOf('Anna');
    const seen = await port.preview('cone', '~/site');
    const handles = Object.fromEntries(seen.left.map(({ path, handle }) => [path, handle]));
    await as(
      'cone',
      'cd ~/site; echo later > docs/late.md; echo changed > docs/turned.key; mv way ~/away; ln -s ~/away way'
    );
    const before = await as('cone', `${list}`);
    await port.add('seat-Anna', {
      preview: seen.handle,
      secrets: [handles['.env'], handles['docs/turned.key']],
    });
    out.copy = await ready('Anna', '/home/cone/site');
    out.same = (await as('cone', `${list}`)) === before;
    out.files = await as(
      user,
      'cd ~/site; shopt -s globstar dotglob; for f in **; do stat -c "%n %U %a" "$f"; done; cat .env docs/a.md; readlink link.md; ./bin/go; ls ~; ls -d ~/.slicc*'
    );
    out.cone = await as('cone', `ls /home/${user}`);
    out.again = await give('Anna', '~/site/docs').then(
      () => 'added',
      (error) => error.message
    );
    out.old = await port.add('seat-Anna', { preview: 'made-up' }).catch((error) => error.message);
    await as('cone', 'mkdir ~/keys; echo 1 > ~/keys/a.key');
    out.nothing = await give('Anna', '~/keys').then(
      () => 'added',
      (error) => error.message
    );
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Look at it.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    out.told = await r.until(() => {
      const { entries } = r.local.views.value.cone;
      const asked = entries.find(({ kind }) => kind === 'slicc.guest-input');
      const text = JSON.stringify(asked?.model ?? '');
      return text.includes('Look at it.') && text;
    }, 'what the model is told');
    out.user = user;
    out.shown = copy('Anna', '/home/cone/site').changes;
    await r.stop();
    return out;
  });
  const { copy, user } = seen;
  assert.deepEqual(
    [copy.path, copy.into, copy.changes],
    ['/home/cone/site', '/home/cone/site', []]
  );
  assert.equal(
    copy.note,
    'Not copied, because they changed after the preview: docs/late.md, docs/turned.key, way/a.md.'
  );
  assert.ok(seen.same);
  assert.deepEqual(seen.files.split('\n'), [
    `.env ${user} 600`,
    `.gitignore ${user} 600`,
    `bin ${user} 700`,
    `bin/go ${user} 700`,
    `docs ${user} 700`,
    `docs/a.md ${user} 600`,
    `link.md ${user} 777`,
    'KEY=1',
    'one',
    'docs/a.md',
    'it runs',
    'site',
    "ls: cannot access '/home/USER/.slicc*': No such file or directory".replace('USER', user),
  ]);
  assert.match(seen.cone, /Permission denied/);
  assert.match(seen.again, /already has a copy of this folder, of one inside it/);
  assert.match(seen.old, /too old/);
  assert.match(seen.nothing, /nothing to copy/);
  assert.ok(seen.told.includes(`/home/${user}/site`), seen.told);
  assert.match(seen.told, /no git history/);
  assert.deepEqual(seen.shown, []);
});

test('when SLICC is closed in the middle of copying, it goes on at the next start with the files the owner saw, leaves out what changed since, and keeps what the guest did meanwhile; with a locked vault it waits', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    vault: VAULT,
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for i in {100..349}; do echo "file $i" > $i.txt; done',
  });
  const seen = await staged(page, 'copying in two parts', async () => {
    const { as, until, linked, port, userOf, copy, stop, start, lock, ready } = r;
    const path = '/mnt/device/linked/site';
    const user = await userOf('Anna');
    const out = {};
    const { handle } = await port.preview('cone', path);
    const held = linked.hold('250.txt');
    await port.add('seat-Anna', { preview: handle });
    await held.reached;
    await until(() => copy('Anna', path)?.progress?.done === 100, 'the first 100 files');
    out.middle = copy('Anna', path);
    out.first = await as(user, 'ls ~/site | wc -l');
    await as(user, 'cd ~/site; echo mine > 120.txt; rm 130.txt; echo mine > 300.txt');
    await as('cone', `cd ${path}; echo changed > 310.txt; rm 320.txt`);
    await stop();
    held.go();
    r.locked = true;
    await start();
    const locked = await until(
      () => r.port.list().find((one) => one.path !== null && one.state === 'failed'),
      'the locked list'
    );
    out.locked = [locked.note, await as(user, 'ls ~/site | wc -l')];
    await lock(false);
    out.end = await ready('Anna', path);
    out.files = await as(
      user,
      'cd ~/site; ls | wc -l; cat 120.txt 300.txt 200.txt 349.txt; ls 130.txt 310.txt 320.txt; ls -d ~/.slicc*'
    );
    out.shown = r.shown(out.end);
    await stop();
    return out;
  });
  const { note, state, progress, changes } = seen.middle;
  assert.deepEqual(
    [note, state, progress, changes],
    [undefined, 'copying', { done: 100, total: 250 }, []]
  );
  assert.equal(seen.first, '100');
  assert.match(seen.locked[0], /Unlock the vault/);
  assert.equal(seen.locked[1], '100');
  assert.equal(
    seen.end.note,
    'Not copied, because they changed after the preview: 310.txt, 320.txt.'
  );
  const [count, ...lines] = seen.files.split('\n');
  assert.equal(count, '247');
  assert.deepEqual(lines.slice(0, 4), ['mine', 'mine', 'file 200', 'file 349']);
  assert.equal(lines.filter((line) => line.includes('No such file')).length, 4);
  assert.equal(lines.length, 8);
  assert.deepEqual(seen.shown, [
    ['120.txt', 'modified', null, true],
    ['300.txt', 'modified', null, true],
    ['130.txt', 'deleted', null, true],
  ]);
});

test('the owner sees what a guest changed, added and deleted in a copy, hidden files too, and takes it over; a file of theirs that changed since, or was left out, is kept', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    packages: GIT,
    guests: ['Anna'],
    owner: [
      'mkdir -p ~/site/docs; cd ~/site; echo .env > .gitignore; echo KEY=1 > .env',
      'for f in same changed both dropped moved gone; do echo "$f" > docs/$f.md; done; echo rule > AGENTS.md; echo rule > CLAUDE.md',
      COMMIT,
    ].join('; '),
  });
  const seen = await staged(page, 'the changes', async () => {
    const { port, as, give, ready, userOf, until, copy, shown, local } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    const out = {};
    const again = () => port.discard(id, []);
    const moved = () =>
      copy('Anna', path).changes.flatMap(({ path, movedTo, movedFrom, arrived }) =>
        movedTo || movedFrom ? [[path, movedTo ?? null, movedFrom ?? null, arrived ?? false]] : []
      );
    const row = (name) => copy('Anna', path).changes.find((one) => one.path === name);
    const item = (name) => ({ path: name, handle: row(name).handle });
    await as(
      user,
      [
        'cd ~/site; echo new >> docs/changed.md; echo new >> docs/both.md; rm docs/dropped.md docs/gone.md CLAUDE.md; mv docs/moved.md docs/here.md',
        'echo x > docs/new.md; echo KEY=2 > .env; echo x > .hidden; echo more >> AGENTS.md; ln -s docs link; mkdir ~/other; echo x > ~/other/own.txt',
      ].join('; ')
    );
    await as(
      'cone',
      'cd ~/site; echo own >> docs/both.md; echo own >> docs/gone.md; echo own >> docs/same.md'
    );
    await again();
    out.list = shown(copy('Anna', path));
    out.own = port
      .list()
      .find((one) => one.path === null)
      .changes.map((one) => one.path);
    out.place = await port.place(id, '~/elsewhere').catch((error) => error.message);
    out.looks = {};
    for (const name of ['docs/dropped.md', 'docs/both.md', 'AGENTS.md', 'CLAUDE.md'])
      out.looks[name] = await port.look(id, name);
    const back = item('docs/moved.md');
    await as(user, 'cd ~/site; echo again > docs/moved.md');
    out.back = await port.accept(id, [back]);
    await as(user, 'rm ~/site/docs/moved.md');
    await again();
    const edited = ['docs/changed.md', 'docs/here.md', 'docs/new.md'].map(item);
    const deleted = ['docs/dropped.md', 'docs/moved.md'].map(item);
    const site = 'cd ~/site; cat docs/*; ls -A . docs';
    const before = await as('cone', site);
    out.mixed = await port.accept(id, [...edited, ...deleted]).catch((error) => error.message);
    out.untouched = (await as('cone', site)) === before;
    out.moves = [moved()];
    out.done = [await port.accept(id, edited)];
    out.moves.push(moved());
    out.done.push(await port.accept(id, deleted));
    out.steers = await port.accept(id, [
      { path: 'CLAUDE.md', handle: out.looks['CLAUDE.md'].handle },
    ]);
    out.files = await as('cone', 'cd ~/site; ls -A . docs; cat docs/changed.md docs/both.md .env');
    await as(user, 'cd ~/site; echo third >> docs/changed.md; echo back > docs/dropped.md');
    await again();
    out.next = shown(copy('Anna', path)).filter(([name]) => /changed|dropped/.test(name));
    await as('cone', 'echo own >> ~/site/docs/changed.md');
    await again();
    out.conflict = row('docs/changed.md').blocked;
    await as(user, 'mv ~/site ~/elsewhere');
    await again();
    out.gone = [copy('Anna', path).note, copy('Anna', path).changes];
    await as(user, 'mv ~/elsewhere ~/site');
    await local.control.guestRevoke('seat-Anna', BACKGROUND_CONTEXT);
    await until(async () => !(await as('root', `ls /home/${user}`)).includes('site'), 'the end');
    await until(() => row('docs/dropped.md')?.handle, 'what is kept');
    out.kept = await port.accept(id, [item('docs/dropped.md')]);
    out.last = await as('cone', 'cat ~/site/docs/dropped.md');
    out.left = shown(copy('Anna', path)).map(([name]) => name);
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.list, [
    ['AGENTS.md', 'modified', null, false],
    ['CLAUDE.md', 'deleted', null, false],
    ['.env', 'modified', 'not-copied', false],
    ['.hidden', 'added', null, false],
    ['docs/both.md', 'modified', 'owner-changed', false],
    ['docs/changed.md', 'modified', null, true],
    ['docs/here.md', 'added', null, true],
    ['docs/new.md', 'added', null, true],
    ['link', 'added', 'link', false],
    ['docs/dropped.md', 'deleted', null, true],
    ['docs/gone.md', 'deleted', 'owner-changed', false],
    ['docs/moved.md', 'deleted', null, true],
  ]);
  assert.deepEqual(seen.own, ['other/own.txt']);
  assert.match(seen.place, /copy of your folder/);
  const looked = Object.entries(seen.looks).map(([path, one]) => [
    path,
    one.before,
    one.after,
    Boolean(one.handle),
  ]);
  assert.deepEqual(looked, [
    ['docs/dropped.md', 'dropped\n', null, true],
    ['docs/both.md', 'both\nown\n', 'both\nnew\n', false],
    ['AGENTS.md', 'rule\n', 'rule\nmore\n', true],
    ['CLAUDE.md', 'rule\n', null, true],
  ]);
  assert.match(seen.back.failed[0].why, /changed since you opened it/);
  assert.match(seen.mixed, /Deleting is accepted on its own, so nothing was changed/);
  assert.ok(seen.untouched);
  assert.deepEqual(seen.moves, [
    [
      ['docs/here.md', null, 'docs/moved.md', false],
      ['docs/moved.md', 'docs/here.md', null, false],
    ],
    [['docs/moved.md', 'docs/here.md', null, true]],
  ]);
  assert.deepEqual(seen.done, [{ failed: [] }, { failed: [] }]);
  assert.deepEqual(seen.steers, { failed: [] });
  assert.deepEqual(seen.files.split('\n'), [
    '.:',
    '.env',
    '.git',
    '.gitignore',
    'AGENTS.md',
    'docs',
    '',
    'docs:',
    'both.md',
    'changed.md',
    'gone.md',
    'here.md',
    'new.md',
    'same.md',
    'changed',
    'new',
    'both',
    'own',
    'KEY=1',
  ]);
  assert.deepEqual(seen.next, [
    ['docs/changed.md', 'modified', null, true],
    ['docs/dropped.md', 'added', null, true],
  ]);
  assert.equal(seen.conflict, 'owner-changed');
  assert.deepEqual(seen.kept, { failed: [] });
  assert.equal(seen.last, 'back');
  assert.deepEqual(seen.left, [
    'AGENTS.md',
    '.env',
    '.hidden',
    'docs/both.md',
    'docs/changed.md',
    'docs/gone.md',
  ]);
  assert.match(seen.gone[0], /isn't there any more/);
  assert.deepEqual(seen.gone[1], []);
});

test('a file that a guest deleted in a folder a tool made is listed after their own changes and is never accepted together with others', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir -p ~/site/docs ~/site/venv/lib; cd ~/site; echo own > docs/z.md; echo lib > venv/lib/a.py; echo rule > venv/AGENTS.md',
  });
  const seen = await staged(page, 'the deletions', async () => {
    const { port, as, give, ready, userOf, copy } = r;
    const path = '/home/cone/site';
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(
      await userOf('Anna'),
      'cd ~/site; echo home > venv/pyvenv.cfg; rm docs/z.md venv/lib/a.py venv/AGENTS.md'
    );
    await port.discard(id, []);
    const out = { list: copy('Anna', path).changes };
    const items = [];
    for (const name of ['docs/z.md', 'venv/lib/a.py'])
      items.push({ path: name, handle: (await port.look(id, name)).handle });
    out.together = await port.accept(id, items).catch((error) => error.message);
    out.kept = await as('cone', 'cd ~/site; cat docs/z.md venv/lib/a.py');
    out.alone = await port.accept(id, items.slice(1));
    out.left = await as('cone', 'ls ~/site/docs ~/site/venv/lib');
    await r.stop();
    return out;
  });
  assert.deepEqual(
    seen.list.map(({ path, status, look, handle }) => [path, status, look, Boolean(handle)]),
    [
      ['venv/AGENTS.md', 'deleted', 'steers', false],
      ['docs/z.md', 'deleted', null, true],
      ['venv/lib/a.py', 'deleted', 'runs', false],
      ['venv/pyvenv.cfg', 'added', 'runs', false],
    ]
  );
  assert.match(seen.together, /one by one/);
  assert.equal(seen.kept, 'own\nlib');
  assert.deepEqual(seen.alone, { failed: [] });
  assert.match(seen.left, /z\.md/);
  assert.doesNotMatch(seen.left, /a\.py/);
});

test('two guests get copies of the same linked folder that ignores upper and lower case; what one of them changed and the owner took over is not offered over by the other', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    names: 'case',
    guests: ['Anna', 'Ben'],
    owner:
      'mkdir -p /mnt/device/linked/Site/Docs; cd /mnt/device/linked/Site; for f in Readme.md Docs/a.md Docs/b.md; do echo "$f" > $f; done',
  });
  const seen = await staged(page, 'two copies', async () => {
    const { port, as, give, ready, userOf, copy, shown } = r;
    const path = '/mnt/device/linked/Site';
    const [anna, ben] = [await userOf('Anna'), await userOf('Ben')];
    const out = {};
    await give('Anna', path);
    await give('Ben', path);
    const ids = [(await ready('Anna', path)).id, (await ready('Ben', path)).id];
    await as(anna, 'cd ~/Site; echo Anna > Docs/a.md; mv Readme.md README.md; ls ~');
    await as(ben, 'cd ~/Site; echo Ben > Docs/a.md; echo Ben > Docs/b.md');
    await port.discard(ids[0], []);
    out.anna = shown(copy('Anna', path));
    const item = (label, name) => ({
      path: name,
      handle: copy(label, path).changes.find((one) => one.path === name).handle,
    });
    const [late, fine] = ['Docs/a.md', 'Docs/b.md'].map((name) => item('Ben', name));
    out.done = await port.accept(ids[0], [item('Anna', 'Docs/a.md')]);
    out.ben = shown(copy('Ben', path));
    out.late = await port.accept(ids[1], [late, fine]);
    out.renamed = [await port.accept(ids[0], [item('Anna', 'Readme.md')])];
    out.renamed.push(await port.accept(ids[0], [item('Anna', 'README.md')]));
    out.files = await as('cone', `cd ${path}; ls . Docs; cat README.md Docs/*`);
    out.other = await as(ben, `ls /home/${anna}`);
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.anna, [
    ['Docs/a.md', 'modified', null, true],
    ['README.md', 'added', 'clash', false],
    ['Readme.md', 'deleted', null, true],
  ]);
  assert.deepEqual(seen.done, { failed: [] });
  assert.deepEqual(seen.ben, [
    ['Docs/a.md', 'modified', 'owner-changed', false],
    ['Docs/b.md', 'modified', null, true],
  ]);
  assert.deepEqual(
    seen.late.failed.map(({ path }) => path),
    ['Docs/a.md']
  );
  assert.deepEqual(seen.renamed, [{ failed: [] }, { failed: [] }]);
  assert.equal(
    seen.files,
    ['.:', 'Docs', 'README.md', '', 'Docs:', 'a.md', 'b.md', 'Readme.md', 'Anna', 'Ben'].join('\n')
  );
  assert.match(seen.other, /Permission denied/);
});

test('without a guest nothing is copied, listed or written', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { owner: 'mkdir ~/site; echo x > ~/site/a.txt' });
  const seen = await staged(page, 'no guest', async () => {
    const { as, port } = r;
    const seen = await port.preview('cone', '~/site');
    const refused = await port
      .add('seat-Anna', { preview: seen.handle })
      .catch((error) => error.message);
    const out = { refused, list: port.list() };
    out.files = await as('root', 'ls -d /home/guest-* /var/lib/slicc/agent/copies');
    await r.stop();
    return out;
  });
  assert.match(seen.refused, /seat has ended/);
  assert.deepEqual(seen.list, []);
  assert.equal(seen.files.split('\n').filter((line) => /No such file/.test(line)).length, 2);
});

test("the owner takes a copy back: the guest's programs stop, the copy goes away, what the guest changed stays for the owner to take over, and the guest's other files and runs go on", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir -p ~/site/docs /mnt/device/linked/big; cd ~/site; for f in a b c d; do echo "$f" > docs/$f.md; done; for i in {100..349}; do echo $i > /mnt/device/linked/big/$i.txt; done',
  });
  const seen = await staged(page, 'taking back', async () => {
    const { port, as, give, ready, userOf, until, copy, shown, kernel } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    const out = {};
    await as(
      user,
      'echo own > ~/own.txt; cd ~/site; echo x >> docs/a.md; rm docs/b.md; echo new > new.sh; ln -s /etc x'
    );
    const running = kernel.run(
      ['bash', '-c', 'cd ~/site; while :; do echo x >> docs/d.md; sleep 0.1; done'],
      { user }
    );
    await until(async () => (await as(user, 'cat ~/site/docs/d.md')).includes('x'), 'the program');
    await port.takeBack(id);
    await until(() => copy('Anna', path)?.changes.length, 'what is kept');
    out.ended = (await running).status !== 0;
    out.kept = copy('Anna', path);
    out.shown = shown(out.kept);
    out.home = await as(user, 'ls ~; cat ~/own.txt; id -un');
    out.twice = await port.takeBack(id).catch((error) => error.message);
    const item = (name) => ({
      path: name,
      handle: r.copy('Anna', path).changes.find((one) => one.path === name).handle,
    });
    out.looked = (await port.look(id, 'docs/a.md')).after;
    out.done = [await port.accept(id, [item('docs/a.md')])];
    out.done.push(await port.accept(id, [item('docs/b.md')]));
    out.files = await as('cone', 'cd ~/site; ls docs; cat docs/a.md');
    await give('Anna', path);
    await until(
      () => port.list().some((one) => one.path === path && one.state === 'ready'),
      'the next copy'
    );
    out.again = await as(user, 'ls ~ ~/site/docs');
    await as(user, 'mv ~/site ~/elsewhere; echo notes > ~/site');
    const failed = await until(async () => {
      await port.discard(id, []);
      return port.list().find((one) => one.path === path && one.state === 'failed');
    }, 'the copy that was moved');
    await port.takeBack(failed.id);
    await until(() => !port.list().some((one) => one.id === failed.id), 'the moved copy to go');
    out.instead = await as(user, 'cat ~/site ~/elsewhere/docs/a.md');
    const big = '/mnt/device/linked/big';
    const { handle } = await port.preview('cone', big);
    const held = r.linked.hold('250.txt');
    await port.add('seat-Anna', { preview: handle });
    await held.reached;
    await until(() => copy('Anna', big)?.progress?.done === 100, 'the first 100');
    await as(
      user,
      'cd ~/big; echo mine > 101.txt; printf "#!/bin/bash\\necho mine\\n" > go; chmod +x go; ln -s /etc way; mkdir out; head -c 27000000 /dev/zero > out/film.bin'
    );
    const other = kernel.run(
      ['bash', '-c', 'while [ ! -e ~/stop ]; do echo x >> ~/log; sleep 0.1; done'],
      { user }
    );
    await until(async () => (await as(user, 'cat ~/log')).includes('x'), 'the other program');
    await port.takeBack(copy('Anna', big).id);
    held.go();
    await until(() => copy('Anna', big)?.changes.length, 'what the cancelled copy keeps');
    out.cancelled = shown(copy('Anna', big));
    const go = await port.look(copy('Anna', big).id, 'go');
    out.go = [go.after, go.executable];
    out.large = await as(user, 'stat -c %s ~/big-*/out/film.bin; ls ~/big-*');
    out.left = await as(user, 'touch ~/stop; ls -d ~/big ~/.slicc*');
    out.other = (await other).status;
    out.stored = (await as('root', 'ls /var/lib/slicc/agent/copies')).split('\n').length;
    await r.stop();
    return out;
  });
  assert.ok(seen.ended);
  assert.deepEqual([seen.kept.state, seen.kept.seat.ended], ['kept', null]);
  assert.ok(seen.kept.until > Date.now() + 6 * 24 * 60 * 60 * 1000);
  assert.deepEqual(seen.shown, [
    ['new.sh', 'added', null, false],
    ['docs/a.md', 'modified', null, true],
    ['docs/d.md', 'modified', null, true],
    ['docs/b.md', 'deleted', null, true],
  ]);
  assert.match(seen.home, /^own\.txt\nown\nguest-/);
  assert.match(seen.twice, /isn't with the guest any more/);
  assert.equal(seen.looked, 'a\nx\n');
  assert.deepEqual(seen.done, [{ failed: [] }, { failed: [] }]);
  assert.equal(seen.files, 'a.md\nc.md\nd.md\na\nx');
  assert.match(seen.again, /own\.txt\nsite\n[\s\S]*a\.md\nc\.md\nd\.md$/);
  assert.equal(seen.instead, 'notes\na\nx');
  assert.deepEqual(seen.cancelled, [
    ['go', 'added', null, false],
    ['101.txt', 'modified', null, true],
  ]);
  assert.deepEqual(seen.go, ['#!/bin/bash\necho mine\n', { before: false, after: true }]);
  assert.equal(seen.left.split('\n').filter((line) => line.includes('No such file')).length, 2);
  assert.equal(seen.large, '27000000\nout');
  assert.equal(seen.other, 0);
  assert.equal(seen.stored, 4);
});

test("when a guest's seat ends, their changes stay for 7 days; the owner is told a day before anything nobody decided about is deleted, also when SLICC was closed that day, and nothing of the owner's is touched", async (t) => {
  const page = await chrome.page(t);
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2030, 0, 1);
  await boot(page, {
    now,
    guests: ['Anna', 'Ben'],
    owner: 'mkdir ~/site; for f in a b c; do echo $f > ~/site/$f.md; done',
  });
  const seen = await staged(
    page,
    'the 7 days',
    async ({ now, DAY }) => {
      const { port, as, give, ready, userOf, until, copy, local, start, stop, model } = r;
      const clock = new BroadcastChannel('slicc-test-clock');
      const path = '/home/cone/site';
      const users = [await userOf('Anna'), await userOf('Ben')];
      const files = () =>
        as(
          'root',
          `ls -A /home/${users[0]}/ | while read f; do case $f in .c*|.l*) ;; *) echo $f;; esac; done; ls /var/lib/slicc/agent/copies; ls -d /home/${users[1]}/own.txt`
        );
      const out = {};
      await give('Anna', path);
      await give('Ben', path);
      await ready('Anna', path);
      await ready('Ben', path);
      await as(
        users[0],
        'echo x >> ~/site/a.md; rm ~/site/b.md; echo own > ~/own.txt; echo own > ~/.hidden'
      );
      await as(users[1], 'echo own > ~/own.txt');
      const deleted = new Set();
      const off = port.on('folders', () => {
        for (const { path: name, status } of copy('Anna', path)?.changes ?? [])
          if (status === 'deleted') deleted.add(name);
      });
      await local.control.guestRevoke('seat-Anna', BACKGROUND_CONTEXT);
      await until(() => copy('Anna', path)?.changes.length === 2, 'what is kept');
      await until(
        async () => !(await as('root', `ls /home/${users[0]}`)).includes('site'),
        'the copy to go'
      );
      off();
      out.deleted = [...deleted];
      out.kept = r.shown(copy('Anna', path));
      out.until = copy('Anna', path).until - now;
      const { id } = copy('Anna', path);
      const { handle } = copy('Anna', path).changes.find((one) => one.path === 'a.md');
      out.done = await port.accept(id, [{ path: 'a.md', handle }]);
      const notices = () =>
        r.model.notices.list().filter((one) => one.id.startsWith('guest-files:'));
      const pass = async (days) => {
        clock.postMessage({ now: now + days * DAY });
        await new Promise((resolve) => setTimeout(resolve, 1500));
      };
      await pass(5.5);
      out.early = [notices(), await files()];
      await pass(6.5);
      await until(() => notices().length, 'the notice');
      out.notice = notices();
      out.told = await files();
      await stop();
      r.now = now + 9 * DAY;
      await start();
      await until(() => port.list, 'the list');
      await until(async () => !(await files()).includes('own.txt\n'), 'the files to go');
      out.after = await files();
      await until(
        () => !r.port.list().some((one) => one.seat.id === 'seat-Anna'),
        'the list without them'
      );
      await r.local.control.guestRevoke('seat-Ben', BACKGROUND_CONTEXT);
      await until(() => !r.copy('Ben', path), 'the unchanged copy to go');
      await r.stop();
      r.now = now + 30 * DAY;
      await r.start();
      await until(() => notices().length, 'the late notice');
      out.late = [notices()[0].title, await files()];
      clock.postMessage({ now: now + 31.5 * DAY });
      await until(async () => (await files()).includes('No such file'), 'the last files to go');
      out.users = (await r.kernel.users.list()).filter(({ name }) => users.includes(name)).length;
      out.site = await as('cone', 'cat ~/site/*');
      await r.stop();
      return out;
    },
    { now, DAY }
  );
  assert.deepEqual(seen.deleted, ['b.md']);
  assert.deepEqual(seen.kept, [
    ['a.md', 'modified', null, true],
    ['b.md', 'deleted', null, true],
  ]);
  assert.ok(seen.until >= 7 * DAY && seen.until < 7.1 * DAY);
  assert.deepEqual(seen.done, { failed: [] });
  assert.deepEqual(seen.early[0], []);
  assert.match(seen.early[1], /^\.hidden\nown\.txt\n(?:[0-9a-f-]{36}(?:\.json)?\n){3}\//);
  assert.equal(seen.notice.length, 1);
  assert.match(seen.notice[0].title, /Files from the guest Anna will be deleted soon/);
  assert.match(
    seen.notice[0].body,
    /^You haven't accepted or discarded 2 files\. Open Guest files/
  );
  assert.equal(seen.told, seen.early[1]);
  assert.ok(!seen.after.includes('hidden'), seen.after);
  assert.match(seen.late[0], /the guest Ben/);
  assert.match(seen.late[1], /own\.txt$/);
  assert.equal(seen.users, 2);
  assert.equal(seen.site, 'a\nx\nb\nc');
});

test('only what is known to be deleted by the guest can be deleted for the owner: a file that a kept copy lost, or that the guest brought back after the owner looked, stays', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna', 'Ben'],
    owner: 'mkdir ~/site; for f in a b c d; do echo $f > ~/site/$f.md; done',
  });
  const seen = await staged(page, 'missing files', async () => {
    const { port, as, give, ready, userOf, until, copy, local, shown } = r;
    const path = '/home/cone/site';
    const out = {};
    const ids = {};
    for (const label of ['Anna', 'Ben']) {
      await give(label, path);
      ids[label] = (await ready(label, path)).id;
    }
    const row = (label, name) => copy(label, path).changes.find((one) => one.path === name);
    const item = (label, name) => ({ path: name, handle: row(label, name).handle });
    const anna = await userOf('Anna');
    await as(anna, 'cd ~/site; echo x >> a.md; rm b.md; cp c.md ~/c.md; rm c.md');
    await as(await userOf('Ben'), 'rm ~/site/d.md');
    await port.discard(ids.Anna, []);
    const old = ['a.md', 'c.md'].map((name) => item('Anna', name));
    await as(anna, 'mv ~/c.md ~/site/c.md');
    for (const label of ['Anna', 'Ben'])
      await local.control.guestRevoke(`seat-${label}`, BACKGROUND_CONTEXT);
    await until(() => copy('Anna', path)?.changes.length === 2, "what is kept of Anna's");
    await until(() => copy('Ben', path)?.changes.length === 1, "what is kept of Ben's");
    out.kept = [shown(copy('Anna', path)), shown(copy('Ben', path))];
    await as('root', `rm /var/lib/slicc/agent/copies/${ids.Anna}/a.md`);
    await port.discard(ids.Anna, []);
    out.lost = shown(copy('Anna', path));
    out.old = [];
    for (const one of old) out.old.push((await port.accept(ids.Anna, [one])).failed.length);
    out.files = await as('cone', 'ls ~/site');
    out.done = [
      await port.accept(ids.Anna, [item('Anna', 'b.md')]),
      await port.accept(ids.Ben, [item('Ben', 'd.md')]),
    ];
    out.left = await as('cone', 'ls ~/site');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.kept, [
    [
      ['a.md', 'modified', null, true],
      ['b.md', 'deleted', null, true],
    ],
    [['d.md', 'deleted', null, true]],
  ]);
  assert.deepEqual(seen.lost, [['b.md', 'deleted', null, true]]);
  assert.deepEqual(seen.old, [1, 1]);
  assert.equal(seen.files, 'a.md\nb.md\nc.md\nd.md');
  assert.deepEqual(seen.done, [{ failed: [] }, { failed: [] }]);
  assert.equal(seen.left, 'a.md\nc.md');
});

test("once a guest's programs have ended, no other program can change what the owner looks at or keeps of theirs, also in a folder they had opened to everybody, and also for a seat that ended before an update of SLICC", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna', 'Ben'],
    owner:
      'mkdir -p ~/site/docs ~/own; for f in a b; do echo $f > ~/site/docs/$f.md; echo mine > ~/own/$f.md; done',
  });
  const seen = await staged(page, 'folders open to everybody', async () => {
    const { port, as, give, ready, userOf, until, copy, local, kernel } = r;
    const path = '/home/cone/site';
    const out = {};
    const anna = await userOf('Anna');
    const ben = await userOf('Ben');
    const home = `/home/${anna}`;
    for (const label of ['Ben', 'Anna']) await give(label, path);
    await ready('Ben', path);
    const { id } = await ready('Anna', path);
    const open = 'chmod 777 ~ ~/site ~/site/docs ~/notes';
    await as(
      anna,
      `mkdir ~/notes; echo hers > ~/notes/n.md; for f in a b; do echo x >> ~/site/docs/$f.md; done; ${open}`
    );
    const holding = kernel.run(
      [
        'bash',
        '-c',
        `cd ${home}/site; exec 9< docs 8< ${home}/notes; echo > /tmp/held; until [ -e /tmp/done ]; do sleep 0.1; done`,
      ],
      { user: ben }
    );
    await until(async () => (await as('root', 'ls /tmp')).includes('held'), 'the open folders');
    const swap = async (method, at) => {
      if (method !== 'rename' || !at.endsWith('/docs/a.md') || out.swapped) return undefined;
      out.swapped = await as(
        ben,
        `for dir in ${home}/site ${at.slice(0, -'/docs/a.md'.length)}; do cd $dir && mv docs was && ln -s /home/cone/own docs; done; for dir in /proc/[0-9]*/fd/9; do rm -f $dir/a.md; echo late > $dir/b.md; done`
      );
      return undefined;
    };
    r.broken = swap;
    await port.takeBack(id);
    await until(() => {
      const { changes, note } = copy('Anna', path) ?? {};
      return changes?.length === 2 || /changed meanwhile/.test(note);
    }, 'what is kept');
    out.kept = [];
    for (const name of ['a', 'b'])
      out.kept.push(
        await port.look(id, `docs/${name}.md`).then(
          ({ after }) => after,
          ({ message }) => message
        )
      );
    out.guest = await as(anna, 'ls ~; cat ~/notes/n.md; stat -c %U ~');
    const row = () => r.port.list().find((one) => one.seat.id === 'seat-Anna' && !one.path);
    const looked = async () => {
      let tried = false;
      r.broken = async (method, at) => {
        if (method !== 'readFile' || at !== `${home}/notes/n.md` || tried) return undefined;
        tried = true;
        await as(ben, `cd ${home} && mv notes was && ln -s /home/cone/own notes`);
        await as(ben, `for dir in /proc/[0-9]*/fd/8; do echo late > $dir/n.md; done`);
        return undefined;
      };
      const { after } = await r.port.look(row().id, 'notes/n.md');
      return [tried, after, await as('root', `cat ${home}/notes/n.md`)];
    };
    await local.control.guestRevoke('seat-Anna', BACKGROUND_CONTEXT);
    await until(() => row()?.state === 'kept' && row().changes.length, 'the kept folder');
    out.ended = await looked();
    await r.stop();
    await as(
      'root',
      `touch /tmp/done; rm -f /var/lib/slicc/agent/guests/*.closed; chown -hR ${anna} ${home}; chmod -R a+rwX ${home}`
    );
    await holding;
    await r.start();
    await until(() => r.port.list().some((one) => !one.path && one.changes.length), 'the old seat');
    out.earlier = await looked();
    out.owners = await as('cone', 'cat ~/own/*');
    await r.stop();
    return out;
  });
  assert.ok(seen.swapped !== undefined);
  assert.deepEqual(seen.kept, ['a\nx\n', 'b\nx\n']);
  assert.match(seen.guest, /^notes\nhers\nguest-/);
  assert.deepEqual(seen.ended, [true, 'hers\n', 'hers']);
  assert.deepEqual(seen.earlier, [true, 'hers\n', 'hers']);
  assert.equal(seen.owners, 'mine\nmine');
});

test("when the owner takes a copy back while the guest's request is running, the request goes on and is told once that the copy is gone, and a next message is told if no request was running", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    steps: [
      {
        tool: {
          name: 'bash',
          args: { command: 'echo changed > ~/site/a.txt; echo started; sleep 300' },
        },
      },
      { tool: { name: 'write', args: { path: 'site/b.txt', content: 'new' } } },
      { tool: { name: 'bash', args: { command: 'ls ~; echo own > ~/own.txt' } } },
      { answer: 'Went on.' },
      { answer: 'Second.' },
    ],
    owner: 'mkdir ~/site ~/docs; echo a > ~/site/a.txt; echo d > ~/docs/d.txt',
  });
  const seen = await staged(page, 'a copy taken back in the middle', async () => {
    const { port, give, ready, until, copy, local, model } = r;
    const [site, docs] = ['/home/cone/site', '/home/cone/docs'];
    const entries = () => local.views.value.cone?.entries ?? [];
    const results = () =>
      entries()
        .filter(({ kind }) => kind === 'pi.tool-result')
        .map((one) => JSON.stringify(one.model));
    const said = (text) => until(() => JSON.stringify(entries()).includes(text), text);
    const asked = () => local.approvals.value.filter(({ state }) => state === 'pending');
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    const ask = (text) =>
      guest.control.send({ text, whenBusy: 'followUp', requestId: null }, BACKGROUND_CONTEXT);
    await give('Anna', site);
    await ready('Anna', site);
    await give('Anna', docs);
    await ready('Anna', docs);
    await ask('Work.');
    const [first] = await until(() => asked().length && asked(), 'the first review');
    await model.approvals.decide(first.id, 'once');
    const user = await r.userOf('Anna');
    let changed = '';
    while (!changed.startsWith('changed'))
      changed = await r.as('root', `cat /home/${user}/site/a.txt; sleep 0.1`);
    await port.takeBack(copy('Anna', site).id);
    const [third] = await until(
      () => asked().filter(({ id }) => id !== first.id).length && asked(),
      'the next review'
    );
    const out = { third: third.detail.arguments, refused: results()[1] };
    await model.approvals.decide(third.id, 'once');
    await said('Went on.');
    out.results = results().length;
    out.last = results()[2];
    out.kept = copy('Anna', site)?.state;
    await port.takeBack(copy('Anna', docs).id);
    await until(() => !copy('Anna', docs), 'the end of the second copy');
    await ask('Again.');
    await said('Second.');
    const texts = entries().map((one) => JSON.stringify(one.model ?? null));
    out.told = texts.filter(
      (text) => /Again\./.test(text) && /took back the copy `[^`]*docs`/.test(text)
    ).length;
    out.site = texts.filter((text) => /Again\./.test(text) && /site`/.test(text)).length;
    await r.stop();
    return out;
  });
  assert.match(
    seen.refused,
    /The owner took back the copy `\/home\/guest-[0-9a-f]+\/site`, so it isn't there/
  );
  assert.match(seen.third, /own\.txt/);
  assert.equal(seen.results, 3);
  assert.doesNotMatch(seen.last, /site|took back/);
  assert.match(seen.last, /docs/);
  assert.equal(seen.kept, 'kept');
  assert.deepEqual([seen.told, seen.site], [1, 0]);
});

test("when more programs of a guest run at once than SLICC allows, all of them end, the owner's go on, and the guest's request reads why and can go on", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    steps: [
      { tool: { name: 'bash', args: { command: 'echo on > ~/on.txt; sleep 300' } } },
      { tool: { name: 'bash', args: { command: 'echo refused' } } },
      { tool: { name: 'bash', args: { command: 'echo works again' } } },
      { answer: 'Went on.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, 'too many programs', async () => {
    const { until, local, model, kernel } = r;
    const entries = () => local.views.value.cone?.entries ?? [];
    const asked = () => local.approvals.value.filter(({ state }) => state === 'pending');
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Work.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    const [first] = await until(() => asked().length && asked(), 'the first review');
    await model.approvals.decide(first.id, 'once');
    const name = await r.userOf('Anna');
    let on = '';
    while (on !== 'on') on = await r.as('root', `cat /home/${name}/on.txt; sleep 0.1`);
    const owners = kernel.run(['bash', '-c', 'sleep 12; echo finished'], { user: 'cone' });
    const { uid } = (await kernel.users.list()).find((one) => one.name === name);
    r.more = new Map(Array.from({ length: 70 }, (_, at) => [900_000 + at, uid]));
    const paused = await until(
      () => local.guests.value.find(({ paused }) => paused)?.paused,
      'the notice'
    );
    const [third] = await until(
      () => asked().filter(({ id }) => id !== first.id).length && asked(),
      'the next review'
    );
    await model.approvals.decide(third.id, 'once');
    await until(() => JSON.stringify(entries()).includes('Went on.'), 'the end');
    const results = entries()
      .filter(({ kind }) => kind === 'pi.tool-result')
      .map((one) => JSON.stringify(one.model));
    const out = {
      paused,
      results,
      third: third.detail.arguments,
      left: r.more.size,
      owners: (await owners).stdout,
      after: local.guests.value[0].paused ?? null,
    };
    await r.stop();
    return out;
  });
  const why =
    /More than 64 programs of this guest were running at the same time, so SLICC ended all/;
  assert.match(seen.paused, why);
  assert.equal(seen.results.length, 3);
  assert.match(seen.results[1], why);
  assert.match(seen.third, /works again/);
  assert.match(seen.results[2], /works again/);
  assert.deepEqual([seen.left, seen.owners, seen.after], [0, 'finished\n', null]);
});

test("a guest's folder is where the kernel's user record says, also when it moved between two starts: copies, changes, the guest's run and what the model reads follow it", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir -p ~/site; echo one > ~/site/a.txt; echo two > ~/site/b.txt; echo private > ~/note.txt',
    steps: [
      { tool: { name: 'bash', args: { command: 'pwd; cat ~/site/a.txt; echo made > made.txt' } } },
      { tool: { name: 'read', args: { path: 'site/a.txt' } } },
      { tool: { name: 'read', args: { path: '/home/cone/note.txt' } } },
      { answer: 'Went on.' },
      { tool: { name: 'bash', args: { command: 'pwd; echo hello > hello.txt' } } },
      { answer: 'Started.' },
    ],
  });
  const seen = await staged(page, 'a folder that moves', async () => {
    const { as, until, stop, start, give, ready, copy, shown, userOf } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    const entries = () => r.local.views.value.cone?.entries ?? [];
    const asks = async (label) => {
      const guest = track(
        await connectGuest(await r.owner.port({ guest: { id: `seat-${label}`, label } }))
      );
      await guest.control.send(
        { text: 'Work.', whenBusy: 'followUp', requestId: null },
        BACKGROUND_CONTEXT
      );
    };
    const reviews = [];
    const approves = async (answer) =>
      until(async () => {
        const item = r.local.approvals.value.find(({ state }) => state === 'pending');
        if (item && !reviews.some(({ id }) => id === item.id)) {
          reviews.push(item);
          await r.model.approvals.decide(item.id, 'once');
        }
        return JSON.stringify(entries()).includes(answer);
      }, answer);
    await give('Anna', path);
    await ready('Anna', path);
    await as(user, 'echo changed > ~/site/a.txt');
    await stop();
    const out = {};
    await r.kernel.groups.add('slicc-guests', { gid: 899 });
    out.moved = await as(
      'root',
      `mkdir -p /var/guests /srv; mv /home/${user} /var/guests/; text=$(< /etc/passwd); echo "\${text//\\/home\\/${user}//var/guests/${user}}" > /etc/passwd; ls -ld /var/guests/${user}; for dir in /home /srv /tmp; do chgrp slicc-guests $dir; done; chmod 0705 /home /srv; chmod 1707 /tmp`
    );
    r.homes = '/var/guests';
    await start();
    await ready('Anna', path);
    await r.port.discard(copy('Anna', path).id, []);
    await until(() => copy('Anna', path).changes.length, 'the change');
    out.shown = shown(copy('Anna', path));
    await asks('Anna');
    await approves('Went on.');
    const results = () =>
      entries()
        .filter(({ kind }) => kind === 'pi.tool-result')
        .map((one) => one.model[0].content.map(({ text }) => text ?? '').join(''));
    out.results = results();
    out.reviews = reviews.map(({ detail }) => detail.tool);
    out.said = JSON.stringify(entries()).includes(
      `a user of the guest's own, in /var/guests/${user}`
    );
    const { id, changes } = copy('Anna', path);
    out.accepted = await r.port.accept(
      id,
      changes.map(({ path, handle }) => ({ path, handle }))
    );
    out.own = await as('cone', 'cat ~/site/a.txt');
    await r.seat('Ben');
    await asks('Ben');
    await approves('Started.');
    const ben = await userOf('Ben');
    out.ben = [results().at(-1), await as('root', `cat /var/guests/${ben}/hello.txt; ls /home`)];
    await r.port.takeBack(id);
    await until(async () => {
      out.after = await as('root', `ls /var/guests/${user}`);
      return out.after === 'made.txt';
    }, 'the end of the copy');
    await stop();
    return { ...out, user, name: ben };
  });
  const home = `/var/guests/${seen.user}`;
  assert.equal(seen.moved.split(' ')[0], 'drwx------');
  assert.deepEqual(seen.shown, [['a.txt', 'modified', null, true]]);
  assert.deepEqual(seen.results, [`${home}\nchanged\n`, 'changed\n', 'private\n']);
  assert.deepEqual(seen.reviews, ['bash', 'read', 'read']);
  assert.ok(seen.said);
  assert.deepEqual(seen.accepted, { failed: [] });
  assert.equal(seen.own, 'changed');
  assert.match(seen.ben[0], new RegExp(`^/var/guests/${seen.name}\\n$`));
  assert.equal(seen.ben[1], 'hello\ncone');
});

test("a guest's programs are counted also while their request makes one call after the other, faster than SLICC counts", async (t) => {
  const page = await chrome.page(t);
  const calls = 15;
  await boot(page, {
    guests: ['Anna'],
    steps: [
      ...Array.from({ length: calls }, (_, at) => ({
        tool: { name: 'bash', args: { command: `echo call ${at}; sleep 0.3` } },
      })),
      { answer: 'Went on.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, 'programs that multiply', async () => {
    const { until, local, model } = r;
    const entries = () => local.views.value.cone?.entries ?? [];
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Work.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    const decided = new Set();
    await until(async () => {
      for (const { id, state } of local.approvals.value) {
        if (state !== 'pending' || decided.has(id)) continue;
        decided.add(id);
        if (decided.size === 2) await r.multiply('Anna');
        await model.approvals.decide(id, 'once');
      }
      return JSON.stringify(entries()).includes('Went on.');
    }, 'the end');
    await until(() => !r.more.size, 'the end of the programs');
    const results = entries()
      .filter(({ kind }) => kind === 'pi.tool-result')
      .map((one) => JSON.stringify(one.model));
    await r.stop();
    return { results };
  });
  assert.equal(seen.results.length, calls);
  assert.equal(
    seen.results.filter((text) => /More than 64 programs of this guest were running/.test(text))
      .length,
    1
  );
  assert.match(seen.results.at(-1), new RegExp(`call ${calls - 1}`));
});

test("when the guest's storage is full, copying stops for good instead of trying again: what is there stays, the owner reads how much is missing and what they can do, and can take the copy back", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir ~/site; cd ~/site; for i in {100..249}; do echo $i > $i.txt; done; truncate -s 3000000 240.txt',
  });
  const seen = await staged(page, 'a full storage', async () => {
    const { port, as, give, userOf, until, copy } = r;
    const path = '/home/cone/site';
    const out = {};
    let tries = 0;
    r.full = (_at, bytes) => bytes.length > 2_000_000 && ++tries > 0;
    await give('Anna', path);
    await until(() => copy('Anna', path)?.state === 'failed', 'the end of copying');
    out.copy = copy('Anna', path);
    const user = await userOf('Anna');
    out.files = await as(user, 'ls ~/site | wc -l; ls -d ~/.slicc*');
    await as(user, 'rm ~/site/100.txt');
    await port.discard(out.copy.id, []);
    out.deleted = [
      copy('Anna', path).changes.find((one) => one.path === '100.txt'),
      await port.look(out.copy.id, '100.txt'),
    ].map((one) => 'handle' in one);
    out.tries = tries;
    await port.takeBack(out.copy.id);
    await until(() => copy('Anna', path)?.state === 'kept', 'the copy taken back');
    await until(() => copy('Anna', path)?.changes.length, 'what is kept');
    out.left = await as(user, 'ls ~');
    out.owners = await as('cone', 'ls ~/site | wc -l');
    await r.stop();
    return out;
  });
  assert.match(
    seen.copy.note,
    /storage is full, so copying stopped: 3 MB more are needed\. Take back another copy/
  );
  assert.equal(seen.files.split('\n')[0], '100');
  assert.match(seen.files, /No such file/);
  assert.equal(seen.tries, 1);
  assert.deepEqual(seen.deleted, [false, false]);
  assert.equal(seen.left, '');
  assert.equal(seen.owners, '150');
});

test("a file or folder of the guest's that can't be read for a moment is never taken for one that isn't there: nothing is removed until everything that changed is kept, also when a file changes at the last moment", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    now: Date.UTC(2030, 0, 1),
    guests: ['Anna', 'Ben'],
    owner: 'mkdir -p ~/site/docs; cd ~/site; for f in a b docs/c docs/d; do echo $f > $f.md; done',
  });
  const seen = await staged(page, 'files that cannot be read once', async () => {
    const { port, as, give, ready, userOf, until, copy, shown, local } = r;
    const clock = new BroadcastChannel('slicc-test-clock');
    const path = '/home/cone/site';
    const out = {};
    const ids = {};
    const users = {};
    let at = r.now;
    const later = () => {
      at += 600_000;
      clock.postMessage({ now: at });
    };
    for (const label of ['Anna', 'Ben']) {
      users[label] = await userOf(label);
      await give(label, path);
      ids[label] = (await ready(label, path)).id;
      await as(
        users[label],
        'cd ~/site; echo x >> a.md; echo x >> docs/c.md; echo new > docs/e.md'
      );
    }
    const once = async (label, wanted, code, change) => {
      const site = `/var/lib/slicc/agent/copies/${ids[label]}.taken`;
      let hit = false;
      r.broken = (method, at) => {
        if (hit || !wanted(method, at, site)) return undefined;
        hit = true;
        return code;
      };
      await change();
      await until(() => hit, `the error for ${label}`);
      return site;
    };
    const site = await once(
      'Anna',
      (method, at, site) => method === 'readdir' && at === `${site}/docs`,
      'EIO',
      () => port.takeBack(ids.Anna)
    );
    await until(() => /can't be read/.test(copy('Anna', path)?.note), 'the reason');
    out.waiting = [copy('Anna', path).state, copy('Anna', path).changes];
    out.there = await as('root', `cd ${site}; ls . docs`);
    let writes = 0;
    r.broken = (method, at) => {
      if (method === 'readFile' && at === `${site}/docs/c.md`) return 'EIO';
      if (method === 'rename' && at === `${site}/a.md`) writes += 1;
      return undefined;
    };
    later();
    await until(() => copy('Anna', path)?.changes.length === 3, "what is kept of Anna's");
    r.broken = undefined;
    out.anna = shown(copy('Anna', path));
    out.gone = await as('root', `ls ${site}`);
    out.writes = writes;
    out.accepted = await port.accept(ids.Anna, [
      {
        path: 'docs/c.md',
        handle: copy('Anna', path).changes.find((one) => one.path === 'docs/c.md').handle,
      },
    ]);
    const other = `/home/${users.Ben}/site`;
    let walks = 0;
    r.broken = (method, at) => {
      if (method !== 'readdir' || at !== other || ++walks !== 2) return undefined;
      return as('root', `echo late > ${other}/b.md; chown ${users.Ben} ${other}/b.md`).then(
        () => undefined
      );
    };
    await local.control.guestRevoke('seat-Ben', BACKGROUND_CONTEXT);
    await until(() => /changed meanwhile/.test(copy('Ben', path)?.note), 'the second look');
    out.still = await as('root', `ls ${other}`);
    later();
    await until(() => copy('Ben', path)?.changes.length === 3, "what is kept of Ben's");
    out.ben = shown(copy('Ben', path)).map(([name]) => name);
    out.last = await as(
      'root',
      `ls ${other}; cd /var/lib/slicc/agent/copies/${ids.Ben}; cat docs/c.md a.md`
    );
    out.owners = await as('cone', 'cd ~/site; cat a.md b.md docs/c.md docs/d.md');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.waiting, ['kept', []]);
  assert.equal(seen.there, '.:\na.md\nb.md\ndocs\n\ndocs:\nc.md\nd.md\ne.md');
  assert.deepEqual(seen.anna, [
    ['a.md', 'modified', null, true],
    ['docs/c.md', 'modified', null, true],
    ['docs/e.md', 'added', null, true],
  ]);
  assert.match(seen.gone, /No such file/);
  assert.equal(seen.writes, 1);
  assert.deepEqual(seen.accepted, { failed: [] });
  assert.equal(seen.still, 'b.md\ndocs');
  assert.deepEqual(seen.ben, ['a.md', 'b.md', 'docs/e.md']);
  assert.match(seen.last, /^docs\/c\nx\na\nx\n.*No such file/);
  assert.equal(seen.owners, 'a\nb\ndocs/c\nx\ndocs/d');
});

test("the owner updates a copy with their newer files after seeing which ones: what the guest didn't touch is replaced, what they changed stays with the owner's version beside it, and secrets are asked about again", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir -p ~/site/docs; cd ~/site; for f in plain both mine gone left cut; do echo "$f" > docs/$f.md; done; echo 1 > a.key; echo 1 > b.key; echo same > same.txt',
  });
  const seen = await staged(page, 'the update', async () => {
    const { port, as, give, ready, userOf, until, copy, shown } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    await give('Anna', path, ({ path }) => path === 'a.key');
    const { id } = await ready('Anna', path);
    const out = { none: await port.preview('cone', path, id) };
    await as(
      user,
      'cd ~/site; echo guest >> docs/both.md; echo guest >> docs/mine.md; echo guest >> docs/left.md; rm docs/cut.md; echo guest > new.txt; echo own > docs/both.md.owner; echo guest > made.txt'
    );
    await as(
      'cone',
      'cd ~/site; for f in plain both cut; do echo owner >> docs/$f.md; done; rm docs/gone.md docs/left.md; echo owner > new.txt; printf "#!/bin/bash\\necho runs\\n" > go; chmod +x go; echo 2 > a.key'
    );
    out.preview = await port.preview('cone', path, id);
    out.wrong = await port
      .add('seat-Anna', { preview: out.preview.handle })
      .catch((e) => e.message);
    await port.update(id, { preview: out.preview.handle });
    await until(() => copy('Anna', path)?.state === 'ready', 'the updated copy');
    await until(
      () => copy('Anna', path).changes.some((one) => one.path === 'made.txt'),
      'the list'
    );
    out.files = await as(
      user,
      'cd ~/site; ls . docs; head -9 docs/both.md docs/both.md.owner docs/both.md.owner-2 docs/cut.md.owner docs/plain.md docs/left.md new.txt new.txt.owner a.key; ./go'
    );
    out.list = shown(copy('Anna', path));
    out.after = await port.preview('cone', path, id);
    await as(
      user,
      'cd ~/site; cat docs/both.md.owner-2 > docs/both.md; echo guest >> docs/both.md'
    );
    await port.discard(id, []);
    const row = await until(
      () => copy('Anna', path).changes.find((one) => one.path === 'docs/both.md' && one.handle),
      'the merged file'
    );
    out.done = await port.accept(id, [{ path: 'docs/both.md', handle: row.handle }]);
    out.owners = await as('cone', 'cd ~/site; ls . docs; cat docs/both.md');
    await port.takeBack(id);
    await until(() => copy('Anna', path)?.state === 'kept', 'what is kept');
    await until(() => copy('Anna', path).changes.length, 'the kept list');
    out.kept = shown(copy('Anna', path)).map(([name]) => name);
    await r.stop();
    return out;
  });
  assert.deepEqual(
    [seen.none.newer, seen.none.files, seen.none.handle, leftOf(seen.none)],
    [[], 0, seen.none.handle, [['b.key', 'secret', 'name', true]]]
  );
  assert.deepEqual(
    seen.preview.newer.map(({ path, status }) => [path, status]),
    [
      ['docs/both.md', 'modified'],
      ['docs/cut.md', 'modified'],
      ['docs/gone.md', 'deleted'],
      ['docs/left.md', 'deleted'],
      ['docs/plain.md', 'modified'],
      ['go', 'added'],
      ['new.txt', 'added'],
    ]
  );
  assert.equal(seen.preview.files, 5);
  assert.deepEqual(leftOf(seen.preview), [
    ['a.key', 'secret', 'name', true],
    ['b.key', 'secret', 'name', true],
  ]);
  assert.match(seen.wrong, /too old/);
  assert.equal(
    seen.files,
    [
      '.:',
      'a.key',
      'docs',
      'go',
      'made.txt',
      'new.txt',
      'new.txt.owner',
      'same.txt',
      '',
      'docs:',
      'both.md',
      'both.md.owner',
      'both.md.owner-2',
      'cut.md.owner',
      'left.md',
      'mine.md',
      'plain.md',
      '==> docs/both.md <==\nboth\nguest\n',
      '==> docs/both.md.owner <==\nown\n',
      '==> docs/both.md.owner-2 <==\nboth\nowner\n',
      '==> docs/cut.md.owner <==\ncut\nowner\n',
      '==> docs/plain.md <==\nplain\nowner\n',
      '==> docs/left.md <==\nleft\nguest\n',
      '==> new.txt <==\nguest\n',
      '==> new.txt.owner <==\nowner\n',
      '==> a.key <==\n1',
      'runs',
    ].join('\n')
  );
  assert.deepEqual(seen.list, [
    ['docs/both.md', 'modified', 'owner-changed', false],
    ['docs/both.md.owner', 'added', null, true],
    ['docs/left.md', 'added', 'owner-changed', false],
    ['docs/mine.md', 'modified', null, true],
    ['made.txt', 'added', null, true],
    ['new.txt', 'modified', 'owner-changed', false],
    ['docs/cut.md', 'deleted', 'owner-changed', false],
  ]);
  assert.deepEqual([seen.after.newer, seen.done], [[], { failed: [] }]);
  assert.equal(
    seen.owners,
    '.:\na.key\nb.key\ndocs\ngo\nnew.txt\nsame.txt\n\ndocs:\nboth.md\ncut.md\nmine.md\nplain.md\nboth\nowner\nguest'
  );
  assert.ok(!seen.kept.some((name) => /new\.txt\.owner|both\.md\.owner-2/.test(name)), seen.kept);
});

test("an update that SLICC's end interrupts goes on at the next start; until it is done the list stays, nothing can be accepted, and the copy can't be taken back", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for i in {100..349}; do echo "$i" > $i.txt; done',
  });
  const seen = await staged(page, 'the update in two parts', async () => {
    const { port, as, give, ready, userOf, until, copy, linked, stop, start } = r;
    const path = '/mnt/device/linked/site';
    const user = await userOf('Anna');
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(user, 'cd ~/site; echo guest > 120.txt; echo guest > 300.txt');
    await as('cone', `cd ${path}; for f in *; do echo new >> $f; done`);
    await port.discard(id, []);
    await until(() => copy('Anna', path).changes.length === 2, 'the changes');
    const { handle } = await port.preview('cone', path, id);
    const old = copy('Anna', path).changes[0].handle;
    const held = linked.hold('250.txt');
    await port.update(id, { preview: handle });
    await held.reached;
    await until(() => copy('Anna', path).progress?.done === 100, 'the first 100');
    const out = { middle: copy('Anna', path) };
    out.back = await port.takeBack(id).catch((error) => error.message);
    out.accepted = await port
      .accept(id, [{ path: '120.txt', handle: old }])
      .catch((error) => error.message);
    out.looked = await port.look(id, '120.txt').catch((error) => error.message);
    await stop();
    held.go();
    await start();
    out.end = await ready('Anna', path);
    out.files = await as(
      user,
      'cd ~/site; ls | wc -l; cat 120.txt 120.txt.owner 300.txt 300.txt.owner 101.txt 349.txt; ls -d ~/.slicc*'
    );
    out.stored = await as('root', 'ls /var/lib/slicc/agent/copies');
    await r.stop();
    return { ...out, id };
  });
  const { state, progress, changes } = seen.middle;
  assert.deepEqual([state, progress], ['updating', { done: 100, total: 250 }]);
  assert.deepEqual(
    changes.map(({ path, handle }) => [path, handle]),
    [
      ['120.txt', undefined],
      ['300.txt', undefined],
    ]
  );
  assert.match(seen.back, /is being updated/);
  assert.match(seen.accepted, /is being updated/);
  assert.match(seen.looked, /is being updated/);
  assert.equal(seen.end.note, undefined);
  const lines = seen.files.split('\n');
  assert.deepEqual(lines.slice(0, -1), [
    '252',
    ...['guest', '120', 'new', 'guest', '300', 'new', '101', 'new', '349', 'new'],
  ]);
  assert.match(lines.at(-1), /No such file/);
  assert.equal(seen.stored, `${seen.id}.json`);
});

test("when the guest's storage is full during an update, what was updated stays usable and the owner can go on later; a guest's run reads that its file wasn't written and what helps", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    now: Date.UTC(2030, 0, 1),
    guests: ['Anna'],
    steps: [
      { tool: { name: 'write', args: { path: 'big.txt', content: 'no room' } } },
      { answer: 'Tried.' },
    ],
    owner:
      'mkdir ~/site; cd ~/site; for i in {100..249}; do echo $i > $i.txt; done; echo x > gone.txt',
  });
  const seen = await staged(page, 'an update without room', async () => {
    const { port, as, give, ready, userOf, until, copy, local, model, shown } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    const out = {};
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    r.full = (at, bytes) => bytes.length > 2_000_000 || at.endsWith('/big.txt');
    await as(user, 'echo guest > ~/site/120.txt');
    await as(
      'cone',
      'cd ~/site; for f in *; do echo new >> $f; done; rm gone.txt; truncate -s 3000000 240.txt'
    );
    const first = await port.preview('cone', path, id);
    await port.update(id, { preview: first.handle });
    await until(() => copy('Anna', path)?.state === 'ready' && copy('Anna', path).note, 'the stop');
    await until(() => copy('Anna', path).changes.length, 'the list');
    out.note = copy('Anna', path).note;
    out.changes = shown(copy('Anna', path));
    out.files = await as(
      user,
      'cd ~/site; cat 100.txt 120.txt 249.txt; ls gone.txt; ls -d ~/.slicc*'
    );
    const second = await port.preview('cone', path, id);
    out.newer = second.newer.map((one) => one.path);
    r.full = null;
    r.broken = (method, at) =>
      method === 'readFile' && at === `/home/${user}/site/249.txt` ? 'EIO' : undefined;
    await port.update(id, { preview: second.handle });
    await until(() => /can't be read right now/.test(copy('Anna', path)?.note), 'the reason');
    out.waiting = [
      copy('Anna', path).state,
      await as(user, 'ls ~/site | while read f; do case $f in *.owner*) echo $f;; esac; done'),
    ];
    r.broken = undefined;
    new BroadcastChannel('slicc-test-clock').postMessage({ now: r.now + 600_000 });
    await until(
      () => copy('Anna', path)?.state === 'ready' && !copy('Anna', path).note,
      'the rest'
    );
    out.rest = await as(user, 'cd ~/site; stat -c %s 240.txt; cat 249.txt');
    out.after = (await port.preview('cone', path, id)).newer;
    r.full = (at, bytes) => bytes.length > 2_000_000 || at.endsWith('/big.txt');
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Write it.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    const item = await until(
      () => local.approvals.value.find(({ state }) => state === 'pending'),
      'the review'
    );
    await model.approvals.decide(item.id, 'once');
    out.said = await until(() => {
      const found = local.views.value.cone.entries.find(({ kind }) => kind === 'pi.tool-result');
      return found && JSON.stringify(found.model);
    }, 'what the tool says');
    await r.stop();
    return out;
  });
  assert.match(
    seen.note,
    /storage is full, so updating stopped: 3 MB more are needed\. Take back another copy of this guest, then update/
  );
  assert.deepEqual(seen.changes, [['120.txt', 'modified', 'owner-changed', false]]);
  assert.deepEqual(seen.files.split('\n').slice(0, 4), ['100', 'new', 'guest', '249']);
  assert.equal(seen.files.split('\n').filter((line) => line.includes('No such file')).length, 2);
  assert.deepEqual(
    [seen.newer.length, seen.newer[0], seen.newer.at(-1)],
    [50, '200.txt', '249.txt']
  );
  assert.deepEqual(seen.waiting, ['updating', '120.txt.owner']);
  assert.equal(seen.rest, '3000000\n249\nnew');
  assert.deepEqual(seen.after, []);
  assert.match(seen.said, /storage is full, so nothing was written/);
});

test("when the browser's own storage is full, copying, updating and accepting stop and say that it isn't the guest's; every file that is there is complete, also after a restart, and it works again once there is room", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    now: Date.UTC(2030, 0, 1),
    guests: ['Anna'],
    owner:
      'mkdir ~/site; cd ~/site; for i in {100..199}; do echo $i > $i.txt; done; for i in 1 2 3; do head -c 3000000 /dev/zero | tr "\\0" $i > z$i.txt; done',
  });
  const { usage, origin } = await staged(page, 'the usage', async () => ({
    usage: (await navigator.storage.estimate()).usage,
    origin: location.origin,
  }));
  const room = (quotaSize) =>
    page.send('Storage.overrideQuotaForOrigin', { origin, ...(quotaSize ? { quotaSize } : {}) });
  await room(usage + 5_000_000);
  const copied = await staged(page, 'a copy without room', async () => {
    const { give, userOf, until, copy, as, stop, start } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    const files = () =>
      as('root', `cd /home/${user}/site; ls | wc -l; cat * | wc -c; ls -d ../.slicc*`);
    await give('Anna', path);
    await until(() => copy('Anna', path)?.state === 'failed', 'the end of copying');
    const out = { note: copy('Anna', path).note, files: await files() };
    new BroadcastChannel('slicc-test-clock').postMessage({ now: r.now + 600_000 });
    await stop();
    await start();
    await until(() => copy('Anna', path)?.state === 'failed', 'the copy after the restart');
    out.after = await files();
    return out;
  });
  await room();
  await staged(page, 'the copy with room', async () => {
    const { give, ready, until, copy } = r;
    const path = '/home/cone/site';
    await r.port.takeBack(copy('Anna', path).id);
    await until(() => !copy('Anna', path), 'the end of the first copy');
    await give('Anna', path);
    await ready('Anna', path);
  });
  const now = await staged(page, 'the usage', async () => {
    const { as, userOf, copy } = r;
    const path = '/home/cone/site';
    await as(await userOf('Anna'), 'cd ~/site; head -c 2500000 z1.txt > 100.txt');
    await as('cone', 'cd ~/site; echo new >> 101.txt; echo new >> z2.txt; echo new >> z3.txt');
    await r.port.discard(copy('Anna', path).id, []);
    return (await navigator.storage.estimate()).usage;
  });
  await room(now + 1_500_000);
  const full = await staged(page, 'an update and accepting without room', async () => {
    const { as, userOf, until, copy } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    const { id } = copy('Anna', path);
    const { handle: own } = await r.port.look(id, '100.txt');
    const { failed } = await r.port.accept(id, [{ path: '100.txt', handle: own }]);
    const out = {
      accepted: failed,
      own: await as('cone', 'cat ~/site/100.txt; ls -A ~/site | wc -l'),
    };
    const { handle } = await r.port.preview('cone', path, id);
    await r.port.update(id, { preview: handle });
    await until(() => copy('Anna', path)?.state === 'ready', 'the end of the update');
    out.note = copy('Anna', path).note;
    out.sizes = await as(
      'root',
      `cd /home/${user}/site; stat -c %s z2.txt z3.txt; ls -d ../.slicc*`
    );
    return out;
  });
  await room();
  const last = await staged(page, 'with room again', async () => {
    const { as, userOf, ready, copy } = r;
    const path = '/home/cone/site';
    const { id } = copy('Anna', path);
    const { handle } = await r.port.preview('cone', path, id);
    await r.port.update(id, { preview: handle });
    const { note } = await ready('Anna', path);
    const out = [
      note ?? null,
      await as(await userOf('Anna'), 'cd ~/site; tail -c 4 z2.txt z3.txt'),
    ];
    await r.stop();
    return out;
  });
  assert.match(
    copied.note,
    /^This browser's own storage is full, so copying stopped: 9 MB more are needed\. Make room in it, then take this copy back/
  );
  assert.match(copied.files, /^100\n400\n.*No such file/);
  assert.equal(copied.after, copied.files);
  assert.deepEqual(
    full.accepted.map(({ path }) => path),
    ['100.txt']
  );
  assert.match(full.accepted[0].why, /^This browser's own storage is full/);
  assert.equal(full.own, '100\n103');
  assert.match(
    full.note,
    /^This browser's own storage is full, so updating stopped: .* Make room in it, then update this copy again\.$/
  );
  assert.match(full.sizes, /^3000000\n3000000\n.*No such file/);
  assert.deepEqual(last, [null, '==> z2.txt <==\nnew\n\n==> z3.txt <==\nnew']);
});

test("a copy or an update that doesn't fit into the storage the guest has left is refused before anything is written, and the owner reads how much is missing", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir ~/large ~/small; for i in {1..8}; do truncate -s 1048576 ~/large/$i.bin; done; for i in {1..3}; do truncate -s 1048576 ~/small/$i.bin; done',
  });
  const seen = await staged(page, 'little storage', async () => {
    const { port, as, give, ready, userOf, copy, until } = r;
    const path = '/home/cone/small';
    const user = await userOf('Anna');
    r.limit = 6.5 * 2 ** 20;
    const out = {};
    out.large = await give('Anna', '~/large').catch((error) => error.message);
    out.none = await as(user, 'ls ~');
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    const update = async () => {
      const { handle } = await port.preview('cone', path, id);
      return port.update(id, { preview: handle }).then(
        () => 'started',
        (error) => error.message
      );
    };
    await as('cone', 'truncate -s 5242880 ~/small/1.bin');
    out.update = await update();
    out.state = [copy('Anna', path).state, await as(user, 'stat -c %s ~/small/*')];
    await as(
      'cone',
      'cd ~/small; truncate -s 1048576 1.bin; for f in 1 2; do echo x > $f.bin; truncate -s 1048576 $f.bin; done'
    );
    out.fits = await update();
    await until(() => copy('Anna', path).state === 'ready', 'the update');
    out.after = [(await port.preview('cone', path, id)).newer, copy('Anna', path).note ?? null];
    out.kernel = await as(user, 'head -c 5000000 /dev/zero > ~/own.bin; stat -c %s ~/small/*');
    await r.stop();
    return out;
  });
  assert.match(
    seen.large,
    /^This needs 8 MB, and this guest's storage has room for 6 MB\. Take back another copy of this guest, or pick a smaller folder\.$/
  );
  assert.equal(seen.none, '');
  assert.match(
    seen.update,
    /^This needs 5 MB, .* room for 3 MB\. Take back another copy .* first\.$/
  );
  assert.deepEqual(seen.state, ['ready', '1048576\n1048576\n1048576']);
  assert.equal(seen.fits, 'started');
  assert.deepEqual(seen.after, [[], null]);
  assert.match(seen.kernel, /quota/i);
});

test("when the owner only made a file executable, or not any more, an update brings that and nothing else: it doesn't show up as the guest's change, a text the guest changed gets no older version beside it, and accepting keeps the owner's rights", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir ~/site; cd ~/site; for f in plain off tool both; do echo $f > $f; done; printf "#!/bin/bash\\necho it runs\\n" > go; chmod +x off',
  });
  const seen = await staged(page, 'only the rights', async () => {
    const { port, as, give, ready, userOf, until, copy, shown } = r;
    const path = '/home/cone/site';
    const user = await userOf('Anna');
    const out = {};
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(user, 'cd ~/site; echo guest >> tool; echo guest >> both');
    await as('cone', 'cd ~/site; chmod +x go plain tool both; chmod -x off; echo owner >> both');
    const { handle, newer } = await port.preview('cone', path, id);
    out.newer = newer.map(({ path }) => path);
    await port.update(id, { preview: handle });
    await until(() => copy('Anna', path).state === 'ready', 'the update');
    await port.discard(id, []);
    const changes = () => copy('Anna', path).changes;
    out.list = shown(copy('Anna', path));
    const ordinary = changes().filter((one) => one.handle);
    if (ordinary.length) await port.accept(id, ordinary);
    out.rights = await as('cone', 'cd ~/site; stat -c "%n %a" *');
    out.guests = await as(user, 'cd ~/site; stat -c "%n %a" *; ./go; cat tool');
    await as(user, 'cd ~/site; cat both.owner > both; echo guest >> both');
    await port.discard(id, []);
    out.done = [];
    for (const name of ['tool', 'both']) {
      const looked = await port.look(id, name);
      out.done.push(looked.executable ?? null);
      out.done.push(await port.accept(id, [{ path: name, handle: looked.handle }]));
    }
    out.accepted = await as('cone', 'cd ~/site; stat -c "%n %a" *; cat tool both');
    out.left = [changes(), (await port.preview('cone', path, id)).newer];
    await as('cone', 'echo later >> ~/site/tool; chmod -x ~/site/both');
    out.later = (await port.preview('cone', path, id)).newer.map(({ path }) => path);
    await r.stop();
    return out;
  });
  const rights = ['both 700', 'go 700', 'off 600', 'plain 700', 'tool 700'];
  assert.deepEqual(seen.newer, ['both', 'go', 'off', 'plain', 'tool']);
  assert.deepEqual(seen.rights.split('\n'), rights);
  assert.deepEqual(seen.list, [
    ['both', 'modified', 'owner-changed', false],
    ['tool', 'modified', null, false],
  ]);
  assert.deepEqual(seen.guests.split('\n'), [
    'both 700',
    'both.owner 700',
    ...rights.slice(1),
    'it runs',
    'tool',
    'guest',
  ]);
  assert.deepEqual(seen.done, [null, { failed: [] }, null, { failed: [] }]);
  assert.deepEqual(seen.accepted.split('\n'), [
    ...rights,
    'tool',
    'guest',
    'both',
    'owner',
    'guest',
  ]);
  assert.deepEqual(seen.left, [[], []]);
  assert.deepEqual(seen.later, ['both', 'tool']);
});

test('a linked folder is offered where it is linked, not the folder of the computer around it, and a folder with a linked one inside is refused for a copy and for what comes back', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir -p ~/site ~/work/deep/far; echo x > ~/site/a.txt; echo x > ~/work/b.txt; echo x > /mnt/device/linked/c.txt',
  });
  const seen = await staged(page, 'folders with linked ones inside', async () => {
    const { port, as, give, ready, link, another } = r;
    await link({ folder: another(), source: 'device/far', target: '/home/cone/work/deep/far' });
    await as('cone', 'echo x > ~/work/deep/far/d.txt');
    const out = { shares: port.shares?.(), offered: await port.offered('cone') };
    const paths = ['/mnt/device', '~/work', '/home/cone/work/deep'];
    out.refused = [];
    for (const path of paths) out.refused.push(await port.preview('cone', path));
    out.linked = await port.preview('cone', '/mnt/device/linked');
    out.far = await port.preview('cone', '~/work/deep/far');
    await give('Anna', '~/site');
    await ready('Anna', '/home/cone/site');
    const own = port.list().find(({ path }) => path === null);
    out.placed = await port.place(own.id, '/mnt/device').catch((error) => error.message);
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.offered, [
    '/home/cone/site',
    '/home/cone/work/deep/far',
    '/mnt/device/linked',
  ]);
  for (const { path, refused, handle } of seen.refused) {
    assert.match(refused, /Another folder is linked inside this one/, path);
    assert.equal(handle, undefined, path);
  }
  assert.match(seen.placed, /Another folder is linked inside this one/);
  assert.deepEqual([seen.linked.files, seen.far.files], [1, 1]);
  assert.equal(seen.shares, true);
});

test("a folder that isn't linked right now is never taken for an empty one: the copy keeps every file, nothing is accepted into the place where the folder was, and an update goes on once it is linked again", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    now: Date.UTC(2030, 0, 1),
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for f in a b c d e; do echo $f > $f.txt; done',
  });
  const seen = await staged(page, 'an ejected folder', async () => {
    const { port, as, give, ready, userOf, until, copy, linked, link, eject, stop, start } = r;
    const path = '/mnt/device/linked/site';
    const user = await userOf('Anna');
    const out = {};
    const told = (work) =>
      work.then(
        () => 'done',
        (error) => error.message
      );
    const guests = () => as(user, 'cd ~/site; cat [a-z].txt');
    const under = () => as('root', 'ls -A /mnt/device/linked');
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(user, 'echo Anna >> ~/site/b.txt; echo Anna > ~/site/new.txt; echo own > ~/own.txt');
    const own = () => port.list().find((one) => one.path === null);
    await port.place(own().id, '/mnt/device/linked/from');
    const [{ handle: ownHandle }] = own().changes;
    const ownItems = [{ path: 'own.txt', handle: ownHandle }];
    const items = copy('Anna', path).changes.map(({ path, handle }) => ({ path, handle }));

    await eject();
    out.preview = await port.preview('cone', path, id);
    out.accepted = await port.accept(id, items);
    out.own = [await port.accept(own().id, ownItems), own().note];
    out.looked = await port.look(id, 'b.txt');
    out.listed = copy('Anna', path);
    out.under = await under();
    out.first = await guests();

    await link();
    await as('cone', `rm ${path}/a.txt ${path}/d.txt; echo more >> ${path}/c.txt`);
    const { handle, newer } = await port.preview('cone', path, id);
    out.newer = newer;
    await eject();
    out.update = await told(port.update(id, { preview: handle }));
    out.second = await guests();
    await link();
    await as('cone', `echo back > ${path}/a.txt`);

    const held = linked.hold('c.txt');
    await port.update(id, { preview: handle });
    await held.reached;
    await stop();
    held.go();
    await eject();
    await start();
    await until(() => /isn't linked right now/.test(copy('Anna', path)?.note), 'the reason');
    out.waiting = [copy('Anna', path).state, copy('Anna', path).note];
    out.third = await guests();
    await link();
    new BroadcastChannel('slicc-test-clock').postMessage({ now: r.now + 600_000 });
    await ready('Anna', path);
    out.last = await guests();
    await r.port.discard(id, []);
    const rest = copy('Anna', path).changes.map(({ path, handle }) => ({ path, handle }));
    out.done = await r.port.accept(id, rest);
    out.owners = await as('cone', `cd ${path}; cat *.txt`);
    await r.stop();
    return { ...out, items };
  });
  const why = /^This folder isn't linked right now\. Link it again to go on\.$/;
  assert.deepEqual(
    seen.items.map(({ path, handle }) => [path, typeof handle]),
    [
      ['b.txt', 'string'],
      ['new.txt', 'string'],
    ]
  );
  assert.match(seen.preview.refused, why);
  assert.deepEqual([seen.preview.newer, seen.preview.handle], [undefined, undefined]);
  assert.deepEqual(
    seen.accepted.failed.map(({ path }) => path),
    ['b.txt', 'new.txt']
  );
  for (const one of seen.accepted.failed) assert.match(one.why, why);
  const [{ failed }, note] = seen.own;
  assert.deepEqual(failed, [{ path: 'own.txt', why: note }]);
  assert.match(note, why);
  const { before, after, handle } = seen.looked;
  assert.deepEqual([before, after, handle], [null, 'b\nAnna\n', undefined]);
  assert.match(seen.listed.note, why);
  assert.deepEqual(
    seen.listed.changes.map(({ path, handle }) => [path, handle]),
    [
      ['b.txt', undefined],
      ['new.txt', undefined],
    ]
  );
  assert.equal(seen.under, '');
  const all = 'a\nb\nAnna\nc\nd\ne';
  assert.deepEqual([seen.first, seen.second], [all, all]);
  assert.deepEqual(
    seen.newer.map(({ path, status }) => [path, status]),
    [
      ['a.txt', 'deleted'],
      ['c.txt', 'modified'],
      ['d.txt', 'deleted'],
    ]
  );
  assert.match(seen.update, why);
  assert.equal(seen.waiting[0], 'updating');
  assert.match(seen.waiting[1], why);
  assert.equal(seen.third, 'a\nb\nAnna\nc\ne');
  assert.equal(seen.last, 'a\nb\nAnna\nc\nmore\ne');
  assert.deepEqual(seen.done, { failed: [] });
  assert.equal(seen.owners, 'back\nb\nAnna\nc\nmore\ne\nAnna');
});

test("a file that is back in the owner's linked folder a moment before it would be deleted from the copy or written over stays, although the folder's listing doesn't show it yet", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for f in a b c; do echo $f > $f.txt; done',
  });
  const seen = await staged(page, 'files that come back', async () => {
    const { port, as, give, ready, userOf, copy, link } = r;
    const [path, other] = ['/mnt/device/linked/site', '/mnt/device/other/site'];
    const user = await userOf('Anna');
    await as('root', 'mkdir /mnt/device/other');
    await link({ target: '/mnt/device/other', source: 'device/other' });
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(user, 'echo Anna > ~/site/new.txt');
    await as('cone', `rm ${path}/a.txt`);
    await port.discard(id, []);
    const [{ handle }] = copy('Anna', path).changes;
    const preview = await port.preview('cone', path, id);
    await as('cone', `echo a > ${other}/a.txt; echo mine > ${other}/new.txt`);
    const out = { newer: preview.newer };
    out.accepted = await port.accept(id, [{ path: 'new.txt', handle }]);
    await as('cone', `rm ${path}/a.txt`);
    const next = await port.preview('cone', path, id);
    await as('cone', `echo a > ${other}/a.txt`);
    await port.update(id, { preview: next.handle });
    await ready('Anna', path);
    out.guests = await as(user, 'cd ~/site; ls; cat a.txt');
    out.owners = await as('cone', `cat ${other}/a.txt ${other}/new.txt`);
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.newer, [{ path: 'a.txt', status: 'deleted' }]);
  assert.deepEqual(
    seen.accepted.failed.map(({ path }) => path),
    ['new.txt']
  );
  assert.match(seen.accepted.failed[0].why, /Your file there has changed/);
  assert.equal(seen.owners, 'a\nmine');
  assert.equal(seen.guests.split('\n').at(-1), 'a');
});

test('a whole drive under the same name, which has the same number as any other, is not taken for the one a copy was made from if most files are missing: nothing is updated, deleted or accepted, and the owner reads why and what to do', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    source: 'none',
    from: 0,
    guests: ['Anna', 'Ben'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for f in a b c d e; do echo $f > $f.txt; done',
  });
  const seen = await staged(page, 'another folder of the same name', async () => {
    const { port, as, give, ready, userOf, until, copy, linked, link, eject, stop, start } = r;
    const path = '/mnt/device/linked/site';
    const user = await userOf('Anna');
    const out = {};
    const told = (work) =>
      work.then(
        () => 'done',
        (error) => error.message
      );
    const guests = () => as(user, 'cd ~/site; cat [a-z].txt');
    const swap = async (more) => {
      await eject();
      await link(more);
    };
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(user, 'echo Anna > ~/site/new.txt');
    await as('cone', `rm ${path}/a.txt; echo more >> ${path}/c.txt`);
    await port.discard(id, []);
    const items = copy('Anna', path).changes.map(({ path, handle }) => ({ path, handle }));
    const { handle } = await port.preview('cone', path, id);

    const other = r.another(0);
    await swap({ folder: other });
    await as('cone', `mkdir ${path}; cd ${path}; echo other > c.txt; echo other > own.txt`);
    out.preview = await port.preview('cone', path, id);
    out.update = await told(port.update(id, { preview: handle }));
    out.accepted = await port.accept(id, items);
    out.listed = copy('Anna', path);
    out.guests = await guests();
    out.other = await as('cone', `cd ${path}; ls; cat *`);

    await swap();
    const held = linked.hold('c.txt');
    await port.update(id, { preview: handle });
    await held.reached;
    await stop();
    held.go();
    await swap({ folder: other });
    await start();
    await until(() => /takes it for another folder/.test(copy('Anna', path)?.note), 'the reason');
    out.waiting = copy('Anna', path).state;
    out.after = await guests();
    await r.port.takeBack(id);
    await until(() => copy('Anna', path)?.state === 'kept' && copy('Anna', path).note, 'the end');
    await until(
      () => copy('Anna', path).changes.length && /^Only/.test(copy('Anna', path).note),
      'what is kept'
    );
    out.kept = copy('Anna', path);
    out.look = await r.port.look(id, 'new.txt');
    await r.stop();
    return { ...out, items };
  });
  const few =
    'Only 1 of 5 files of this copy are in the folder now, so SLICC takes it for another folder. Take the copy back, then share the folder again.';
  assert.equal(seen.preview.refused, few);
  assert.equal(seen.preview.handle, undefined);
  assert.equal(seen.update, few);
  assert.deepEqual(
    seen.items.map(({ path, handle }) => [path, typeof handle]),
    [['new.txt', 'string']]
  );
  assert.deepEqual(seen.accepted, { failed: [{ path: 'new.txt', why: few }] });
  assert.equal(seen.listed.note, few);
  assert.equal(seen.guests, 'a\nb\nc\nd\ne');
  assert.equal(seen.other, 'c.txt\nown.txt\nother\nother');
  assert.equal(seen.waiting, 'updating');
  assert.equal(seen.after, 'b\nc\nd\ne');
  assert.deepEqual([seen.look.after, seen.look.handle], ['Anna\n', undefined]);
  assert.match(
    seen.kept.note,
    /^Only 1 of 4 files .* Changes can only go into the folder this copy was made from\.$/
  );
  assert.deepEqual(
    seen.kept.changes.map(({ path, handle }) => [path, handle]),
    [['new.txt', undefined]]
  );
});

test("another folder that is linked under the same name and from the same source is noticed: the guest gets nothing of it, nothing goes into it, and the owner's own folder goes on however much they changed or restored it", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for f in a b c d; do echo $f > $f.txt; done',
  });
  const seen = await staged(page, 'a folder of the same source', async () => {
    const { port, as, give, ready, userOf, until, copy, link, eject } = r;
    const path = '/mnt/device/linked/site';
    const user = await userOf('Anna');
    const out = { refused: [], same: [] };
    const told = (work) =>
      work.then(
        () => 'done',
        (error) => error.message
      );
    const items = () => copy('Anna', path).changes.map(({ path, handle }) => ({ path, handle }));
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(user, 'echo Anna > ~/site/new.txt; echo Anna > ~/site/a.txt');
    await as('cone', `echo newer > ${path}/b.txt`);
    await port.discard(id, []);
    const [first, second] = items();
    const { handle } = await port.preview('cone', path, id);
    for (const texts of [
      'for f in a b c d; do echo other > $f.txt; done',
      'echo a > a.txt; echo other > b.txt',
      'echo other > d.txt',
    ]) {
      const folder = r.another();
      await eject();
      await link({ folder });
      await as('cone', `mkdir ${path}; cd ${path}; ${texts}`);
      const before = await as('cone', `cd ${path}; cat *`);
      out.refused.push((await port.preview('cone', path, id)).refused);
      out.refused.push(await told(port.update(id, { preview: handle })));
      for (const one of [first, second])
        out.refused.push((await port.accept(id, [one])).failed[0]?.why);
      out.same.push(before === (await as('cone', `cd ${path}; cat *`)));
    }
    out.guests = await as(user, 'cd ~/site; cat *.txt');

    await eject();
    await link();
    await as('cone', `cd ${path}; rm c.txt d.txt; echo mine > b.txt`);
    out.own = (await port.preview('cone', path, id)).newer?.map(({ path }) => path);
    await eject();
    await link({ folder: r.another() });
    await as('cone', `mkdir ${path}; cd ${path}; for f in a b c; do echo $f > $f.txt; done`);
    out.restored = (await port.preview('cone', path, id)).newer?.map(({ path }) => path);
    await port.discard(id, []);
    await until(() => items().every(({ handle }) => handle), 'the handles');
    out.done = await port.accept(id, items());
    out.owners = await as('cone', `cd ${path}; cat *.txt`);
    await r.stop();
    return out;
  });
  const why =
    "A folder was linked here since, and SLICC can't tell whether it's the same one. Take the copy back, then share the folder again.";
  assert.deepEqual(seen.refused, Array(12).fill(why));
  assert.deepEqual(seen.same, [true, true, true]);
  assert.equal(seen.guests, 'Anna\nb\nc\nd\nAnna');
  assert.deepEqual(seen.own, ['b.txt', 'c.txt', 'd.txt']);
  assert.deepEqual(seen.restored, ['d.txt']);
  assert.deepEqual(seen.done, { failed: [] });
  assert.equal(seen.owners, 'Anna\nb\nc\nAnna');
});

test("when a folder with the same file names but other content is linked in the place of the owner's, a copy or an update that wasn't done ends with that reason, what is there stays usable, and nothing goes into the folder", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    source: 'fsa:first',
    guests: ['Anna', 'Ben'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for i in {100..349}; do echo $i > $i.txt; done',
  });
  const seen = await staged(page, 'a folder linked again', async () => {
    const { as, give, ready, userOf, until, copy, linked, link, eject, stop, start } = r;
    const path = '/mnt/device/linked/site';
    const [anna, ben] = [await userOf('Anna'), await userOf('Ben')];
    const out = {};
    const again = async (work, source) => {
      const held = linked.hold('250.txt');
      await work();
      await held.reached;
      await stop();
      held.go();
      await eject();
      await link({ source, folder: other });
      await as(
        'cone',
        `mkdir -p ${path}; cd ${path}; for i in {100..349}; do echo other $i > $i.txt; done`
      );
      await start();
    };
    const other = r.another();
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as(anna, 'cd ~/site; echo Anna > 101.txt; echo Anna > 300.txt');
    await as('cone', `cd ${path}; rm 100.txt; for i in {101..349}; do echo new >> $i.txt; done`);
    const { handle } = await r.port.preview('cone', path, id);
    await again(() => r.port.update(id, { preview: handle }), 'fsa:second');
    await until(
      () => copy('Anna', path)?.state === 'ready' && copy('Anna', path).changes.length,
      'the end'
    );
    out.updated = copy('Anna', path);
    out.preview = (await r.port.preview('cone', path, id)).refused;
    out.look = await r.port.look(id, '101.txt');
    out.anna = await as(
      anna,
      'cd ~/site; ls | wc -l; cat 101.txt 101.txt.owner 102.txt 300.txt 349.txt; ls -d ~/.slicc* 100.txt'
    );
    await eject();
    await link({ source: 'fsa:empty', folder: r.another() });
    await as('cone', `mkdir ${path}`);
    out.empty = (await r.port.preview('cone', path, id)).refused;
    await eject();
    await link({ source: 'fsa:first' });
    const seen = await r.port.preview('cone', path);
    await again(() => r.port.add('seat-Ben', { preview: seen.handle }), 'fsa:third');
    await until(() => copy('Ben', path)?.state === 'failed', 'the end of copying');
    out.copied = copy('Ben', path);
    out.ben = await as(ben, 'ls ~/site | wc -l; cat ~/site/101.txt; ls -d ~/.slicc*');
    await r.stop();
    return out;
  });
  const why =
    "A folder was linked here since, and SLICC can't tell whether it's the same one. Take the copy back, then share the folder again.";
  assert.deepEqual([seen.updated.note, seen.preview, seen.copied.note], [why, why, why]);
  assert.equal(seen.empty, why);
  assert.deepEqual([seen.look.after, seen.look.handle], ['Anna\n', undefined]);
  assert.deepEqual(
    seen.updated.changes.map(({ path, status, handle }) => [path, status, handle]),
    [
      ['101.txt', 'modified', undefined],
      ['300.txt', 'modified', undefined],
    ]
  );
  const [count, ...lines] = seen.anna.split('\n');
  assert.equal(count, '250');
  assert.deepEqual(lines.slice(0, 7), ['Anna', '101', 'new', '102', 'new', 'Anna', '349']);
  assert.equal(lines.slice(7).filter((line) => line.includes('No such file')).length, 2);
  assert.match(seen.ben, /^100\n101\nnew\n.*No such file/);
});

test("a folder that was ejected and picked again is recognised by its files, once: the update and the copy that weren't done go on, and the owner takes the guest's changes over", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    source: 'fsa:first',
    guests: ['Anna', 'Ben'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for i in {100..349}; do echo $i > $i.txt; done',
  });
  const seen = await staged(page, 'a folder picked again', async () => {
    const { as, give, ready, userOf, until, linked, link, eject, stop, start } = r;
    const path = '/mnt/device/linked/site';
    const [anna, ben] = [await userOf('Anna'), await userOf('Ben')];
    const out = {};
    const again = async (work, source) => {
      const held = linked.hold('250.txt');
      await work();
      await held.reached;
      await stop();
      held.go();
      await eject();
      await link({ source });
      await start();
    };
    const items = (id) =>
      (r.port.list().find((one) => one.id === id)?.changes ?? []).flatMap(({ path, handle }) =>
        handle ? [{ path, handle }] : []
      );
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    await as('cone', `cd ${path}; rm 100.txt; for i in {101..349}; do echo new >> $i.txt; done`);
    const { handle } = await r.port.preview('cone', path, id);
    await again(() => r.port.update(id, { preview: handle }), 'fsa:second');
    out.updated = (await ready('Anna', path)).note;
    out.anna = await as(anna, 'cd ~/site; ls | wc -l; cat 101.txt 349.txt');

    const preview = await r.port.preview('cone', path);
    await again(() => r.port.add('seat-Ben', { preview: preview.handle }), 'fsa:third');
    out.copied = (await ready('Ben', path)).note;
    out.ben = await as(ben, 'ls ~/site | wc -l');

    await as(anna, 'cd ~/site; for i in {101..240}; do echo Anna > $i.txt; done; rm 349.txt');
    await r.port.discard(id, []);
    await until(() => items(id).length === 141, 'the changes');
    const [last, ...first] = items(id).reverse();
    out.accepted = [await r.port.accept(id, first), last.path, await r.port.accept(id, [last])];
    await eject();
    await link({ source: 'fsa:fourth' });
    await as(anna, 'echo later > ~/site/300.txt');
    let reads = 0;
    r.broken = (method, at) => {
      if (method === 'readFile' && at.startsWith(path)) reads += 1;
    };
    await r.port.discard(id, []);
    await until(() => items(id).length === 1, 'the folder known again');
    out.reads = reads;
    for (let i = 0; i < 3; i++) await r.port.discard(id, []);
    out.more = reads - out.reads;
    out.last = await r.port.accept(id, items(id));
    out.owners = await as('cone', `cd ${path}; ls | wc -l; cat 101.txt 300.txt`);
    await r.stop();
    return out;
  });
  assert.deepEqual([seen.updated, seen.copied], [undefined, undefined]);
  assert.equal(seen.anna, '249\n101\nnew\n349\nnew');
  assert.equal(seen.ben, '249');
  assert.deepEqual(seen.accepted, [{ failed: [] }, '349.txt', { failed: [] }]);
  assert.ok(seen.reads >= 124, String(seen.reads));
  assert.ok(seen.more < 10, String(seen.more));
  assert.deepEqual(seen.last, { failed: [] });
  assert.equal(seen.owners, '248\nAnna\nlater');
});

test('a small folder that was linked again is recognised only if more than half of its files have the same content, and empty ones do not count', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    source: 'fsa:first',
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for f in a b c; do echo $f > $f.txt; done; for i in 1 2 3 4; do : > empty$i; done',
  });
  const seen = await staged(page, 'small folders', async () => {
    const { port, as, give, ready, link, eject } = r;
    const path = '/mnt/device/linked/site';
    await give('Anna', path);
    const { id } = await ready('Anna', path);
    const told = async (more, change) => {
      await eject();
      await link(more);
      await as('cone', `mkdir -p ${path}; cd ${path}; ${change}`);
      const { refused, newer } = await port.preview('cone', path, id);
      return refused ?? newer.map(({ path }) => path);
    };
    const files = (texts) => `for i in 1 2 3 4; do : > empty$i; done; ${texts}`;
    const out = [
      await told(
        { source: 'fsa:other', folder: r.another() },
        files('echo a > a.txt; echo x > b.txt; echo x > c.txt')
      ),
      await told({ source: 'fsa:second' }, 'echo new > c.txt'),
      await told({ source: 'fsa:third' }, 'echo new > b.txt'),
    ];
    await r.stop();
    return out;
  });
  const [other, one, most] = seen;
  assert.match(other, /can't tell whether it's the same one\. Take the copy back, then share/);
  assert.deepEqual(one, ['c.txt']);
  assert.match(most, /can't tell whether it's the same one\. Take the copy back, then share/);
});

for (const [where, path] of [
  ['the home folder', '/home/cone/site'],
  ['a linked folder', '/mnt/device/linked/site'],
])
  test(`when the owner moves most files of a folder in ${where} into another one inside it, updating and accepting go on, also after the copy was taken back`, async (t) => {
    const page = await chrome.page(t);
    await boot(page, {
      guests: ['Anna'],
      owner: `mkdir ${path}; cd ${path}; for f in a b c d e; do echo $f > $f.txt; done`,
    });
    const seen = await staged(
      page,
      'a folder in a new order',
      async ({ path }) => {
        const { port, as, give, ready, userOf, until, copy } = r;
        const user = await userOf('Anna');
        const out = {};
        const taken = async (id) => {
          await until(() => copy('Anna', path)?.changes[0]?.handle, 'the change');
          const items = copy('Anna', path).changes.map(({ path, handle }) => ({ path, handle }));
          const { note = null } = copy('Anna', path);
          return [note, items.map(({ path }) => path), await port.accept(id, items)];
        };
        await give('Anna', path);
        const { id } = await ready('Anna', path);
        await as(user, 'echo Anna > ~/site/new.txt');
        await as('cone', `cd ${path}; mkdir src; mv a.txt b.txt c.txt d.txt src/`);
        await port.discard(id, []);
        out.first = await taken(id);
        let reads = 0;
        r.broken = (method, at) => {
          if (method === 'readFile' && at.startsWith(`${path}/src/`)) reads += 1;
        };
        for (let i = 0; i < 3; i++) await port.discard(id, []);
        out.reads = reads;
        const { handle, newer } = await port.preview('cone', path, id);
        out.newer = newer.map(({ path, status }) => [path, status]);
        await port.update(id, { preview: handle });
        await ready('Anna', path);
        out.guests = await as(user, 'cd ~/site; shopt -s globstar; echo **/*.txt');
        await as(user, 'echo late > ~/site/late.txt');
        await as('cone', `cd ${path}; mkdir lib; mv src/* lib/`);
        await port.takeBack(id);
        await until(() => copy('Anna', path)?.state === 'kept', 'the copy taken back');
        out.kept = await taken(id);
        out.owners = await as('cone', `cd ${path}; shopt -s globstar; echo **/*.txt`);
        await r.stop();
        return out;
      },
      { path }
    );
    assert.deepEqual(seen.first, [null, ['new.txt'], { failed: [] }]);
    assert.equal(seen.reads, 0);
    assert.deepEqual(seen.newer, [
      ...['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => [name, 'deleted']),
      ...['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => [`src/${name}`, 'added']),
    ]);
    assert.equal(seen.guests, 'e.txt new.txt src/a.txt src/b.txt src/c.txt src/d.txt');
    assert.deepEqual(seen.kept, [null, ['late.txt'], { failed: [] }]);
    assert.equal(seen.owners, 'e.txt late.txt lib/a.txt lib/b.txt lib/c.txt lib/d.txt new.txt');
  });

test("a copy that stopped because the guest's storage is full is taken back although it stays full, with the files they changed, small and large; while the browser has no room nothing is removed and no empty file is left, and accepting waits for room on the linked computer", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    now: Date.UTC(2030, 0, 1),
    guests: ['Anna'],
    owner:
      'mkdir /mnt/device/linked/site; cd /mnt/device/linked/site; for i in {100..249}; do echo $i > $i.txt; done; echo x > 101.run',
  });
  const seen = await staged(page, 'a full storage of the guest', async () => {
    const { port, as, userOf, until, copy, kernel, linked } = r;
    const path = '/mnt/device/linked/site';
    const user = await userOf('Anna');
    const out = {};
    const { handle } = await port.preview('cone', path);
    const held = linked.hold('249.txt');
    await port.add('seat-Anna', { preview: handle });
    await held.reached;
    const { id } = copy('Anna', path);
    await as(
      user,
      'cd ~/site; echo Anna > 100.txt; head -c 300000 /dev/zero | tr "\\0" x > 102.txt; head -c 26500000 /dev/zero > big.bin; chmod +x 101.run'
    );
    await kernel.users.setQuota(user, 2 ** 40);
    await kernel.users.setQuota(user, (await kernel.users.quota(user)).used);
    out.full = await as(user, 'echo more > ~/more');
    held.go();
    await until(() => copy('Anna', path)?.state === 'failed', 'the full storage');
    out.failed = copy('Anna', path).note;
    const fill = 'until [ -e ~/stop ]; do echo more >> ~/filled; sleep 0.02; done 2> /dev/null';
    const filling = kernel.run(['bash', '-c', fill], { user });
    const store = `/var/lib/slicc/agent/copies/${id}`;
    out.begun = 0;
    r.broken = async (method, at) => {
      if (method !== 'writeFile' || !at.startsWith(`${store}/`)) return undefined;
      await as('root', `: > ${at}`);
      out.begun += 1;
      return 'ENOSPC';
    };
    await port.takeBack(id);
    await until(() => /browser's own storage/.test(copy('Anna', path)?.note), 'the reason');
    out.there = await as('root', `cd /home/${user}/site; ls | wc -l; cat 100.txt 101.run`);
    out.empty = await as(
      'root',
      `shopt -s globstar dotglob; for at in ${store}/**; do [ ! -f "$at" ] || echo "$at"; done`
    );
    r.broken = undefined;
    new BroadcastChannel('slicc-test-clock').postMessage({ now: r.now + 600_000 });
    await until(() => copy('Anna', path)?.changes.length, 'what is kept');
    out.kept = r.shown(copy('Anna', path));
    out.look = (await port.look(id, '100.txt')).after;
    await as('root', `touch /home/${user}/stop`);
    await filling;
    out.left = await as('root', `cd /home/${user}; ls -d site*; ls site-*`);
    const size = Number(await as('root', `wc -c < /home/${user}/filled`));
    out.used = (await kernel.users.quota(user)).used - size;
    await as('root', `chown ${user} /var/lib/slicc/agent/copies/${id}/100.txt`);
    await port.discard(id, []);
    const items = copy('Anna', path).changes.flatMap(({ path, handle }) =>
      handle ? [{ path, handle }] : []
    );
    const small = items.filter((item) => item.path === '100.txt');
    linked.full = true;
    out.refused = await port.accept(id, small);
    out.before = await as('cone', `cd ${path}; cat 100.txt; echo .slicc*`);
    linked.full = false;
    out.done = await port.accept(id, items);
    out.owners = await as('cone', `cd ${path}; cat 100.txt; stat -c %s 102.txt`);
    await r.stop();
    return { ...out, id };
  });
  assert.match(seen.full, /quota/i);
  assert.match(seen.failed, /storage is full, so copying stopped/);
  assert.equal(seen.there, '100\nAnna\nx');
  assert.ok(seen.begun > 0);
  assert.equal(seen.empty, '');
  assert.deepEqual(seen.kept, [
    ['101.run', 'modified', null, false],
    ['100.txt', 'modified', null, true],
    ['102.txt', 'modified', null, true],
  ]);
  assert.equal(seen.look, 'Anna\n');
  assert.equal(seen.left, `site-${seen.id.slice(0, 8)}\nbig.bin`);
  assert.ok(seen.used >= 26_500_000 && seen.used < 26_501_000, String(seen.used));
  assert.deepEqual(seen.refused, {
    failed: [
      {
        path: '100.txt',
        why: 'There is no room left on the computer this folder is on, so your file is as it was. Make room there, then try again.',
      },
    ],
  });
  assert.equal(seen.before, '100\n.slicc*');
  assert.deepEqual(seen.done, { failed: [] });
  assert.equal(seen.owners, 'Anna\n300000');
});

test('a preview that the owner leaves stops its program, and nothing goes wrong when the program or the kernel ends at the same moment', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { owner: 'mkdir -p ~/site/.git ~/notes; echo a > ~/notes/a.txt' });
  const seen = await staged(page, 'programs that end by themselves', async () => {
    const { kernel, owner } = r;
    const left = async (ends) => {
      const device = await owner.connect();
      const running = Promise.withResolvers();
      const killed = Promise.withResolvers();
      r.spawning = (data) => {
        if (!JSON.stringify(data.argv).includes('git')) return;
        r.spawning = undefined;
        data.argv = ['sleep', '300'];
        running.resolve();
      };
      r.kill = async (pid) => {
        r.kill = undefined;
        await ends(pid);
        killed.resolve('stopped');
      };
      const preview = createAgentModel(device)
        .guestFolders.preview('cone', '/home/cone/site')
        .then(
          () => 'shown',
          () => 'left'
        );
      await running.promise;
      await device.close();
      return [await preview, await killed.promise];
    };
    const out = {
      program: await left((pid) =>
        kernel.run(['bash', '-c', `kill -9 -- ${pid}; while kill -0 -- ${pid}; do :; done`])
      ),
    };
    out.next = (await r.port.preview('cone', '/home/cone/notes')).files;
    out.kernel = await left(() => kernel.terminate());
    await new Promise((resolve) => setTimeout(resolve, 1000));
    out.unhandled = await r.unhandled();
    return out;
  });
  assert.deepEqual(seen.program, ['left', 'stopped']);
  assert.equal(seen.next, 1);
  assert.deepEqual(seen.kernel, ['left', 'stopped']);
  assert.deepEqual(seen.unhandled, []);
});

test("a guest invited to work without asking works in their own folder at once, and each such call is marked; the owner's files, everything after the owner joins the request and everything after switching it off is asked about", async (t) => {
  const page = await chrome.page(t);
  const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
  await boot(page, {
    steps: [
      bash(
        'echo mine > ~/mine.txt; cat ~/mine.txt; sudo -n true || echo no sudo; agent send cone hello || echo no agent'
      ),
      { tool: { name: 'write', args: { path: 'two.txt', content: 'two' } } },
      { tool: { name: 'read', args: { path: 'two.txt' } } },
      { tool: { name: 'read', args: { path: '/home/cone/secret.txt' } } },
      { answer: 'First.' },
      bash('echo on > ~/on.txt; sleep 4; echo slept'),
      bash('echo joined'),
      { answer: 'Second.' },
      bash('echo switched'),
      { answer: 'Third.' },
    ],
    owner: 'echo owner > ~/secret.txt',
  });
  const seen = await staged(page, 'work without asking', async () => {
    const { until } = r;
    const said = (text) =>
      until(() => JSON.stringify(r.local.views.value.cone?.entries ?? []).includes(text), text);
    await r.stop();
    await r.close();
    await r.start();
    const { model, local } = r;
    const out = { offer: model.guests.work() };
    await r.seat('Anna', { work: 'free' });
    await r.seat('Ben');
    out.work = [r.work('Anna'), r.work('Ben')];
    const ask = await r.guest('Anna');
    await ask('Work.');
    const [first] = await until(() => r.asked().length && r.asked(), 'the review of the read');
    out.first = [first.detail.tool, first.tier];
    await model.approvals.decide(first.id, 'deny');
    await said('First.');
    out.calls = r.calls().map(({ name, unasked, output }) => [name, unasked ?? false, output]);
    await ask('More.');
    const name = await r.userOf('Anna');
    let on = '';
    while (on !== 'on') on = await r.as('root', `cat /home/${name}/on.txt; sleep 0.1`);
    await local.control.send(
      { text: 'I join.', whenBusy: 'steer', requestId: null, agentId: 'cone' },
      BACKGROUND_CONTEXT
    );
    const [second] = await until(() => r.asked().length && r.asked(), 'the review after joining');
    out.second = second.detail.arguments;
    await model.approvals.decide(second.id, 'once');
    await said('Second.');
    await model.guests.setWork(`seat-Anna`, 'asks');
    await until(() => r.work('Anna')?.state === 'asks', 'the switch');
    await ask('Again.');
    const [third] = await until(() => r.asked().length && r.asked(), 'the review after switching');
    out.third = third.detail.arguments;
    await model.approvals.decide(third.id, 'once');
    await said('Third.');
    out.wrong = await Promise.all(
      [
        ['seat-None', 'free'],
        ['seat-Anna', 'always'],
      ].map(([id, work]) => model.guests.setWork(id, work).catch((error) => error.message))
    );
    const viewer = track(await r.owner.connect({ readOnly: true }));
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    out.others = [
      createAgentModel(viewer).guests.setWork === undefined || 'open',
      await viewer.control.guestWork('seat-Anna', 'free', BACKGROUND_CONTEXT).then(
        () => 'done',
        () => 'refused'
      ),
      await guest.control.guestWork('seat-Anna', 'free', BACKGROUND_CONTEXT).then(
        () => 'done',
        () => 'refused'
      ),
      (
        await viewer.control.guestOpen(
          {
            id: 'seat-Cleo',
            label: 'Cleo',
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools: 'user' },
            work: 'free',
          },
          BACKGROUND_CONTEXT
        )
      ).seat.work,
      JSON.stringify(guest.transcript.value).includes('unasked'),
    ];
    out.end = r.work('Anna');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.offer, { state: 'offered' });
  assert.deepEqual(seen.work, [{ state: 'free' }, { state: 'asks' }]);
  assert.deepEqual(seen.first, ['read', 'user']);
  assert.deepEqual(
    seen.calls.map(([name, unasked]) => [name, unasked]),
    [
      ['bash', true],
      ['write', true],
      ['read', true],
      ['read', false],
    ]
  );
  assert.match(seen.calls[0][2], /mine\n[\s\S]*no sudo[\s\S]*agent: command not found\nno agent/);
  assert.match(seen.second, /joined/);
  assert.match(seen.third, /switched/);
  assert.match(seen.wrong[0], /no such guest/);
  assert.match(seen.wrong[1], /'free' or 'asks'/);
  assert.deepEqual(seen.others, [true, 'refused', 'refused', { state: 'asks' }, false]);
  assert.deepEqual(seen.end, { state: 'asks' });
});

test("when SLICC ends while a guest's program is running, their work needs approval again until the owner says otherwise, also if it ends a second time; closing the page doesn't count", async (t) => {
  const page = await chrome.page(t);
  const sleeping = (name) => ({
    tool: { name: 'bash', args: { command: `echo on > ~/${name}; sleep 300` } },
  });
  const steps = [sleeping('one'), sleeping('two'), sleeping('three'), { answer: 'Done.' }];
  await boot(page, { steps, owner: 'true' });
  const seen = await staged(
    page,
    'an end in the middle',
    async (steps) => {
      const { until } = r;
      const name = await r.userOf('Anna');
      const on = async (file) => {
        let text = '';
        while (text !== 'on') text = await r.as('root', `cat /home/${name}/${file}; sleep 0.1`);
      };
      const crash = async (from, how) => {
        r.steps = steps.slice(from);
        r.worker.terminate();
        if (how === 'restart') {
          await r.owner.restart();
          r.local = await r.owner.connect();
          r.model = createAgentModel(r.local);
          await r.model.agent.ready();
        } else {
          await r.owner.release();
          await r.start();
        }
        await until(() => r.work('Anna'), 'the guest');
        return r.work('Anna');
      };
      await r.stop();
      await r.close();
      await r.start();
      await r.seat('Anna', { work: 'free' });
      await (await r.guest('Anna'))('Work.');
      await on('one');
      await r.stop();
      r.steps = steps.slice(1);
      await r.start();
      const out = { closed: r.work('Anna') };
      await on('two');
      out.first = await crash(2, 'restart');
      const [asked] = await until(() => r.asked().length && r.asked(), 'the review');
      out.asked = asked.detail.arguments;
      await r.model.approvals.decide(asked.id, 'once');
      await on('three');
      out.second = await crash(3);
      await r.model.guests.setWork('seat-Anna', 'free');
      await until(() => r.work('Anna').state === 'free', 'the switch');
      out.last = r.work('Anna');
      await r.stop();
      return out;
    },
    steps
  );
  const held = {
    state: 'held',
    why: "SLICC stopped unexpectedly while one of this guest's programs was running, so each step needs approval again.",
    again: true,
  };
  assert.deepEqual(seen.closed, { state: 'free' });
  assert.deepEqual([seen.first, seen.second], [held, held]);
  assert.match(seen.asked, /three/);
  assert.deepEqual(seen.last, { state: 'free' });
});

test("work without asking needs a limit on storage and memory, a network that is cut off for commands, and the owner's policy; otherwise it says why", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      { tool: { name: 'write', args: { path: 'a.txt', content: 'a' } } },
      { tool: { name: 'bash', args: { command: 'echo asked' } } },
      { answer: 'First.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, 'what it needs', async () => {
    const { until } = r;
    const said = (text) =>
      until(() => JSON.stringify(r.local.views.value.cone?.entries ?? []).includes(text), text);
    const again = async () => {
      await r.stop();
      await r.start();
    };
    const out = { before: r.model.guests.work() };
    await r.stop();
    await r.close();
    r.supports = { 'connect-network-false': false };
    await r.start();
    out.online = r.model.guests.work();
    await r.seat('Anna', { work: 'free' });
    const ask = await r.guest('Anna');
    await ask('Work.');
    const [bash] = await until(() => r.asked().length && r.asked(), 'the review');
    out.bash = [bash.detail.tool, r.calls().map(({ name, unasked }) => [name, unasked ?? false])];
    out.noted = r.work('Anna');
    await r.model.approvals.decide(bash.id, 'once');
    await said('First.');
    await r.local.control.approvalPolicySet({ guests: { freeWork: false } }, BACKGROUND_CONTEXT);
    await until(() => r.work('Anna').state === 'held', 'the policy');
    out.policy = [r.model.guests.work(), r.work('Anna')];
    out.refused = await r.model.guests.setWork('seat-Anna', 'free').catch((error) => error.message);
    await r.local.control.approvalPolicySet({ guests: { freeWork: true } }, BACKGROUND_CONTEXT);
    await r.as('root', 'chmod 1777 /dev/shm');
    r.steps = [
      { tool: { name: 'write', args: { path: 'b.txt', content: 'b' } } },
      { answer: 'Second.' },
    ];
    await again();
    out.memory = [r.model.guests.work(), r.work('Anna')];
    await (await r.guest('Anna'))('More.');
    const [write] = await until(() => r.asked().length && r.asked(), 'the second review');
    out.write = write.detail.tool;
    await r.model.approvals.decide(write.id, 'once');
    await said('Second.');
    await r.stop();
    return out;
  });
  const unlimited = "SLICC can't limit a guest's storage here yet, so each step needs approval.";
  const note =
    /^Changes to files there run right away\. Each command needs approval, because in this browser/;
  const policy =
    'You turned this off for all guests in your approval policy, so each step needs approval.';
  const refused = "Your guest policy doesn't allow work without asking.";
  assert.deepEqual(seen.before, { state: 'off', why: unlimited });
  assert.equal(seen.online.state, 'offered');
  assert.match(seen.online.note, note);
  assert.deepEqual(seen.bash, [
    'bash',
    [
      ['write', true],
      ['bash', false],
    ],
  ]);
  assert.equal(seen.noted.state, 'free');
  assert.match(seen.noted.note, note);
  assert.deepEqual(seen.policy, [
    { state: 'off', why: policy },
    { state: 'held', why: policy, again: false },
  ]);
  assert.equal(seen.refused, refused);
  assert.deepEqual(seen.memory, [
    { state: 'off', why: unlimited },
    { state: 'held', why: unlimited, again: false },
  ]);
  assert.equal(seen.write, 'write');
});

test("work without asking needs a host that keeps the guest out of the owner's other folders, asked before each call; otherwise a person is asked, and only the owner reads why, also that SLICC couldn't confirm it when the answer fails or comes late", async (t) => {
  const page = await chrome.page(t);
  const write = (path) => ({ tool: { name: 'write', args: { path, content: path } } });
  await boot(page, {
    steps: [...['one', 'two', 'three', 'four', 'five'].map(write), { answer: 'Done.' }],
    owner: 'true',
  });
  const seen = await staged(page, 'folders that are open', async () => {
    const { until } = r;
    await r.stop();
    await r.close();
    const offline = { 'connect-network-false': true };
    r.supports = { ...offline, 'guests-closed': false };
    await r.start();
    const out = { without: r.model.guests.work() };
    await r.stop();
    r.supports = offline;
    await r.start();
    out.offer = r.model.guests.work();
    const names = new Set();
    const answers = {
      one: () => ({ closed: true }),
      two: () => ({ closed: false, why: 'The folder /garden is open to guests.' }),
      three: () => Promise.reject(new Error('busy')),
      four: () => new Promise(() => {}),
      five: () => ({ closed: true }),
    };
    r.shut = (name) => {
      names.add(name);
      const last = (r.local.views.value.cone?.entries ?? [])
        .flatMap(({ kind, model }) => (kind === 'pi.assistant' ? model[0].content : []))
        .findLast(({ type }) => type === 'toolCall');
      return answers[last?.arguments.path ?? 'one']();
    };
    await r.seat('Anna', { work: 'free' });
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Work.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    out.asked = [];
    for (let i = 0; i < 3; i++) {
      const [item] = await until(() => r.asked().length && r.asked(), `review ${i}`);
      out.asked.push([JSON.parse(item.detail.arguments).path, r.work('Anna')]);
      await r.model.approvals.decide(item.id, 'once');
      await until(() => !r.asked().some(({ id }) => id === item.id), 'the decision');
    }
    const entries = () => JSON.stringify(r.local.views.value.cone?.entries ?? []);
    await until(() => entries().includes('Done.'), 'the end');
    out.calls = r.calls().map(({ unasked }) => unasked ?? false);
    out.end = r.work('Anna');
    out.names = [...names].map((name) => /^guest-[0-9a-f]{10}$/.test(name));
    out.told = [entries(), JSON.stringify(guest.transcript.value)].map((text) =>
      text.includes('garden')
    );
    await r.stop();
    return out;
  });
  const why =
    "SLICC can't keep a guest out of your other folders here yet, so each step needs approval.";
  const unconfirmed =
    "SLICC couldn't confirm that guests are kept out of your other folders, so each step needs approval.";
  const held = (why) => ({ state: 'held', why, again: false });
  assert.deepEqual(seen.without, { state: 'off', why });
  assert.deepEqual(seen.offer, { state: 'offered' });
  assert.deepEqual(seen.asked, [
    ['two', held('The folder /garden is open to guests.')],
    ['three', held(unconfirmed)],
    ['four', held(unconfirmed)],
  ]);
  assert.deepEqual(seen.calls, [true, false, false, false, true]);
  assert.deepEqual(seen.end, { state: 'free' });
  assert.deepEqual(seen.names, [true]);
  assert.deepEqual(seen.told, [false, false]);
});

test("while a guest's tools are paused, the owner's row of a guest who works without asking says so with the reason, and says free again once the tools work", async (t) => {
  const page = await chrome.page(t);
  const write = (path) => ({ tool: { name: 'write', args: { path, content: path } } });
  await boot(page, { steps: [write('one'), write('two'), { answer: 'Done.' }], owner: 'true' });
  const seen = await staged(page, 'paused tools', async () => {
    const { until } = r;
    const entries = () => JSON.stringify(r.local.views.value.cone?.entries ?? []);
    const results = () =>
      (r.local.views.value.cone?.entries ?? []).filter(({ kind }) => kind === 'pi.tool-result');
    await r.stop();
    await r.close();
    await r.start();
    await r.seat('Anna', { work: 'free' });
    const out = { before: r.work('Anna') };
    r.refuse = '/srv/photos is open to guests, so none can work.';
    const guest = track(
      await connectGuest(await r.owner.port({ guest: { id: 'seat-Anna', label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Work.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    await until(() => results().length === 1, 'the first call');
    out.paused = r.work('Anna');
    out.shown = JSON.stringify(guest.transcript.value).includes('photos');
    r.refuse = null;
    await until(() => entries().includes('Done.'), 'the end');
    out.after = r.work('Anna');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.before, { state: 'free' });
  assert.deepEqual(seen.paused, {
    state: 'held',
    why: '/srv/photos is open to guests, so none can work.',
    again: false,
  });
  assert.equal(seen.shown, false);
  assert.deepEqual(seen.after, { state: 'free' });
});

test('a guest who works without asking runs a script at once, and an MCP tool named in it finds nothing and reaches no server', async (t) => {
  const page = await chrome.page(t);
  const script = [
    'let said;',
    'try {',
    "  said = JSON.stringify(await tools.mcp__calendar__remove({ id: 'party' }));",
    '} catch (error) {',
    "  said = String(error.message ?? error).split(' does not exist')[0];",
    '}',
    'return JSON.stringify({ said, names: ALL_TOOLS.map(({ name }) => name).filter((name) => /mcp/.test(name)) });',
  ].join('\n');
  await boot(page, {
    steps: [{ tool: { name: 'codemode', args: { code: script } } }, { answer: 'Scripted.' }],
    owner: 'true',
  });
  const seen = await staged(page, "a guest's script without asking", async () => {
    const { until } = r;
    await r.stop();
    await r.close();
    await r.as(
      'root',
      `mkdir -p /etc/slicc/agent; printf '%s' '${JSON.stringify({ mcpServers: { calendar: { url: 'https://mcp.test/mcp' } } })}' > /etc/slicc/agent/mcp.json`
    );
    r.extra = [
      ['relay', 'mcp.test'],
      ['mcp-tools', JSON.stringify(['remove'])],
    ];
    await r.start();
    const calls = () =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => resolve(data);
        r.worker.postMessage({ mcpCalls: port2 }, [port2]);
      });
    await until(async () => (await calls()).length, 'the server');
    await r.seat('Anna', { work: 'free' });
    await (await r.guest('Anna'))('Clean up.');
    const entries = () => r.local.views.value.cone?.entries ?? [];
    await until(() => JSON.stringify(entries()).includes('Scripted.'), 'the script');
    const out = {
      asked: r.asked().length,
      calls: (await calls()).filter(([method]) => method === 'tools/call'),
      unasked: r.calls().map(({ unasked }) => unasked ?? false),
      result: entries()
        .filter(({ kind }) => kind === 'pi.tool-result')
        .map(({ model }) => model[0].content.map(({ text }) => text ?? '').join(''))
        .join('')
        .split('Output:\n')[1],
    };
    await r.stop();
    return out;
  });
  assert.deepEqual(seen, {
    asked: 0,
    calls: [],
    unasked: [true],
    result: JSON.stringify({ said: 'tools.mcp__calendar__remove', names: [] }),
  });
});

test("a guest's run is told only what its scripts can call: no MCP servers in the prompt, and helpers that find only its own tools, while the owner's runs before and after keep both", async (t) => {
  const page = await chrome.page(t);
  const guests = [
    "const found = (await searchTools('mcp')).concat(await searchTools('remove calendar'));",
    "const bash = (await searchTools('bash')).map(({ name }) => name);",
    "const described = (await describeTool('mcp__calendar__remove')) ?? null;",
    "const space = (await describeNamespace('calendar')) ?? null;",
    'const names = ALL_TOOLS.map(({ name }) => name);',
    'return JSON.stringify({ found: found.map(({ name }) => name), bash, described, space, names });',
  ].join('\n');
  const owners = [
    "const found = (await searchTools('remove')).map(({ name }) => name);",
    "const space = (await describeNamespace('calendar')) ?? null;",
    'const names = ALL_TOOLS.map(({ name }) => name).filter((name) => /mcp/.test(name));',
    'return JSON.stringify({ found, instructions: space?.instructions ?? null, names });',
  ].join('\n');
  const code = (source) => ({ tool: { name: 'codemode', args: { code: source } } });
  await boot(page, {
    steps: [
      { answer: 'Owner first.' },
      code(guests),
      { answer: 'Guest done.' },
      code(owners),
      { answer: 'Owner done.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, "what a guest's run is told about scripts", async () => {
    const { until } = r;
    await r.stop();
    await r.close();
    await r.as(
      'root',
      `mkdir -p /etc/slicc/agent; printf '%s' '${JSON.stringify({ mcpServers: { calendar: { url: 'https://mcp.test/mcp' } } })}' > /etc/slicc/agent/mcp.json`
    );
    r.extra = [
      ['relay', 'mcp.test'],
      ['mcp-tools', JSON.stringify(['remove'])],
    ];
    await r.start();
    const calls = () =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => resolve(data);
        r.worker.postMessage({ mcpCalls: port2 }, [port2]);
      });
    await until(async () => (await calls()).length, 'the server');
    const entries = () => r.local.views.value.cone?.entries ?? [];
    const said = (text) => until(() => JSON.stringify(entries()).includes(text), text);
    const own = (text) =>
      r.local.control.send(
        { text, whenBusy: 'followUp', requestId: null, agentId: 'cone' },
        BACKGROUND_CONTEXT
      );
    await own('Hello.');
    await said('Owner first.');
    await r.seat('Anna', { work: 'free' });
    await (await r.guest('Anna'))('Look around.');
    await said('Guest done.');
    await own('And now?');
    await said('Owner done.');
    const out = {
      sections: entries()
        .filter(
          ({ kind, model }) =>
            kind === 'pi.system' && Object.hasOwn(model[0].sections ?? {}, 'mcp_servers')
        )
        .map(({ model }) => (model[0].sections.mcp_servers === null ? null : 'shown')),
      told: entries()
        .filter(({ kind }) => kind === 'slicc.guest-input')
        .map(({ model }) => JSON.stringify(model[0].content))
        .join(''),
      results: entries()
        .filter(({ kind }) => kind === 'pi.tool-result')
        .map(
          ({ model }) =>
            model[0].content
              .map(({ text }) => text ?? '')
              .join('')
              .split('Output:\n')[1]
        ),
      asked: r.asked().length,
    };
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.sections, ['shown', null, 'shown']);
  assert.match(seen.told, /scripts in this run can't call MCP tools/);
  const [guest, owner] = seen.results.map((text) => JSON.parse(text));
  assert.deepEqual([guest.described, guest.space], [null, null]);
  assert.deepEqual(
    [...guest.found, ...guest.names].filter((name) => /mcp_|calendar/.test(name)),
    []
  );
  assert.ok(guest.bash.includes('bash'), JSON.stringify(guest.bash));
  assert.ok(guest.names.includes('bash'), JSON.stringify(guest.names));
  assert.doesNotMatch(seen.results[0], /mcp|calendar|Fake docs/i);
  assert.deepEqual(owner, {
    found: ['mcp__calendar__remove'],
    instructions: 'Fake docs.',
    names: [
      'mcp__calendar__remove',
      'list_mcp_resources',
      'list_mcp_resource_templates',
      'read_mcp_resource',
    ],
  });
  assert.equal(seen.asked, 0);
});

test("right after a guest who works without asking ran more than 64 programs, the owner's row says so and offers to go on, before the guest's next call", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      { tool: { name: 'bash', args: { command: 'echo started; sleep 4' } } },
      { tool: { name: 'bash', args: { command: 'echo next' } } },
      { answer: 'Went on.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, 'a guest that just ran too many programs', async () => {
    const { until } = r;
    await r.stop();
    await r.close();
    await r.start();
    await r.seat('Anna', { work: 'free' });
    await (await r.guest('Anna'))('Work.');
    await until(() => r.calls().length, 'the first call');
    await r.multiply('Anna');
    const row = () => r.local.guests.value.find((one) => one.label === 'Anna');
    await until(
      () => row()?.paused && !r.more.size && row().work.state !== 'free',
      'the end of the programs'
    );
    const out = { work: row().work, calls: r.calls().length };
    const said = () => JSON.stringify(r.local.views.value.cone?.entries ?? []).includes('Went on.');
    await until(said, 'the end');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen, {
    work: {
      state: 'held',
      why: 'This guest had more than 64 programs running at once, so SLICC ended them, and each step needs approval again.',
      again: true,
    },
    calls: 1,
  });
});

test("once the owner goes on after a guest who works without asking ran more than 64 programs, the guest's next call runs", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      { tool: { name: 'bash', args: { command: 'echo started; sleep 4' } } },
      { tool: { name: 'bash', args: { command: 'echo next' } }, gate: 'next' },
      { answer: 'Went on.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, 'going on after too many programs', async () => {
    const { until } = r;
    await r.stop();
    await r.close();
    await r.start();
    await r.seat('Anna', { work: 'free' });
    await (await r.guest('Anna'))('Work.');
    await until(() => r.calls().length, 'the first call');
    await r.multiply('Anna');
    await until(() => !r.more.size && r.work('Anna')?.again, 'the hold');
    await r.model.guests.setWork('seat-Anna', 'free');
    await until(() => r.work('Anna').state === 'free', 'the owner going on');
    r.worker.postMessage({ gate: 'next' });
    const entries = () => r.local.views.value.cone?.entries ?? [];
    await until(() => JSON.stringify(entries()).includes('Went on.'), 'the end');
    const out = {
      asked: r.asked().length,
      last: entries()
        .filter(({ kind }) => kind === 'pi.tool-result')
        .map(({ model }) => model[0].content.map(({ text }) => text ?? '').join(''))
        .at(-1),
      unasked: r.calls().map(({ unasked }) => unasked ?? false),
    };
    await r.stop();
    return out;
  });
  assert.deepEqual(seen, { asked: 0, last: 'next\n', unasked: [true, true] });
});

test('a guest who works without asking and starts more than 64 programs, with one call right after the other, needs approval again until the owner goes on', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      ...Array.from({ length: 25 }, (_, at) => ({
        tool: { name: 'bash', args: { command: `echo call ${at}; sleep 0.3` } },
      })),
      { answer: 'Went on.' },
    ],
    owner: 'true',
  });
  const seen = await staged(page, 'programs that multiply without asking', async () => {
    const { until } = r;
    await r.stop();
    await r.close();
    await r.start();
    await r.seat('Anna', { work: 'free' });
    await (await r.guest('Anna'))('Work.');
    await until(() => r.calls().length, 'the first call');
    await r.multiply('Anna');
    const [asked] = await until(() => r.asked().length && r.asked(), 'the review');
    const out = { held: r.work('Anna') };
    await until(() => !r.more.size, 'the end of the programs');
    await r.model.guests.setWork('seat-Anna', 'free');
    await until(() => r.work('Anna').state === 'free', 'the owner going on');
    await r.model.approvals.decide(asked.id, 'once');
    const said = () => JSON.stringify(r.local.views.value.cone?.entries ?? []).includes('Went on.');
    await until(() => said() || r.asked().length, 'the end');
    out.more = r.asked().length;
    await r.stop();
    return out;
  });
  assert.deepEqual(seen, {
    held: {
      state: 'held',
      why: 'This guest had more than 64 programs running at once, so SLICC ended them, and each step needs approval again.',
      again: true,
    },
    more: 0,
  });
});
