import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings, folders, helpers, keyOf, tool } from './fixtures/dreams.mjs';

const chrome = await launch();
after(() => chrome.close());

const KB = '/mnt/kb/wiki';
const NFC = 'caf\u00e9.md';
const NFD = 'cafe\u0301.md';

const gate = () => {
  const CHANGES = ['mkdir', 'unlink', 'rmdir', 'rename', 'setattr'];
  const pathOf = ({ path, from, to }) => (from ? `${from} ${to}` : path);
  const asked = ({ op, name, body }) => {
    if (op === 'write') return 'write';
    if (op !== 'call') return undefined;
    const changes = CHANGES.includes(name) || (name === 'open' && (body.create || body.truncate));
    return changes ? `${name} ${pathOf(body)}` : undefined;
  };
  window.changes = [];
  window.holding = undefined;
  window.refuses = undefined;
  let release;
  window.heldAt = () => release !== undefined;
  window.letGo = () => {
    release?.();
    release = undefined;
  };
  const answered = async (data, inner) => {
    const what = asked(data);
    if (!what) return undefined;
    window.changes.push(what);
    if (window.refuses?.test(what)) return { code: 'EINVAL', message: 'the name is not allowed' };
    if (!window.holding || !new RegExp(window.holding.at).test(what)) return undefined;
    const { how } = window.holding;
    window.holding = undefined;
    await new Promise((resolve) => {
      release = resolve;
    });
    if (how === 'late') return undefined;
    if (how === 'after') inner.postMessage({ ...data, id: `after ${data.id}` });
    return { code: 'EIO', message: 'the linked computer stopped' };
  };
  window.linked = (connect) => async () => {
    window.computer = connect;
    const grant = await connect();
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = async ({ data }) => {
      const error = await answered(data, grant.port);
      if (error) port1.postMessage({ id: data.id, error });
      else grant.port.postMessage(data);
    };
    grant.port.onmessage = ({ data }) => {
      if (!String(data.id).startsWith('after ')) port1.postMessage(data);
    };
    grant.port.addEventListener('close', () => port1.close());
    return { ...grant, port: port2 };
  };
  window.fill = (files) => {
    const lines = Object.entries(files).map(
      ([path, text]) => `mkdir -p -- "$(dirname -- '${path}')" && printf '%s' '${text}' > '${path}'`
    );
    return window.sh(
      [`rm -rf ${window.kb} && mkdir -p ${window.kb} && cd ${window.kb}`, ...lines].join(' && '),
      'cone'
    );
  };
  const read = async (root) => {
    const script = `shopt -s globstar nullglob dotglob; cd ${root} 2>/dev/null && for path in **/*; do [ ! -f "$path" ] || printf '%s\\0%s\\0' "$path" "$(cat -- "$path")"; done`;
    const parts = (await window.sh(script)).stdout.split('\0');
    const files = {};
    for (let at = 0; at + 1 < parts.length; at += 2) files[parts[at]] = parts[at + 1];
    return files;
  };
  window.inFolder = () => read(window.kb);
  window.inSaved = async () => {
    const [dir] = (
      await window.sh('ls -d /var/lib/slicc/agent/dreams/*-saved-* | tail -n 1')
    ).stdout
      .trim()
      .split('\n');
    return dir ? read(`${dir}/files`) : {};
  };
  window.ended = () =>
    window.dreamt(`(?<![^])(?![^]*^(running|queued)\t)[^]*^\\w+\tcone\tkb `, { idle: true });
  window.dreamOnce = async (given) => {
    window.kb = given.kb;
    await window.bootFolder(given);
    await window.fill(given.files);
    window.refuses = given.refuses && new RegExp(given.refuses);
    await window.sh('memory dream', 'cone');
    await window.ended();
    const out = {
      row: await window.row(),
      folder: await window.inFolder(),
      saved: await window.inSaved(),
      listed: await window.dreams(),
    };
    await window.owner.release();
    return out;
  };
  window.row = async () =>
    (await window.dreams())
      .split('\n')
      .find((line) => /^\w+\tcone\tkb /.test(line))
      .split('\t')
      .filter((_part, at) => at === 0 || at === 4)
      .map((part) => part.replace(/\S+-saved-\d+/, 'SAVED'));
};

