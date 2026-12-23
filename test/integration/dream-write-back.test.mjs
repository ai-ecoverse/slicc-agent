import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings, folders, helpers, tool } from './fixtures/dreams.mjs';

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
      .filter((_part, at) => at === 0 || at === 4);
};

const opened = async (t) => {
  const page = await chrome.page(t);
  for (const init of [helpers, folders, gate]) await page.init(init);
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
  assert.match(note, /nothing was removed, and these are as before: gone\.md, note\.md\./);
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
        'echo dreamt > both.md; echo dreamt > edited.md; echo dreamt > vanished.md; mv note-5.md moved.md; cat /tmp/looked'
      ),
      files: { 'both.md': 'old', 'edited.md': 'old', 'vanished.md': 'old', 'note-5.md': 'five' },
      prepare: folderSettings([]),
      extra: [['persist', '/.slicc/test-dream-busy']],
    }
  );
  assert.deepEqual(seen.row, [
    'done',
    'Filed. Kept as changed in /mnt/kb/wiki during the dream: both.md, moved.md, vanished.md. So nothing was removed, and these are as before: note-5.md. The next dream files these turns again.',
  ]);
  assert.deepEqual(seen.folder, {
    'both.md': 'mine',
    'edited.md': 'dreamt',
    'moved.md': 'theirs',
    'note-5.md': 'five',
  });
});

test('dreams: a write-back that stops because the linked computer is gone keeps the old files where the note says, and once the computer is back, a start puts the folder in order', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the computer that comes back',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      window.holding = { at: 'new/sub/case\\.md wiki/', how: 'before' };
      await window.sh('memory dream', 'cone');
      await when([every(100)], () => window.heldAt(), 'the write-back');
      window.computer.leave();
      await window.owner.restart();
      window.letGo();
      await window.ended();
      const row = await window.row();
      const [place] = /\/var\/lib\/\S+-saved-\d+/.exec(row[1]) ?? [];
      const saved = (await window.sh(`cat ${place}/files/sub/Case.md`)).stdout;
      window.computer.comeBack();
      await when(
        [every(200)],
        async () => Object.keys(await window.inFolder()).length > 0,
        'the computer'
      );
      const between = await window.inFolder();
      await window.owner.restart();
      await when(
        [every(200)],
        async () => {
          const paths = Object.keys(await window.inFolder());
          return paths.length > 0 && !paths.some((path) => path.startsWith('.slicc'));
        },
        'the folder in order'
      );
      const folder = await window.inFolder();
      await window.owner.release();
      return { row, saved, between, folder };
    },
    {
      kb: KB,
      names: 'case',
      host: true,
      steps: dreamOf('mv sub/Case.md sub/case.md'),
      files: { 'sub/Case.md': 'case' },
      prepare: folderSettings([]),
      extra: [['persist', '/.slicc/test-dream-gone']],
    }
  );
  assert.equal(seen.row[0], 'failed');
  assert.match(seen.row[1], /^writing the dream's changes to \/mnt\/kb\/wiki stopped, /);
  assert.equal(seen.saved, 'case');
  assert.ok(Object.keys(seen.between).some((path) => path.startsWith('.slicc-dream-in-progress-')));
  assert.deepEqual(seen.folder, { 'sub/Case.md': 'case' });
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
  assert.match(
    move.row[1],
    /stopped, .*no space left.* are in \/var\/lib\/\S+-saved-\d+ for 30 days/
  );
  assert.deepEqual(next, {
    row: ['done', 'Filed.'],
    folder: { 'next.md': 'next', 'sub/one.md': 'one' },
  });
  assert.deepEqual(
    seen.told,
    Array(2).fill("A dream couldn't write all its changes: /home/cone/kb")
  );
});
