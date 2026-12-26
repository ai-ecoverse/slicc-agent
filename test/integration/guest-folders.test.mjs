import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const answer = (text) => ({ answer: text });
const HIDDEN = ['\u00ad', '\u034f', '\u115f', '\u180e', '\u3164', '\uffa0', '\ufe01', '\u{e0100}'];

async function boot(
  page,
  {
    owner = 'true',
    guest = 'true',
    extra = [],
    steps = [],
    vault = [],
    names = 'exact',
    rights = false,
  }
) {
  await page.goto('/');
  await staged(
    page,
    'a guest that made files',
    async ({ owner, steps, extra, vault, names, rights }) => {
      const { agentSource, bootKernel } = await import('/kernel.js');
      const { memoryFolder } = await import('/hostfs-memory.js');
      await import('/dist-test/page.js');
      const { fakeVault } = await import('/dist-test/scrub-receipts.js');
      const linked = memoryFolder({ names, rights });
      const kernel = await bootKernel({}, { users: 'enforce', hostfs: linked });
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      const r = { kernel, linked };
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
      await kernel.mount({
        type: 'hostfs',
        source: 'device/linked',
        target: '/mnt/device/linked',
        options: { uid: String(uid), gid: String(gid), ...(rights ? { noother: '' } : {}) },
      });
      await r.as('cone', owner);
      r.start = async (script = []) => {
        const query = new URLSearchParams([
          ['persist', '/session'],
          ...extra,
          ...script.map((step) => ['step', JSON.stringify(step)]),
        ]);
        r.owner = await startTracked({
          worker: () => {
            r.worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
            if (vault.length) {
              r.vault = fakeVault(vault);
              r.worker.postMessage({ vault: r.vault.port, scrub: r.vault.pair }, [r.vault.port]);
              r.vault.welcome({ scrub: r.vault.pair, locked: false });
            }
            return r.worker;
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
      r.folder = () => r.port.list()[0];
      r.row = (path) => r.folder()?.changes.find((change) => change.path === path);
      r.listed = (path) => r.until(() => r.row(path), `${path} in the list`);
      r.again = async () => {
        await r.port.discard(r.folder().id, []);
      };
      r.said = (text) =>
        r.until(
          () =>
            (r.local.views.value?.cone?.entries ?? []).some(
              ({ kind, model }) =>
                kind === 'pi.assistant' && model?.[0]?.content?.some((part) => part.text === text)
            ),
          text
        );
      await r.start(steps);
      const { error } = await r.local.control.approvalPolicySet(
        { guests: { allowedToolGates: ['user', 'off'] } },
        BACKGROUND_CONTEXT
      );
      if (error) throw new Error(error);
      r.seat = { id: 'seat-1', label: 'Anna' };
      const gates = { messages: 'off', tools: 'off' };
      await r.local.control.guestOpen(
        { ...r.seat, agentId: 'cone', expiresAt: null, gates },
        BACKGROUND_CONTEXT
      );
      r.anna = track(await connectGuest(await r.owner.port({ guest: r.seat })));
      await r.anna.control.send(
        { text: 'Make them.', whenBusy: 'followUp', requestId: null },
        BACKGROUND_CONTEXT
      );
      await r.said('Made.');
      await r.until(() => r.folder(), 'the folder');
      r.user = `guest-${r.folder().id}`;
      globalThis.r = r;
    },
    { owner, extra, vault, names, rights, steps: [bash(guest), answer('Made.'), ...steps] }
  );
}

test("the owner sees what a guest made, opens each file, and accepts it into a folder of their own with the owner's rights, or discards it", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner: [
      'mkdir -p ~/site/docs ~/.local/share/pnpm/bin; echo old > ~/site/docs/b.txt; chmod 640 ~/site/docs/b.txt',
      'printf "#!/bin/bash\\ntouch ~/ran\\n" > ~/.local/share/pnpm/bin/chmod; chmod 755 ~/.local/share/pnpm/bin/chmod',
    ].join('; '),
    guest: [
      'umask 000; mkdir -p docs new/deep tmp; echo mine > .profile; echo x > tmp/x',
      'printf "\\357\\273\\277one\\n" > a.txt; echo new > docs/b.txt; echo deep > new/deep/c.txt',
      'printf "#!/bin/bash\\necho hi\\n" > new/go; chmod 6777 new/go; echo rule > AGENTS.md',
      'echo gone > dropped.txt; ln -s /home/cone/site/docs/b.txt link.txt; touch "$(printf "in\\342\\200\\256vert.txt")"',
      'head -c 1100000 /dev/zero | tr "\\0" a > CLAUDE.md; head -c 1100000 /dev/zero > big.bin',
    ].join('; '),
  });
  const seen = await staged(page, 'the owner takes them over', async () => {
    const { port, until, as } = r;
    const out = {};
    await r.listed('a.txt');
    const { id } = r.folder();
    out.before = r.folder();
    out.early = await port.look(id, 'a.txt');
    await port.place(id, '~/site');
    await until(() => r.folder().into, 'the folder it goes to');
    out.list = r.folder();
    out.looks = {};
    for (const path of ['a.txt', 'docs/b.txt', 'new/go', 'AGENTS.md', 'CLAUDE.md', 'big.bin'])
      out.looks[path] = await port.look(id, path);
    out.link = await port.look(id, 'link.txt').catch((error) => error.message);
    const handleOf = (path) => out.looks[path]?.handle ?? r.row(path)?.handle;
    const item = (path) => ({ path, handle: handleOf(path) });
    out.together = await port
      .accept(id, [item('a.txt'), item('new/go')])
      .catch((error) => error.message);
    out.none = await as('cone', 'ls ~/site');
    out.done = [
      await port.accept(id, ['a.txt', 'docs/b.txt', 'new/deep/c.txt'].map(item)),
      await port.accept(id, [item('new/go')]),
      await port.accept(id, [item('big.bin')]),
    ];
    await port.discard(id, [{ path: 'dropped.txt', version: r.row('dropped.txt').version }]);
    await until(() => !r.row('dropped.txt') && !r.row('big.bin'), 'the list without them');
    out.left = r.folder().changes.map(({ path }) => path);
    out.files = await as(
      'cone',
      'cd ~/site && stat -c "%n %U %a" a.txt docs/b.txt new new/deep new/deep/c.txt new/go; od -An -tx1 a.txt; cat docs/b.txt; bash new/go; ls -A'
    );
    out.guests = await as('root', `cat /home/${r.user}/dropped.txt; ls /home/cone/ran`);
    await r.stop();
    await r.start();
    await r.listed('AGENTS.md');
    out.after = r.folder().changes.map(({ path }) => path);
    await as(r.user, 'echo more >> ~/dropped.txt');
    await r.again();
    await r.listed('dropped.txt');
    await r.stop();
    return out;
  });
  const rows = Object.fromEntries(seen.list.changes.map((row) => [row.path, row]));
  assert.equal(seen.before.into, null);
  assert.ok(seen.before.changes.every(({ handle }) => handle === undefined));
  assert.deepEqual([seen.early.before, seen.early.after], [null, '\uFEFFone\n']);
  assert.equal(seen.early.handle, undefined);
  assert.equal(seen.list.into, '/home/cone/site');
  assert.deepEqual(seen.list.seat, { id: 'seat-1', label: 'Anna', agentId: 'cone', ended: null });
  assert.deepEqual(
    seen.list.changes.map(({ path, status, look, blocked }) => [path, status, look, blocked]),
    [
      ['AGENTS.md', 'added', 'steers', undefined],
      ['CLAUDE.md', 'added', 'steers', undefined],
      ['new/go', 'added', 'runs', undefined],
      ['a.txt', 'added', null, undefined],
      ['big.bin', 'added', null, undefined],
      ['docs/b.txt', 'modified', null, undefined],
      ['dropped.txt', 'added', null, undefined],
      ['in\u202evert.txt', 'added', null, 'name'],
      ['link.txt', 'added', null, 'link'],
      ['new/deep/c.txt', 'added', null, undefined],
    ]
  );
  assert.deepEqual(
    Object.keys(rows).filter((path) => rows[path].handle),
    ['a.txt', 'docs/b.txt', 'dropped.txt', 'new/deep/c.txt']
  );
  const { looks } = seen;
  assert.deepEqual([looks['docs/b.txt'].before, looks['docs/b.txt'].after], ['old\n', 'new\n']);
  assert.deepEqual(looks['new/go'].executable, { before: false, after: true });
  assert.equal(looks['AGENTS.md'].after, 'rule\n');
  assert.deepEqual(
    [looks['CLAUDE.md'].problem, looks['CLAUDE.md'].handle],
    ['too-large', undefined]
  );
  assert.equal(looks['big.bin'].problem, 'too-large');
  assert.ok(looks['big.bin'].handle);
  assert.match(seen.link, /changed since you opened it/);
  assert.match(seen.together, /one by one/);
  assert.equal(seen.none, 'docs');
  assert.deepEqual(seen.done, [{ failed: [] }, { failed: [] }, { failed: [] }]);
  assert.deepEqual(seen.left, ['AGENTS.md', 'CLAUDE.md', 'in\u202evert.txt', 'link.txt']);
  assert.deepEqual(seen.files.split('\n'), [
    'a.txt cone 600',
    'docs/b.txt cone 640',
    'new cone 700',
    'new/deep cone 700',
    'new/deep/c.txt cone 600',
    'new/go cone 700',
    ' ef bb bf 6f 6e 65 0a',
    'new',
    'hi',
    'a.txt',
    'big.bin',
    'docs',
    'new',
  ]);
  assert.match(seen.guests, /^gone\n.*No such file/);
  assert.deepEqual(seen.after, seen.left);
});

test('what a guest wrote is listed before the files of folders a tool made, however many those are; those are never accepted together with others, and a file there that steers the agent comes first', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner: 'mkdir ~/site',
    guest: [
      'mkdir -p app/.venv app/venv/lib app/Node_Modules app/__pycache__ app/sub/.git; cd app',
      'echo home > .venv/pyvenv.cfg; echo x > .venv/a.py; echo home > venv/pyvenv.cfg',
      'echo rule > venv/lib/AGENTS.md; for i in {1..210}; do echo $i > venv/lib/$i.py; done',
      'echo x > Node_Modules/a.txt; echo x > __pycache__/a.pyc; echo x > sub/.git/config',
      'echo mine > notes.txt; echo ls > zz.sh',
    ].join('; '),
  });
  const seen = await staged(page, 'the owner looks at the list', async () => {
    const { port, until, as } = r;
    await r.listed('app/venv/lib/AGENTS.md');
    const { id } = r.folder();
    await port.place(id, '~/site');
    await until(() => r.folder().into, 'the folder it goes to');
    const out = { folder: r.folder() };
    const items = [];
    for (const path of ['app/notes.txt', 'app/venv/lib/1.py'])
      items.push({ path, handle: (await port.look(id, path)).handle });
    out.together = await port.accept(id, items).catch((error) => error.message);
    out.none = await as('cone', 'ls -A ~/site');
    out.alone = await port.accept(id, items.slice(1));
    out.files = await as('cone', 'cd ~/site/app; ls; cat venv/lib/*');
    await r.stop();
    return out;
  });
  const { changes, more } = seen.folder;
  assert.deepEqual(
    changes.slice(0, 3).map(({ path, look }) => [path, look]),
    [
      ['app/venv/lib/AGENTS.md', 'steers'],
      ['app/zz.sh', 'runs'],
      ['app/notes.txt', null],
    ]
  );
  assert.equal(changes.length, 200);
  const made = changes.slice(3);
  assert.ok(made.every(({ look }) => look === 'runs'));
  assert.ok(made.some(({ path }) => path === 'app/venv/lib/1.py'));
  assert.deepEqual(more, { steers: 0, runs: 19, rest: 0, deleted: 0 });
  assert.deepEqual(
    changes.filter(({ handle }) => handle).map(({ path }) => path),
    ['app/notes.txt']
  );
  assert.match(seen.together, /one by one/);
  assert.equal(seen.none, '');
  assert.deepEqual(seen.alone, { failed: [] });
  assert.equal(seen.files, 'venv\n1');
});