const opened = async (t, ...more) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, gate, ...more]) await page.init(init);
  await page.goto('/');
  return page;
};

const dreamOf = (command) => [tool('bash', { command }), { answer: 'Filed.' }];

const RENAMES = [
  'mv sub/Case.md sub/case.md',
  'mv sub/Edit.md sub/edit.md; echo " more" >> sub/edit.md',
  'mv folder Folder',
  'mv sub/Move.md sub/note.md',
].join('; ');
const RENAMED = {
  'sub/Case.md': 'case',
  'sub/Edit.md': 'edit',
  'folder/one.md': 'one',
  'folder/two.md': 'two',
  'sub/Move.md': 'move',
};
const AFTER = {
  'sub/case.md': 'case',
  'sub/edit.md': 'edit more',
  'Folder/one.md': 'one',
  'Folder/two.md': 'two',
  'sub/note.md': 'move',
};

for (const [names, what, more, before, after] of [
  [
    'case',
    'ignores case',
    'mv a.md c.md; mv b.md a.md; mv c.md b.md',
    { 'a.md': 'a', 'b.md': 'b' },
    { 'a.md': 'b', 'b.md': 'a' },
  ],
  [
    'case and form',
    'ignores case and how an accent is stored',
    `mv '${NFC}' '${NFD}'`,
    { [NFC]: 'accent' },
    { [NFD]: 'accent' },
  ],
  [
    undefined,
    'tells case apart',
    'mv a.md c.md; mv A.md a.md; mv c.md A.md',
    { 'a.md': 'a', 'A.md': 'A' },
    { 'a.md': 'A', 'A.md': 'a' },
  ],
])
  test(`dreams: in a linked folder that ${what}, files a dream renames only in case, moves and swaps are all there under their new names, and the old ones are saved`, async (t) => {
    const page = await opened(t);
    const seen = await staged(page, 'the renamed files', (given) => window.dreamOnce(given), {
      kb: KB,
      names,
      host: true,
      steps: dreamOf(`${RENAMES}; ${more}`),
      files: { ...RENAMED, ...before },
      prepare: folderSettings([]),
    });
    assert.deepEqual(seen.row, ['done', 'Filed.']);
    assert.deepEqual(seen.folder, { ...AFTER, ...after });
    assert.deepEqual(seen.saved, { ...RENAMED, ...before });
    assert.match(seen.listed, /^saved\tkb \/mnt\/kb\/wiki\t\S+\t\/var\/lib\/\S+-saved-\d+$/m);
  });

test("dreams: a name a linked folder can't hold is named as not written, and then the dream removes nothing", async (t) => {
  const page = await opened(t);
  const seen = await staged(page, 'the refused names', (given) => window.dreamOnce(given), {
    kb: KB,
    host: true,
    refuses: String.raw`/(aux\.md|end\.)$`,
    steps: dreamOf('mv note.md aux.md; echo new > "end."; echo fine > fine.md; rm gone.md'),
    files: { 'note.md': 'note', 'gone.md': 'gone' },
    prepare: folderSettings([]),
  });
  const [state, note] = seen.row;
  assert.equal(state, 'done');
  assert.match(
    note,
    /^Filed\. Not written, because \/mnt\/kb\/wiki can't hold .*: aux\.md, end\.\. /
  );
  assert.match(
    note,
    /no old text was removed, and these are as before: gone\.md, note\.md\. The files as they were before are in SAVED for 30 days\./
  );
  assert.deepEqual(seen.folder, { 'note.md': 'note', 'gone.md': 'gone', 'fine.md': 'fine' });
});

const MIXED = {
  steps: dreamOf(
    'mv note-5.md moved.md; echo new > new.md; echo more >> old.md; rm gone.md; mv sub/Case.md sub/case.md'
  ),
  files: { 'note-5.md': 'five', 'old.md': 'old', 'gone.md': 'gone', 'sub/Case.md': 'case' },
  after: { 'moved.md': 'five', 'new.md': 'new', 'old.md': 'oldmore', 'sub/case.md': 'case' },
};
const STOPS = [
  ['the new contents are put aside', 'write', 'before'],
  ['an edited file is replaced', 'new/old\\.md wiki/old', 'after'],
  ['a moved file appears', 'new/moved\\.md wiki/', 'before'],
  ['a new file appears', 'new/new\\.md wiki/', 'after'],
  ['the old name of a renamed file goes', 'wiki/sub/Case\\.md .*old/', 'after'],
  ['the new name of a renamed file appears', 'new/sub/case\\.md wiki/', 'before'],
  ['a removed file goes', 'wiki/gone\\.md .*old/', 'after'],
  ['the old name of a moved file goes', 'wiki/note-5\\.md .*old/', 'before'],
  ['the last leftovers go', 'unlink .*old/note-5\\.md', 'after'],
];

