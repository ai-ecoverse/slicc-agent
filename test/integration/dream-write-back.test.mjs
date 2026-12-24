import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings, keyOf } from './fixtures/dreams.mjs';
import { dreamOf, KB, KEPT, opening, SAVED, WAITS } from './fixtures/write-back.mjs';

const chrome = await launch();
after(() => chrome.close());

const opened = opening(chrome);
const NFC = 'caf\u00e9.md';
const NFD = 'cafe\u0301.md';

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