test("what changed after the owner opened it isn't written: another content, a link to the owner's file, the owner's own file, or a name that differs only in upper and lower case", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner:
      'mkdir -p ~/site ~/notes; echo kept > ~/notes/own.txt; for f in mine theirs; do echo old > ~/site/$f.txt; done; echo x > ~/site/Readme.md; mkdir ~/site/folder.txt',
    guest:
      'for f in edited swapped mine flagged moved theirs folder README; do echo new > $f.txt; done; mv README.txt README.md; mkdir sub; echo new > sub/a.txt',
  });
  const seen = await staged(page, 'changes in between', async () => {
    const { port, as, user } = r;
    await r.listed('mine.txt');
    const { id } = r.folder();
    await port.place(id, '~/site');
    const paths = [
      'edited.txt',
      'swapped.txt',
      'mine.txt',
      'flagged.txt',
      'moved.txt',
      'sub/a.txt',
    ];
    await r.until(() => paths.every((path) => r.row(path)?.handle), 'their handles');
    const items = paths.map((path) => ({ path, handle: r.row(path).handle }));
    const out = { blocked: ['README.md', 'folder.txt'].map((path) => r.row(path).blocked) };
    await as(
      user,
      'cd; echo other > edited.txt; ln -sf /home/cone/notes/own.txt swapped.txt; chmod +x flagged.txt'
    );
    await as('cone', 'cd ~/site; echo own > mine.txt; echo x > Moved.txt; ln -s ~/notes sub');
    out.first = await port.accept(id, items);
    out.reads = await port.look(id, 'swapped.txt').catch((error) => error.message);
    out.unknown = await port.accept(id, [{ path: 'theirs.txt', handle: 'made-up' }]);
    out.files = await as(
      'cone',
      'cd ~/site; ls -A; cat mine.txt; ls -A ~/notes; cat ~/notes/own.txt'
    );
    await as('cone', 'rm -r ~/site; ln -s ~/notes ~/site');
    out.led = await port.accept(id, [{ path: 'theirs.txt', handle: r.row('theirs.txt').handle }]);
    await r.until(() => r.folder().into === null, 'the folder to be picked again');
    out.note = r.folder().note;
    out.notes = await as('cone', 'ls -A ~/notes');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.blocked, ['clash', 'clash']);
  assert.deepEqual(
    seen.first.failed.map(({ path, why }) => [path, why]),
    [
      ['edited.txt', 'It has changed since you opened it. Open it again.'],
      ['swapped.txt', 'It has changed since you opened it. Open it again.'],
      ['mine.txt', 'Your file there has changed since you opened this one. Open it again.'],
      ['flagged.txt', 'It has changed since you opened it. Open it again.'],
      [
        'moved.txt',
        'A folder has this name, a name there differs only in upper and lower case, or a link is on the way.',
      ],
      [
        'sub/a.txt',
        'A folder has this name, a name there differs only in upper and lower case, or a link is on the way.',
      ],
    ]
  );
  assert.match(seen.reads, /changed since you opened it/);
  assert.match(seen.unknown.failed[0].why, /isn't in the list any more/);
  assert.deepEqual(seen.files.split('\n'), [
    'Moved.txt',
    'Readme.md',
    'folder.txt',
    'mine.txt',
    'sub',
    'theirs.txt',
    'own',
    'own.txt',
    'kept',
  ]);
  assert.match(seen.led.failed[0].why, /leads somewhere else now/);
  assert.match(seen.note, /leads somewhere else now/);
  assert.equal(seen.notes, 'own.txt');
});