for (const [what, at, how] of STOPS)
  test(`dreams: a write-back into a linked folder that stops while ${what} is finished after a restart and loses nothing`, async (t) => {
    const page = await opened(t);
    const seen = await staged(
      page,
      'the stopped write-back',
      async (given) => {
        window.kb = given.kb;
        await window.bootFolder(given);
        await window.fill(given.files);
        window.holding = given.stop;
        await window.sh('memory dream', 'cone');
        await when([every(100)], () => window.heldAt(), 'the stop');
        await window.owner.restart();
        window.letGo();
        await window.ended();
        const out = {
          row: await window.row(),
          folder: await window.inFolder(),
          saved: await window.inSaved(),
        };
        await window.owner.release();
        return out;
      },
      {
        ...MIXED,
        kb: KB,
        names: 'case',
        host: true,
        stop: { at, how },
        prepare: folderSettings([]),
        extra: [['persist', '/.slicc/test-dream-stop']],
      }
    );
    assert.deepEqual(seen, { row: ['done', 'Filed.'], folder: MIXED.after, saved: MIXED.files });
  });

const HOLDING_MV = [
  '#!/bin/bash',
  'PATH=/usr/bin',
  'case "$*" in *"$(< /tmp/hold)"*)',
  '  if [ ! -e /tmp/held ]; then echo $$ > /tmp/held; cat /tmp/gate; exit 1; fi',
  'esac',
  'exec mv "$@"',
].join('\n');

for (const kb of ['/home/cone/kb', '/srv/kb'])
  for (const [what, hold] of [
    ['a moved file appears', '/new//moved.md'],
    ['an edited file is replaced', '/new//old.md'],
    ['the old names go', '/note-5.md'],
  ])
    test(`dreams: a write-back into ${kb} that is killed while ${what} is finished after a restart and loses nothing`, async (t) => {
      const page = await opened(t);
      const seen = await staged(
        page,
        'the killed write-back',
        async (given) => {
          window.kb = given.kb;
          await window.boot(given.steps, 'enforce', given.prepare, given.extra);
          await when(
            [every(200)],
            async () =>
              (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
            'the cone user'
          );
          await window.sh(
            `mkdir -p /usr/local/bin ${given.kb} && chown cone:cone ${given.kb} && printf '%s' '${given.mv}' > /usr/local/bin/mv && chmod 755 /usr/local/bin/mv && printf '%s' '${given.hold}' > /tmp/hold && chmod 644 /tmp/hold`
          );
          const lines = Object.entries(given.files).map(
            ([path, text]) => `mkdir -p "$(dirname '${path}')" && printf '%s' '${text}' > '${path}'`
          );
          await window.sh(`cd ${given.kb} && ${lines.join(' && ')}`, 'cone');
          await window.closeGate('gate');
          await window.sh('memory dream', 'cone');
          await when(
            [every(200)],
            async () => (await window.sh('test -s /tmp/held')).status === 0,
            'the held step'
          );
          await window.owner.restart();
          await window.sh('kill -9 $(cat /tmp/held /var/lib/slicc/agent/dreams/*.pid)');
          await window.ended();
          const out = {
            row: await window.row(),
            folder: await window.inFolder(),
            saved: await window.inSaved(),
          };
          await window.owner.release();
          return out;
        },
        {
          ...MIXED,
          kb,
          hold,
          mv: HOLDING_MV,
          prepare: folderSettings([], kb),
          extra: [['persist', '/.slicc/test-dream-killed']],
        }
      );
      assert.deepEqual(seen, { row: ['done', 'Filed.'], folder: MIXED.after, saved: MIXED.files });
    });

const KEPT = 'Kept as changed in /mnt/kb/wiki during the dream:';
const WAITS = 'So no old text was removed, and these are as before:';
const SAVED =
  'The files as they were before are in SAVED for 30 days. The next dream files these turns again.';

test("dreams: the next dream is told which files the last one couldn't write and why, and after it has written everything the one after that isn't", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the next dreams',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      window.refuses = /\/aux\.md$/;
      const rounds = [];
      for (let n = 0; n < 3; n++) {
        await window.sh('memory dream', 'cone');
        await window.ended();
        rounds.push((await window.row())[1].split('.')[0]);
      }
      const asked = new Map();
      for (const { messages } of await window.requests()) {
        const text = JSON.stringify(messages.findLast(({ role }) => role === 'user'));
        const left = text.includes("The last dream couldn't write");
        if (text.includes('you were asked to dream'))
          asked.set(text, (left && /aux\.md \([^)]*\)/.exec(text)?.[0]) || '');
      }
      const folder = await window.inFolder();
      await window.owner.release();
      return { rounds, told: [...asked.values()], folder };
    },
    {
      kb: KB,
      host: true,
      steps: [
        ...dreamOf('mv note.md aux.md'),
        ...dreamOf('mv note.md auxiliary.md'),
        ...dreamOf('echo last > last.md'),
      ],
      files: { 'note.md': 'note' },
      prepare: folderSettings([]),
    }
  );
  assert.deepEqual(seen.told, [
    '',
    "aux.md (the folder can't hold a file of that name, or not beside one with almost the same name: use another name)",
    '',
  ]);
  assert.deepEqual(seen.rounds, ['Filed', 'Filed', 'Filed']);
  assert.deepEqual(seen.folder, { 'auxiliary.md': 'note', 'last.md': 'last' });
});

