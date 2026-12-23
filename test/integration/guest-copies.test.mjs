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
  { owner, packages = {}, vault = [], names = 'exact', steps = [], guests = [] }
) {
  await page.goto('/');
  await staged(
    page,
    'an owner with a folder',
    async ({ owner, packages, vault, names, steps, guests }) => {
      const { agentSource, bootKernel } = await import('/kernel.js');
      const { memoryFolder } = await import('/hostfs-memory.js');
      await import('/dist-test/page.js');
      const { fakeVault } = await import('/dist-test/scrub-receipts.js');
      const linked = memoryFolder({ names });
      const kernel = await bootKernel(packages, { users: 'enforce', hostfs: linked });
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      const r = { kernel, linked };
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
            r.worker = worker;
            r.vault = fakeVault(vault);
            worker.postMessage({ vault: r.vault.port, scrub: r.vault.pair }, [r.vault.port]);
            r.vault.welcome({ scrub: r.vault.pair, locked: r.locked === true });
            return worker;
          },
          kernel: agentSource(kernel),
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
      r.until = (check, what) => when([changed, every(100)], check, what);
      r.lock = async (locked) => {
        r.vault.welcome({ scrub: r.vault.pair, locked });
        await r.until(
          () => (r.local.vault.value.locked === 'passkey') === locked,
          locked ? 'the locked vault' : 'the open vault'
        );
      };
      r.seat = async (label) => {
        const id = `seat-${label}`;
        const { error } = await r.local.control.guestOpen(
          {
            id,
            label,
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools: 'user' },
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
    { owner, packages, vault, names, steps, guests }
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
      'mkdir /mnt/linked/site; cd /mnt/linked/site; for i in {100..349}; do echo "file $i" > $i.txt; done',
  });
  const seen = await staged(page, 'copying in two parts', async () => {
    const { as, until, linked, port, userOf, copy, stop, start, lock, ready } = r;
    const path = '/mnt/linked/site';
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
    ['130.txt', 'deleted', null, true],
    ['300.txt', 'modified', null, true],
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
    out.done = await port.accept(
      id,
      ['docs/changed.md', 'docs/dropped.md', 'docs/moved.md', 'docs/here.md', 'docs/new.md'].map(
        item
      )
    );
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
    await local.control.guestRevoke('seat-Anna', BACKGROUND_CONTEXT);
    await until(() => copy('Anna', path)?.state === 'kept', 'the kept copy');
    out.kept = await port.accept(id, [item('docs/dropped.md')]);
    out.last = await as('cone', 'cat ~/site/docs/dropped.md');
    out.theirs = await as('root', `ls -A /home/${user}/site`);
    await as('root', `mv /home/${user}/site /home/${user}/site2`);
    await again();
    out.gone = [copy('Anna', path).note, copy('Anna', path).changes];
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
    ['docs/dropped.md', 'deleted', null, true],
    ['docs/gone.md', 'deleted', 'owner-changed', false],
    ['docs/here.md', 'added', null, true],
    ['docs/moved.md', 'deleted', null, true],
    ['docs/new.md', 'added', null, true],
    ['link', 'added', 'link', false],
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
  assert.deepEqual([seen.done, seen.steers], [{ failed: [] }, { failed: [] }]);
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
  assert.match(seen.theirs, /AGENTS\.md/);
  assert.match(seen.gone[0], /isn't there any more/);
  assert.deepEqual(seen.gone[1], []);
});

test('two guests get copies of the same linked folder that ignores upper and lower case; what one of them changed and the owner took over is not offered over by the other', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    names: 'case',
    guests: ['Anna', 'Ben'],
    owner:
      'mkdir -p /mnt/linked/Site/Docs; cd /mnt/linked/Site; for f in Readme.md Docs/a.md Docs/b.md; do echo "$f" > $f; done',
  });
  const seen = await staged(page, 'two copies', async () => {
    const { port, as, give, ready, userOf, copy, shown } = r;
    const path = '/mnt/linked/Site';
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