test('files go only into a folder inside a home folder of the owner or in /mnt, by the path it really leads to, and what they do there decides how they are accepted', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner: [
      'mkdir -p ~/site/cgi-bin ~/site/Skills/a ~/sprinkles/x ~/.config/app ~/site/.git/hooks ~/node_modules/x ~/open ~/sessions',
      'chmod 777 ~/open; ln -s ~/.config/app ~/way; ln -s /etc ~/etc; ln -s ~/none ~/nowhere; echo x > ~/file',
    ].join('; '),
    guest: [
      'mkdir -p .github sub/.github/workflows sub/cgi-bin docs; echo a > note.txt; for f in docs/Agents.MD docs/PyProject.toml docs/conftest.py docs/page.SHTML sub/.gitmodules sub/.github/workflows/ci.yml sub/cgi-bin/x docs/plain.md docs/package-lock.json docs/Makefile; do echo x > $f; done; printf "a\\342\\200\\256b\\n" > docs/turned.md; printf "\\377" > docs/bytes.dat',
      ...HIDDEN.map((char, at) => `echo "a${char}b" > docs/hidden-${at}.md`),
      'echo "\u{1f468}\u200d\u{1f469} \u2764\ufe0f \u21a9\ufe0e" > docs/emoji.md',
    ].join('; '),
  });
  const seen = await staged(page, 'where they go', async () => {
    const { port, as } = r;
    await r.listed('note.txt');
    const { id } = r.folder();
    const tried = {};
    for (const into of [
      '~',
      '/home/cone/',
      '/home',
      '/mnt',
      '/',
      '/etc',
      '/tmp/x',
      '/var/lib/slicc/agent/x',
      `/home/${r.user}/docs`,
      '~/sprinkles',
      '~/Sprinkles/x',
      '~/sessions',
      '~/.config/app',
      '~/site/.git/hooks',
      '~/site/../.config/app',
      '~/node_modules/x',
      '~/way',
      '~/etc/x',
      '~/nowhere',
      '~/file',
      '~/open',
      '~/open/inner',
      '~/a\u200bb',
      'site',
      '',
    ])
      tried[into] = await port.place(id, into).then(
        () => 'taken',
        (error) => error.message
      );
    const out = { tried, into: r.folder().into };
    const groups = async (into) => {
      await port.place(id, into);
      await r.until(() => r.folder().into?.endsWith(into.replace('~', '')), into);
      return Object.fromEntries(
        r.folder().changes.map(({ path, look, handle }) => [path, [look, Boolean(handle)]])
      );
    };
    out.site = await groups('~/site');
    out.cgi = (await groups('~/site/cgi-bin'))['note.txt'];
    out.skill = (await groups('~/site/Skills/a'))['note.txt'];
    out.fresh = (await groups('~/from-guests'))['note.txt'];
    const note = async () => [{ path: 'note.txt', handle: r.row('note.txt').handle }];
    out.made = await port.accept(id, await note());
    out.linked = (await groups('/mnt/device/linked'))['note.txt'];
    out.far = await port.accept(id, await note());
    out.files = await as(
      'cone',
      'stat -c "%n %a" ~/from-guests; cat ~/from-guests/note.txt /mnt/device/linked/note.txt; ls -A /mnt/device/linked'
    );
    await r.stop();
    return out;
  });
  const { tried } = seen;
  const like = (pattern, ...paths) => {
    for (const path of paths) assert.match(tried[path], pattern, path);
  };
  like(/whole home folder or \/mnt itself/, '~', '/home/cone/', '/home', '/mnt');
  like(/Pick a folder inside your home folder/, '/', '/etc', '/tmp/x', '/var/lib/slicc/agent/x');
  like(/Pick a folder inside your home folder/, '~/etc/x', '~/nowhere', 'site', '');
  like(/SLICC uses this folder/, '~/sprinkles', '~/Sprinkles/x', '~/sessions');
  like(/Hidden folders/, '~/.config/app', '~/site/.git/hooks', '~/site/../.config/app', '~/way');
  like(/Installed programs/, '~/node_modules/x');
  like(/There is a file with this name/, '~/file');
  like(/Others can change this folder/, '~/open', '~/open/inner');
  like(/characters that can't be seen/, '~/a\u200bb');
  assert.ok(!Object.values(tried).includes('taken'), JSON.stringify(tried));
  assert.equal(seen.into, null);
  assert.deepEqual(seen.site, {
    'docs/Agents.MD': ['steers', false],
    'docs/Makefile': ['runs', false],
    'docs/PyProject.toml': ['runs', false],
    'docs/conftest.py': ['runs', false],
    'docs/package-lock.json': ['runs', false],
    'docs/page.SHTML': ['runs', false],
    'sub/.github/workflows/ci.yml': ['runs', false],
    'sub/.gitmodules': ['runs', false],
    'sub/cgi-bin/x': ['runs', false],
    'docs/bytes.dat': [null, false],
    'docs/emoji.md': [null, true],
    ...Object.fromEntries(HIDDEN.map((_, at) => [`docs/hidden-${at}.md`, [null, false]])),
    'docs/plain.md': [null, true],
    'docs/turned.md': [null, false],
    'note.txt': [null, true],
  });
  assert.deepEqual(seen.cgi, ['runs', false]);
  assert.deepEqual(seen.skill, ['steers', false]);
  assert.deepEqual(seen.fresh, [null, true]);
  assert.deepEqual(
    [seen.made, seen.linked, seen.far],
    [{ failed: [] }, [null, true], { failed: [] }]
  );
  assert.equal(seen.files, '/home/cone/from-guests 700\na\na\nnote.txt');
});