test('dreams: a paragraph a dream moves into a note the owner changes meanwhile stays where it was, a note that only gets longer is written, and the message names the saved folder', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the moved paragraph',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copied = '/var/lib/slicc/agent/dreams/*/bundle/c.md';
      await window.atWork(`cat ${copied}`, 'c\nmore\n', 'dream at work');
      await window.sh(`echo mine >> ${given.kb}/b.md`, 'cone');
      await window.openGate('looked');
      await window.ended();
      const out = {
        row: await window.row(),
        folder: await window.inFolder(),
        saved: await window.inSaved(),
      };
      await window.owner.release();
      return out;
    },
    {
      kb: KB,
      host: true,
      steps: dreamOf('echo stays > a.md; echo moves >> b.md; echo more >> c.md; cat /tmp/looked'),
      files: { 'a.md': 'stays\nmoves\n', 'b.md': 'b\n', 'c.md': 'c\n' },
      prepare: folderSettings([]),
    }
  );
  assert.deepEqual(seen.row, ['done', `Filed. ${KEPT} b.md. ${WAITS} a.md. ${SAVED}`]);
  assert.deepEqual(seen.folder, { 'a.md': 'stays\nmoves', 'b.md': 'b\nmine', 'c.md': 'c\nmore' });
  assert.equal(seen.saved['a.md'], 'stays\nmoves');
});

test('dreams: a listed bundle everybody can enter, which an earlier version had opened to the dream, is dreamt over as a copy too: the dream can write only that, and the old files are saved', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the open bundle',
    async (given) => {
      window.kb = given.kb;
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      await window.kernel.users.add({ name: given.user });
      await window.sh(
        `echo a > ${given.kb}/a.md; chown -R cone:${given.user} ${given.kb}; chmod -R g+rwX ${given.kb}`
      );
      const earlier = (await window.sh(`echo x >> ${given.kb}/a.md`, given.user)).status;
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      await window.atWork(
        'cat /var/lib/slicc/agent/dreams/*/bundle/new.md',
        'new\n',
        'dream at work'
      );
      const during = await window.inFolder();
      const direct = (await window.sh(`echo x >> ${given.kb}/a.md`, given.user)).status;
      await window.openGate('looked');
      await window.ended();
      const out = {
        earlier,
        during,
        direct,
        row: await window.row(),
        folder: await window.inFolder(),
        saved: await window.inSaved(),
      };
      await window.owner.release();
      return out;
    },
    {
      kb: '/srv/kb',
      user: `dream-${keyOf('/srv/kb')}`,
      steps: dreamOf('echo new > new.md; echo more >> a.md; cat /tmp/looked'),
      prepare: `mkdir -p /srv/kb && ${folderSettings([], '/srv/kb')}`,
    }
  );
  assert.deepEqual(seen, {
    earlier: 0,
    during: { 'a.md': 'a\nx' },
    direct: 1,
    row: ['done', 'Filed.'],
    folder: { 'a.md': 'a\nx\nmore', 'new.md': 'new' },
    saved: { 'a.md': 'a\nx' },
  });
});