test("an accepted file in a linked folder is never more readable on that computer than the one it replaces, also while it is written; a new one gets the folder's rights", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    rights: true,
    owner:
      'cd /mnt/device/linked; (umask 077; echo old > own.txt); (umask 027; echo old > team.txt)',
    guest: 'for f in own team new; do echo "guest $f" > $f.txt; done',
  });
  const seen = await staged(page, 'rights on a linked computer', async () => {
    const { port, as, linked } = r;
    const files = ['own.txt', 'team.txt', 'new.txt'];
    const rights = () => files.slice(0, 2).map((path) => linked.rightsOf(path));
    await r.listed('own.txt');
    const { id } = r.folder();
    await port.place(id, '/mnt/device/linked');
    await r.until(() => files.every((path) => r.row(path)?.handle), 'their handles');
    const out = { before: rights() };
    linked.written.length = 0;
    const items = files.map((path) => ({ path, handle: r.row(path).handle }));
    out.done = await port.accept(id, items);
    out.while = [...new Set(linked.written)];
    out.after = rights();
    out.fresh = linked.rightsOf('new.txt');
    out.texts = await as('cone', 'cd /mnt/device/linked; cat own.txt team.txt new.txt; ls -A');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.before, ['600', '640']);
  assert.deepEqual(seen.done, { failed: [] });
  assert.deepEqual(seen.while, ['600']);
  assert.deepEqual(seen.after, ['600', '640']);
  assert.equal(seen.fresh, '640');
  assert.equal(seen.texts, 'guest own\nguest team\nguest new\nnew.txt\nown.txt\nteam.txt');
});

for (const names of ['case', 'case and form'])
  test(`in a linked folder that ignores ${names} nothing is replaced under a name that only looks different, and of two files that would become one there only the first is written`, async (t) => {
    const page = await chrome.page(t);
    const [composed, decomposed] = ['NFC', 'NFD'].map((form) => 'caf\u00e9'.normalize(form));
    await boot(page, {
      names,
      guest: `mkdir Sub ${composed}-dir two Two; for f in case.md Sub/x.txt ${composed}.md ${composed}-dir/x.txt a.md A.md two/x.txt Two/y.txt; do echo "guest $f" > "$f"; done`,
    });
    const seen = await staged(
      page,
      'names that are one there',
      async ({ composed, decomposed }) => {
        const { port, as, until } = r;
        const all =
          'cd /mnt/device/linked && for f in * */*; do [ -f "$f" ] && echo "$f: $(cat "$f")"; done';
        await as(
          'cone',
          `cd /mnt/device/linked && mkdir sub ${decomposed}-DIR; for f in Case.md sub/own.txt ${decomposed}.md ${decomposed}-DIR/own.txt; do echo own > "$f"; done`
        );
        await r.listed('case.md');
        const { id } = r.folder();
        const out = { before: await as('cone', all) };
        await port.place(id, '/mnt/device/linked');
        const paths = ['a.md', 'A.md', 'two/x.txt', 'Two/y.txt'];
        await until(() => paths.every((path) => r.row(path)?.handle), 'their handles');
        out.blocked = r
          .folder()
          .changes.flatMap(({ path, blocked, handle }) =>
            blocked && !handle ? [[path, blocked]] : []
          );
        out.acceptable = [];
        for (const path of ['case.md', `${composed}.md`])
          out.acceptable.push('handle' in (await port.look(id, path)));
        const items = paths.map((path) => ({ path, handle: r.row(path).handle }));
        out.failed = (await port.accept(id, items)).failed;
        await until(() => r.row('A.md')?.blocked, 'the second to be blocked');
        out.left = ['a.md', 'A.md', 'two/x.txt', 'Two/y.txt'].map(
          (path) => r.row(path)?.blocked ?? null
        );
        out.after = await as('cone', all);
        out.hidden = await as('cone', 'ls -A /mnt/device/linked | wc -l');
        await r.stop();
        return out;
      },
      { composed, decomposed }
    );
    const why =
      'A folder has this name, a name there differs only in upper and lower case, or a link is on the way.';
    assert.deepEqual(seen.blocked, [
      ['Sub/x.txt', 'clash'],
      [`${composed}-dir/x.txt`, 'clash'],
      [`${composed}.md`, 'clash'],
      ['case.md', 'clash'],
    ]);
    assert.deepEqual(seen.acceptable, [false, false]);
    assert.deepEqual(seen.failed, [
      { path: 'A.md', why },
      { path: 'Two/y.txt', why },
    ]);
    assert.deepEqual(seen.left, [null, 'clash', null, 'clash']);
    const own = seen.before.split('\n');
    assert.equal(own.length, 4);
    assert.ok(
      own.every((line) => line.endsWith(': own')),
      seen.before
    );
    assert.deepEqual(
      seen.after.split('\n').sort(),
      [...own, 'a.md: guest a.md', 'two/x.txt: guest two/x.txt'].sort()
    );
    assert.equal(seen.hidden, '6');
  });