test('dreams: hidden files in a bundle are neither shown to a dream nor changed by it, and one it makes is named as not written, so nothing is removed', async (t) => {
  const page = await opened(t);
  const seen = await staged(page, 'the hidden files', (given) => window.dreamOnce(given), {
    kb: KB,
    host: true,
    steps: dreamOf(
      'ls -A > shown.md; ls -A sub >> shown.md; echo edited > sub/.hidden.md; rm -r sub/gone; mv note.md .note.md'
    ),
    files: {
      '.obsidian/app.json': 'app',
      'sub/.hidden.md': 'hidden',
      'sub/gone/.keep': 'keep',
      'sub/gone/old.md': 'old',
      'note.md': 'note',
    },
    prepare: folderSettings([]),
  });
  assert.deepEqual(seen.row, [
    'done',
    `Filed. Links and hidden files aren't written: .note.md, sub/.hidden.md. ${WAITS} note.md, sub/gone/old.md. ${SAVED}`,
  ]);
  assert.deepEqual(seen.folder, {
    '.obsidian/app.json': 'app',
    'sub/.hidden.md': 'hidden',
    'sub/gone/.keep': 'keep',
    'sub/gone/old.md': 'old',
    'note.md': 'note',
    'shown.md': 'note.md\nshown.md\nsub\ngone',
  });
});

test('dreams: a file that is new, changed or gone in the folder while a dream runs or is written back stays as it is, is named, and then nothing is removed, also when SLICC restarts meanwhile', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the busy folder',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.closeGate('looked');
      window.holding = { at: 'write', how: 'late' };
      await window.sh('memory dream', 'cone');
      const copied = '/var/lib/slicc/agent/dreams/*/bundle/moved.md';
      await window.atWork(`cat ${copied}`, 'five', 'dream at work');
      await window.sh(
        `echo mine > ${given.kb}/both.md; echo theirs > ${given.kb}/moved.md`,
        'cone'
      );
      window.letGo();
      window.holding = { at: 'write', how: 'late' };
      await window.openGate('looked');
      await when([every(100)], () => window.heldAt(), 'the write-back');
      await window.sh(`rm ${given.kb}/vanished.md`, 'cone');
      await window.owner.restart();
      window.letGo();
      await window.ended();
      const out = { row: await window.row(), folder: await window.inFolder() };
      await window.owner.release();
      return out;
    },
    {
      kb: KB,
      host: true,
      steps: dreamOf(
        'echo dreamt > both.md; echo dreamt > edited.md; echo more >> longer.md; echo dreamt > vanished.md; mv note-5.md moved.md; cat /tmp/looked'
      ),
      files: {
        'both.md': 'old',
        'edited.md': 'old',
        'longer.md': 'old\n',
        'vanished.md': 'old',
        'note-5.md': 'five',
      },
      prepare: folderSettings([]),
      extra: [['persist', '/.slicc/test-dream-busy']],
    }
  );
  assert.deepEqual(seen.row, [
    'done',
    `Filed. ${KEPT} both.md, moved.md, vanished.md. ${WAITS} edited.md, note-5.md. ${SAVED}`,
  ]);
  assert.deepEqual(seen.folder, {
    'both.md': 'mine',
    'edited.md': 'old',
    'longer.md': 'old\nmore',
    'moved.md': 'theirs',
    'note-5.md': 'five',
  });
});