test("another browser of the owner's can accept a guest's files once the page vouches for it; any other link, a watch-only one and the guest see and reach nothing of them, whatever they claim", async (t) => {
  const page = await chrome.page(t);
  await boot(page, { owner: 'mkdir ~/site', guest: 'echo made > a.txt' });
  const seen = await staged(page, 'three devices', async () => {
    const { owner, port, as, until } = r;
    await r.listed('a.txt');
    const { id } = r.folder();
    await port.place(id, '~/site');
    await until(() => r.row('a.txt')?.handle, 'the handle');
    const items = [{ path: 'a.txt', handle: r.row('a.txt').handle }];
    const out = {};
    const links = {
      plain: { pages: false, device: 'cli-1' },
      watching: { pages: false, readOnly: true, guestFiles: true },
      guest: { guest: r.seat, guestFiles: true },
    };
    out.links = {};
    for (const [name, options] of Object.entries(links)) {
      const connect = options.guest ? connectGuest : connectAgent;
      const connection = track(await connect(await owner.port(options)));
      const tries = [];
      for (const claim of [{}, { principal: { kind: 'owner', guestFiles: true } }]) {
        const raw = await openRawLink(await owner.port(options));
        const held = await raw.hold('guest-folders', claim).catch(() => null);
        const called = await held?.callAt(0, [id, items]).catch((error) => ({ error }));
        tries.push([...(held?.granted ?? []), ...(held?.methods ?? []), called?.value ?? null]);
        raw.close();
      }
      const model = { ...connection, ...createAgentModel(connection) };
      out.links[name] = { offered: 'guestFolders' in model, tries };
    }
    out.none = await as('cone', 'ls ~/site');
    const phone = track(
      await connectAgent(await owner.port({ pages: false, device: 'phone-1', guestFiles: true }))
    );
    const folders = createAgentModel(phone).guestFolders;
    await until(() => folders.list()[0]?.changes.length, "the phone's list");
    out.phone = await folders.accept(id, items);
    out.files = await as('cone', 'cat ~/site/a.txt');
    await r.stop();
    return out;
  });
  const nothing = { offered: false, tries: [[null], [null]] };
  assert.deepEqual(seen.links, { plain: nothing, watching: nothing, guest: nothing });
  assert.equal(seen.none, '');
  assert.deepEqual(seen.phone, { failed: [] });
  assert.equal(seen.files, 'made');
});