const AWAY = {
  'a file renamed only in case': {
    names: 'case',
    dream: 'mv sub/Case.md sub/case.md',
    files: { 'sub/Case.md': 'case' },
    stop: 'new/sub/case\\.md wiki/',
    after: { 'sub/Case.md': 'case' },
  },
  'a folder renamed only in case': {
    names: 'case',
    dream: 'mv sub Sub',
    files: { 'sub/Case.md': 'case', 'sub/deep/Other.md': 'other' },
    stop: 'new/Sub/Case\\.md wiki/',
    after: { 'Sub/Case.md': 'case', 'Sub/deep/Other.md': 'other' },
  },
  'lines moved between three notes': {
    dream:
      'echo a > a.md; echo from b >> a.md; echo b > b.md; echo from c >> b.md; echo c > c.md; echo from a >> c.md',
    files: { 'a.md': 'a\nfrom a', 'b.md': 'b\nfrom b', 'c.md': 'c\nfrom c' },
    stop: 'new/b\\.md wiki/',
    after: { 'a.md': 'a\nfrom a', 'b.md': 'b\nfrom b', 'c.md': 'c\nfrom c' },
  },
};

const away = () => {
  window.leftAway = async (given) => {
    window.kb = given.kb;
    await window.bootFolder(given);
    await window.fill(given.files);
    window.holding = { at: given.stop, how: 'before' };
    await window.sh('memory dream', 'cone');
    await when([every(100)], () => window.heldAt(), 'the write-back');
    window.computer.leave();
    await window.owner.restart();
    window.letGo();
    await window.ended();
    const row = await window.row();
    window.computer.comeBack();
    await when(
      [every(200)],
      async () => Object.keys(await window.inFolder()).length > 0,
      'the computer'
    );
    return { row, between: Object.keys(await window.inFolder()) };
  };
  window.inOrder = () =>
    when(
      [every(200)],
      async () => {
        const saved = (await window.dreams())
          .split('\n')
          .find((line) => line.startsWith('saved\t'));
        const folder = await window.inFolder();
        const hidden = Object.keys(folder).some((path) => path.startsWith('.slicc'));
        return !saved?.includes('not every old file') && !hidden && folder;
      },
      'the folder in order'
    );
};

const awayGiven = ({ dream, ...given }, at) => ({
  ...given,
  kb: KB,
  host: true,
  steps: dreamOf(dream),
  prepare: folderSettings([]),
  extra: [['persist', `/.slicc/test-dream-${at}`]],
});