test("an accepted AGENTS.md counts as the owner's and is used, also over one that isn't, and one that wasn't accepted has no effect", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner:
      'mkdir -p ~/site ~/other; echo OLD-RULE > ~/site/AGENTS.md; chmod -R g+rX ~/site ~/other',
    guest:
      '(echo OLD-RULE; echo TAKEN-RULE) > AGENTS.md; mkdir other; echo LEFT-RULE > other/AGENTS.md',
    steps: [bash("agent ~/site '*' 'First.'; agent ~/other '*' 'Second.'"), answer('Done.')],
    extra: [
      ['scoop-step', JSON.stringify({ answer: 'One.' })],
      ['scoop-step', JSON.stringify({ answer: 'Two.' })],
    ],
  });
  const seen = await staged(page, 'the rules', async () => {
    const { port, model, worker, as } = r;
    await r.listed('AGENTS.md');
    const { id } = r.folder();
    const strange = r.kernel.run(
      ['bash', '-c', 'echo OLD-RULE > /home/cone/site/AGENTS.md; sleep 6'],
      { user: 'cone' }
    );
    await r.until(async () => /OLD/.test(await as('cone', 'cat ~/site/AGENTS.md')), 'the change');
    await port.place(id, '~/site');
    const looked = await port.look(id, 'AGENTS.md');
    const outcome = await port.accept(id, [{ path: 'AGENTS.md', handle: looked.handle }]);
    await strange;
    await model.agent.send(model.agent.active(), 'Go.');
    await r.said('Done.');
    const { port1, port2 } = new MessageChannel();
    const requests = await new Promise((resolve) => {
      port1.onmessage = ({ data }) => resolve(data);
      worker.postMessage({ requests: port2 }, [port2]);
    });
    const rules = (task) =>
      [
        ...new Set(
          requests
            .filter((request) => request.includes(task) && !request.includes('Make them.'))
            .flatMap((request) => request.match(/(?:OLD|TAKEN|LEFT)-RULE/g) ?? [])
        ),
      ].sort();
    const out = { outcome, looked };
    [out.first, out.second] = ['First.', 'Second.'].map(rules);
    out.file = await as('cone', 'cat ~/site/AGENTS.md; ls ~/other');
    await r.stop();
    return out;
  });
  assert.deepEqual(seen.outcome, { failed: [] });
  assert.equal(seen.looked.before, 'OLD-RULE\n');
  assert.deepEqual(seen.first, ['OLD-RULE', 'TAKEN-RULE']);
  assert.deepEqual(seen.second, []);
  assert.equal(seen.file, 'OLD-RULE\nTAKEN-RULE');
});

test("when a guest's seat has ended, also over a restart, its files stay and the owner can go on accepting them for 7 days", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    owner: 'mkdir ~/site',
    guest: 'echo one > a.txt; echo two > b.txt; ln -s a.txt c.txt',
  });
  const seen = await staged(page, 'after the end', async () => {
    const { local, until, as } = r;
    await r.listed('a.txt');
    const { id } = r.folder();
    await r.port.place(id, '~/site');
    await local.control.guestRevoke(r.seat.id, BACKGROUND_CONTEXT);
    await until(() => r.folder()?.state === 'kept' && r.row('a.txt')?.handle, 'the kept folder');
    const take = (path) => r.port.accept(id, [{ path, handle: r.row(path).handle }]);
    const out = { first: await take('a.txt'), folder: r.folder() };
    await r.stop();
    await r.start();
    await until(() => r.row('b.txt')?.handle, 'the folder after the restart');
    out.second = await take('b.txt');
    out.left = r.folder().changes.map(({ path, blocked }) => [path, blocked]);
    out.files = await as('cone', 'cd ~/site; cat a.txt b.txt; ls -A');
    out.theirs = await as('root', `cat /home/${r.user}/a.txt`);
    await r.stop();
    return out;
  });
  assert.deepEqual([seen.first, seen.second], [{ failed: [] }, { failed: [] }]);
  assert.equal(seen.folder.until - seen.folder.seat.ended, 7 * 24 * 60 * 60 * 1000);
  assert.deepEqual(seen.left, [['c.txt', 'link']]);
  assert.equal(seen.files, 'one\ntwo\na.txt\nb.txt');
  assert.equal(seen.theirs, 'one');
});

test('secrets in a file are masked when the owner opens it and written as they are; with a locked vault nothing is shown or accepted, and the list says why', async (t) => {
  const page = await chrome.page(t);
  const value = 'sk-live-0123456789abcdefghij';
  await boot(page, {
    owner: 'mkdir ~/site',
    guest: `echo "key = ${value.slice(0, 8)}""${value.slice(8)}" > a.txt; echo plain > b.txt`,
    extra: [['novault', '']],
    vault: [{ name: 'KEY', value, placeholder: 'fnox_proxy_0123456789abcdef01234567' }],
  });
  const seen = await staged(page, 'the vault', async () => {
    const { port, until, as, vault, local } = r;
    await r.listed('a.txt');
    const { id } = r.folder();
    await port.place(id, '~/site');
    const out = { looked: await port.look(id, 'a.txt'), plain: await port.look(id, 'b.txt') };
    vault.welcome({ scrub: vault.pair, locked: true });
    await until(() => local.vault.value.locked === 'passkey', 'the locked vault');
    out.locked = await port.look(id, 'b.txt');
    await r.again();
    await until(() => r.folder().state === 'failed', 'the reason');
    out.folder = r.folder();
    vault.welcome({ scrub: vault.pair, locked: false });
    await r.listed('a.txt');
    out.done = await port.accept(id, [{ path: 'a.txt', handle: out.looked.handle }]);
    out.file = await as('cone', 'cat ~/site/a.txt');
    await r.stop();
    return out;
  });
  assert.match(seen.looked.after, /^key = fnox_proxy_/);
  assert.equal(seen.looked.redacted, true);
  assert.equal(seen.plain.redacted, undefined);
  assert.deepEqual(
    [seen.locked.before, seen.locked.after, seen.locked.problem, seen.locked.handle],
    [null, null, 'locked', undefined]
  );
  assert.match(seen.folder.note, /Unlock the vault/);
  assert.deepEqual(seen.folder.changes, []);
  assert.deepEqual(seen.done, { failed: [] });
  assert.equal(seen.file, `key = ${value}`);
});