for (const [what, given] of Object.entries(AWAY))
  test(`dreams: when the linked computer is gone in the middle of ${what} and comes back after SLICC, every note is back in the folder itself, also if SLICC stops once more while it puts them back`, async (t) => {
    const page = await opened(t, away);
    const seen = await staged(
      page,
      'the computer that comes back',
      async (given) => {
        const left = await window.leftAway(given);
        const listed = await window.dreams();
        window.holding = { at: '-undo/back/.* wiki/', how: 'after' };
        await window.owner.restart();
        await when([every(100)], () => window.heldAt(), 'the second stop');
        await window.owner.restart();
        window.letGo();
        const folder = await window.inOrder();
        await window.owner.release();
        return { ...left, listed, folder };
      },
      awayGiven(given, 'away')
    );
    assert.equal(seen.row[0], 'failed');
    assert.match(seen.row[1], /^writing the dream's changes to \/mnt\/kb\/wiki stopped, /);
    assert.match(seen.listed, /^saved\t.*\tnot every old file is back in the knowledge base yet/m);
    assert.ok(seen.between.some((path) => path.startsWith('.slicc-dream-in-progress-')));
    assert.deepEqual(seen.folder, given.after);
  });

test("dreams: a note that can't go back because somebody else's file has its name goes beside it under the next free name, and memory dreams names it", async (t) => {
  const page = await opened(t, away);
  const seen = await staged(
    page,
    'the note beside',
    async (given) => {
      await window.leftAway(given);
      await window.sh(
        `cd ${given.kb} && mkdir -p sub && echo theirs > sub/Case.md && echo mine > "sub/Case (before the dream).md"`,
        'cone'
      );
      await window.owner.restart();
      const folder = await window.inOrder();
      const listed = await window.dreams();
      await window.owner.release();
      return { folder, listed };
    },
    awayGiven(AWAY['a folder renamed only in case'], 'beside')
  );
  const byName = Object.fromEntries(
    Object.entries(seen.folder).map(([path, text]) => [path.replace(/^sub\//i, ''), text])
  );
  assert.deepEqual(byName, {
    'Case.md': 'theirs',
    'Case (before the dream).md': 'mine',
    'Case (before the dream 2).md': 'case',
    'deep/Other.md': 'other',
  });
  assert.match(
    seen.listed,
    /^saved\t.*\tput back beside newer files: [Ss]ub\/Case \(before the dream 2\)\.md$/m
  );
});

test('dreams: a note the owner gives the name of a removed one after the stop is never replaced by it, and a removed note comes back also if another one has the same text', async (t) => {
  const page = await opened(t, away);
  const seen = await staged(
    page,
    'the note with a new name',
    async (given) => {
      const { between } = await window.leftAway(given);
      await window.sh(`cd ${given.kb} && mv c.md a.md`, 'cone');
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { between: between.filter((path) => !path.startsWith('.')).sort(), folder };
    },
    awayGiven(
      {
        dream: 'rm a.md d.md sub/z.md',
        files: { 'a.md': 'a', 'c.md': 'c', 'd.md': 'same', 'twin.md': 'same', 'sub/z.md': 'z' },
        stop: '^rename wiki/sub/z\\.md ',
      },
      'new-name'
    )
  );
  assert.deepEqual(seen, {
    between: ['c.md', 'sub/z.md', 'twin.md'],
    folder: {
      'a.md': 'c',
      'a (before the dream).md': 'a',
      'd.md': 'same',
      'twin.md': 'same',
      'sub/z.md': 'z',
    },
  });
});

for (const [kb, host] of [
  ['/home/cone/kb', false],
  [KB, true],
])
  test(`dreams: the command memory dreams prints gets a note back into ${kb} although its folder is gone, and the cone can change it`, async (t) => {
    const page = await opened(t);
    const seen = await staged(
      page,
      'the note that is fetched',
      async (given) => {
        window.kb = given.kb;
        let asked = 0;
        window.approve = async () => {
          asked += 1;
          return asked === 1 ? 'deny' : 'once';
        };
        await window.bootFolder(given);
        await window.fill(given.files);
        await window.sh('memory dream', 'cone');
        await window.ended();
        const listed = await window.dreams();
        const [, command] = /To get one back, .*: (saved=.*)$/m.exec(listed);
        const [, dir] = /^saved\t.*\t(\S+-saved-\d+)/m.exec(listed);
        const of = (file) =>
          command
            .replace('<saved folder>', dir)
            .replace('<knowledge base>', given.kb)
            .replace('<file>', file);
        const ran = async (script) => (await window.sh(script, 'cone')).status === 0;
        const denied = [await ran(of('a.md')), await window.inFolder()];
        const got = [await ran(of('a.md')), await ran(of('my notes/on a trip.md'))];
        const back = await window.inFolder();
        const changed = await ran(`printf ' more' >> '${given.kb}/my notes/on a trip.md'`);
        const folder = await window.inFolder();
        await window.owner.release();
        return { denied, got, back, changed, folder, asked };
      },
      {
        kb,
        host,
        files: { 'a.md': 'a', 'my notes/on a trip.md': 'trip' },
        steps: dreamOf('rm -r "my notes"; printf " longer" >> a.md'),
        prepare: folderSettings([], kb),
      }
    );
    assert.deepEqual(seen, {
      denied: [false, { 'a.md': 'a longer' }],
      got: [true, true],
      back: { 'a.md': 'a', 'my notes/on a trip.md': 'trip' },
      changed: true,
      folder: { 'a.md': 'a', 'my notes/on a trip.md': 'trip more' },
      asked: 3,
    });
  });

test("dreams: as long as a folder doesn't take the old notes back, no dream starts there, the cone is told why once, and a later start puts them back", async (t) => {
  const page = await opened(t, away);
  const seen = await staged(
    page,
    'the notes that wait',
    async (given) => {
      await window.leftAway(given);
      window.refuses = /open .*-undo\/back/;
      await window.owner.restart();
      const notes = [];
      for (let n = 0; n < 2; n++) {
        const before = (await window.dreams()).split('\n')[0];
        await window.sh('memory dream', 'cone');
        await when(
          [every(200)],
          async () => {
            const now = (await window.dreams()).split('\n')[0];
            return now.startsWith('failed\t') && now !== before;
          },
          `the refused dream ${n}`
        );
        notes.push((await window.row())[1]);
      }
      const told = async () => {
        const asked = JSON.stringify(await window.requests()).replaceAll('\\', '');
        const licks = asked.matchAll(/<lick id="([^"]+)"[^>]*title="([^"]*can't run[^"]*)"/g);
        return [...new Map([...licks].map(([, id, title]) => [id, title])).values()];
      };
      await when([every(200)], async () => (await told()).length > 0, 'the message');
      const titles = await told();
      window.refuses = undefined;
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { notes, titles, folder };
    },
    awayGiven(AWAY['a folder renamed only in case'], 'waits')
  );
  for (const note of seen.notes)
    assert.match(
      note,
      /^Not every old file was back in \/mnt\/kb\/wiki: .* They are in SAVED\/files\.$/
    );
  assert.deepEqual(seen.titles, [`A knowledge-base dream can't run: ${KB}`]);
  assert.deepEqual(seen.folder, AWAY['a folder renamed only in case'].after);
});

const FAILING = {
  cp: ['*-saved-*', 'save'],
  mv: ['*"-t /home/cone/kb/ "*|*" -T "*"/home/cone/kb/sub/"*', 'move'],
};
const failing = ([name, [when, mode]]) =>
  [
    '#!/bin/bash',
    `if [ "$(< /tmp/fail)" = ${mode} ]; then case "$*" in ${when}) echo "no space left" >&2; exit 1 ;; esac; fi`,
    `PATH=/usr/bin exec ${name} "$@"`,
  ].join('\n');

test("dreams: when the old files can't be saved nothing is written, and when a new file can't be put in place the old ones are back before the next dream; the cone is told each time", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the failing write-backs',
    async (given) => {
      window.kb = given.kb;
      await window.boot(given.steps, 'enforce', given.prepare);
      await when(
        [every(200)],
        async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
        'the cone user'
      );
      await window.sh('mkdir -p /usr/local/bin; echo no > /tmp/fail; chmod 644 /tmp/fail');
      for (const [name, text] of given.shims)
        await window.sh(
          `printf '%s' '${text}' > /usr/local/bin/${name} && chmod 755 /usr/local/bin/${name}`
        );
      await window.fill(given.files);
      const rounds = [];
      const licks = () =>
        window.agent
          .messages()
          .filter(({ role }) => role === 'lick')
          .map(({ title }) => title);
      const answers = () => JSON.stringify(window.agent.messages()).split('I see.').length - 1;
      for (const mode of ['save', 'move', 'no']) {
        await window.sh(`echo ${mode} > /tmp/fail`);
        await window.sh('memory dream', 'cone');
        await window.ended();
        rounds.push({ row: await window.row(), folder: await window.inFolder() });
        if (mode !== 'no')
          await when(
            [changed, every(200)],
            () => answers() === rounds.length,
            `the answer to the message ${JSON.stringify([rounds, licks(), answers()])}`
          );
      }
      const told = licks();
      await window.owner.release();
      return { rounds, told };
    },
    {
      kb: '/home/cone/kb',
      steps: [
        ...dreamOf('rm -r sub; echo flat > sub'),
        { answer: 'I see.' },
        ...dreamOf('rm -r sub; echo flat > sub'),
        { answer: 'I see.' },
        ...dreamOf('echo next > next.md'),
      ],
      shims: Object.entries(FAILING).map((one) => [one[0], failing(one)]),
      files: { 'sub/one.md': 'one' },
      prepare: folderSettings([], '/home/cone/kb'),
    }
  );
  const [save, move, next] = seen.rounds;
  assert.equal(save.row[0], 'skipped');
  assert.match(
    save.row[1],
    /^the dream's changes weren't written to \/home\/cone\/kb: .*no space left/
  );
  assert.deepEqual(save.folder, { 'sub/one.md': 'one' });
  assert.equal(move.row[0], 'failed');
  assert.match(move.row[1], /stopped, .*no space left.* are in SAVED for 30 days/);
  assert.deepEqual(next, {
    row: ['done', 'Filed.'],
    folder: { 'next.md': 'next', 'sub/one.md': 'one' },
  });
  assert.deepEqual(
    seen.told,
    Array(2).fill("A dream couldn't write all its changes: /home/cone/kb")
  );
});
