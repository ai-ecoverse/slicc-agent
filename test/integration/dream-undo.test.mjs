import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings } from './fixtures/dreams.mjs';
import { dreamOf, HOLDING_MV, KB, opening } from './fixtures/write-back.mjs';

const chrome = await launch();
after(() => chrome.close());

const undoing = () => {
  window.stoppedAt = async (given) => {
    window.kb = given.kb;
    await window.bootFolder(given);
    await window.fill(given.files);
    window.holding = { at: given.stop, how: 'before' };
    await window.sh('memory dream', 'cone');
    await when([every(100)], () => window.heldAt(), 'the write-back');
  };
  window.back = async () => {
    await when(
      [every(200)],
      async () => Object.keys(await window.inFolder()).length > 0,
      'the computer'
    );
    return Object.keys(await window.inFolder());
  };
  window.leftAway = async (given) => {
    await window.stoppedAt(given);
    window.letGo();
    window.computer.leave();
    await window.owner.restart();
    await window.ended();
    const row = await window.row();
    window.computer.comeBack();
    return { row, between: await window.back() };
  };
  window.savedLine = async () =>
    (await window.dreams()).split('\n').find((line) => line.startsWith('saved\t'));
  window.inOrder = () =>
    when(
      [every(200)],
      async () => {
        const saved = await window.savedLine();
        const folder = await window.inFolder();
        const hidden = Object.keys(folder).some((path) => path.startsWith('.slicc'));
        return !saved?.includes('not every old file') && !hidden && folder;
      },
      'the folder in order'
    );
  window.titles = async (pattern) => {
    const asked = JSON.stringify(await window.requests()).replaceAll('\\', '');
    const licks = asked.matchAll(/<lick id="([^"]+)"[^>]*title="([^"]*)"/g);
    const titles = [...new Map([...licks].map(([, id, title]) => [id, title])).values()];
    return titles.filter((title) => title.includes(pattern));
  };
};

const opened = opening(chrome, undoing);

const given = ({ dream, ...more }, at) => ({
  kb: KB,
  host: true,
  ...more,
  steps: Array.from({ length: 4 }, () => dreamOf(dream)).flat(),
  prepare: folderSettings([], more.kb),
  extra: [['persist', `/.slicc/test-dream-${at}`]],
});

const RENAMED = {
  names: 'case',
  dream: 'mv sub Sub',
  files: { 'sub/Case.md': 'case', 'sub/deep/Other.md': 'other' },
  stop: 'new/Sub/Case\\.md wiki/',
};

test('dreams: when the linked computer is gone in the middle of a write-back and comes back after SLICC, every line of every note is back in the folder itself, also if SLICC stops once more while it puts them back, and no file SLICC makes there is readable for other accounts on the computer', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the computer that comes back',
    async (given) => {
      const left = await window.leftAway(given);
      const saved = await window.savedLine();
      window.holding = { at: '-undo-.*/back/.* wiki/', how: 'after' };
      await window.owner.restart();
      await when([every(100)], () => window.heldAt(), 'the second stop');
      window.letGo();
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { ...left, saved, folder, created: window.created };
    },
    given(
      {
        dream:
          'echo a > a.md; echo from b >> a.md; echo b > b.md; echo from c >> b.md; echo c > c.md; echo from a >> c.md',
        files: {
          'a.md': 'a\nfrom a',
          'b.md': 'b\nfrom b',
          'c.md': 'c\nfrom c',
        },
        stop: 'new/b\\.md wiki/',
      },
      'away'
    )
  );
  assert.equal(seen.row[0], 'failed');
  assert.match(seen.row[1], /^writing the dream's changes to \/mnt\/kb\/wiki stopped, /);
  assert.match(seen.saved, /\tnot every old file is back in the knowledge base yet/);
  for (const dir of ['/new/', '/back/'])
    assert.ok(seen.created.some(([path]) => path.includes(dir)));
  assert.deepEqual(
    seen.created.filter(([, mode]) => mode & 0o077),
    []
  );
  assert.ok(seen.between.some((path) => path.startsWith('.slicc-dream-in-progress-')));
  assert.deepEqual(seen.folder, {
    'a.md': 'a\nfrom a',
    'b.md': 'b\nfrom b',
    'c.md': 'c\nfrom c',
  });
});

test("dreams: a note that got a removed one's name after the stop stays, the old one goes beside it under the next free name, and a removed note comes back also if another one has the same text", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the note with a new name',
    async (given) => {
      const { between } = await window.leftAway(given);
      await window.sh(
        `cd ${given.kb} && mv c.md a.md && echo mine > "a (before the dream).md"`,
        'cone'
      );
      await window.owner.restart();
      const folder = await window.inOrder();
      const saved = await window.savedLine();
      await window.owner.release();
      return { between: between.filter((path) => !path.startsWith('.')).sort(), folder, saved };
    },
    given(
      {
        dream: 'rm a.md d.md sub/z.md',
        files: { 'a.md': 'a', 'c.md': 'c', 'd.md': 'same', 'twin.md': 'same', 'sub/z.md': 'z' },
        stop: '^rename wiki/sub/z\\.md ',
      },
      'names'
    )
  );
  assert.deepEqual(seen.between, ['c.md', 'sub/z.md', 'twin.md']);
  assert.deepEqual(seen.folder, {
    'a.md': 'c',
    'a (before the dream).md': 'mine',
    'a (before the dream 2).md': 'a',
    'd.md': 'same',
    'twin.md': 'same',
    'sub/z.md': 'z',
  });
  assert.match(seen.saved, /\tput back beside newer files: a \(before the dream 2\)\.md$/);
});

test('dreams: when another folder of the same name is linked after a stop, nothing of the old one is written into it, dreams run there, the cone is told once, and the old folder is put in order when it is back', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the other folder',
    async (given) => {
      const { memoryFolder } = await import('/hostfs-memory.js');
      await window.stoppedAt(given);
      const first = window.computer;
      const second = memoryFolder();
      window.computer = second;
      window.letGo();
      first.leave();
      await window.owner.restart();
      await window.ended();
      await window.sh(
        'mkdir -p /mnt/kb/wiki && cd /mnt/kb/wiki && printf theirs > theirs.md',
        'cone'
      );
      const before = await window.inFolder();
      await window.sh('memory dream', 'cone');
      await window.dreamt('^done\tcone\tkb ');
      const saved = await window.savedLine();
      await when(
        [every(200)],
        async () => (await window.titles('wait for')).length > 0,
        'the message'
      );
      const titles = await window.titles('wait for');
      const other = await window.inFolder();
      window.computer = first;
      first.comeBack();
      second.leave();
      await when([every(200)], async () => 'b.md' in (await window.inFolder()), 'the first folder');
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { before, saved, titles, other, folder };
    },
    given(
      {
        dream: 'rm -f a.md; printf new > new.md',
        files: { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' },
        stop: '^rename wiki/a\\.md ',
      },
      'other'
    )
  );
  assert.deepEqual(seen.before, { 'theirs.md': 'theirs' });
  assert.match(
    seen.saved,
    /\tnot every old file is back, because another folder is there now: .* sudo rm -r \/var\/lib\/slicc\/agent\/dreams\/\S+-saved-\d+$/
  );
  assert.deepEqual(seen.titles, [`Old files of a dream wait for their folder: ${KB}`]);
  assert.deepEqual(seen.other, { 'theirs.md': 'theirs', 'new.md': 'new' });
  assert.deepEqual(seen.folder, { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c', 'new.md': 'new' });
});

test('dreams: when a picked folder is ejected in the middle of a write-back and the same one is picked again, every note is back in it although the kernel sees another source', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder that is picked again',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.pending.pop().insert();
      await window.fill(given.files);
      await window.sh(
        `mkdir -p /usr/local/bin && printf '%s' '${given.mv}' > /usr/local/bin/mv && chmod 755 /usr/local/bin/mv && printf '%s' '${given.hold}' > /tmp/hold && chmod 644 /tmp/hold`
      );
      const source = async () =>
        (
          await window.sh(
            'while read -r source at _; do [ "$at" != /mnt/kb ] || echo "$source"; done < /proc/mounts'
          )
        ).stdout.trim();
      const first = await source();
      await window.closeGate('gate');
      await window.sh('memory dream', 'cone');
      await when(
        [every(200)],
        async () => (await window.sh('test -s /tmp/held')).status === 0,
        'the held step'
      );
      await window.owner.restart();
      await window.kernel.umount('/mnt/kb');
      await window.sh('kill -9 $(cat /tmp/held /var/lib/slicc/agent/dreams/*.pid)');
      await window.ended();
      const row = await window.row();
      await window.mountFolder({ ...given, source: 'fsa:second' });
      await window.pending.pop().insert();
      const between = await window.back();
      const second = await source();
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { sources: [first, second], row: row[0], between, folder };
    },
    given(
      {
        host: false,
        source: 'fsa:first',
        dream: 'rm a.md b.md',
        files: { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c', 'sub/z.md': 'z' },
        hold: '/old',
        mv: HOLDING_MV,
      },
      'again'
    )
  );
  assert.deepEqual(seen.sources, ['fsa:first', 'fsa:second']);
  assert.equal(seen.row, 'failed');
  assert.ok(seen.between.some((path) => path.startsWith('.slicc-dream-in-progress-')));
  assert.deepEqual(seen.folder, { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c', 'sub/z.md': 'z' });
});

test("dreams: as long as a folder doesn't take the old notes back, no dream starts there, the cone is told why, and a later start puts them back", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the notes that wait',
    async (given) => {
      await window.leftAway(given);
      window.refuses = /open .*-undo-.*\/back/;
      await window.owner.restart();
      await window.sh('memory dream', 'cone');
      await when(
        [every(200)],
        async () => (await window.row())[1]?.startsWith('Not every old file'),
        'the refused dream'
      );
      const row = await window.row();
      await when(
        [every(200)],
        async () => (await window.titles("can't run")).length > 0,
        'the message'
      );
      const titles = await window.titles("can't run");
      window.refuses = undefined;
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { row, titles, folder };
    },
    given(RENAMED, 'waits')
  );
  assert.equal(seen.row[0], 'failed');
  assert.match(
    seen.row[1],
    /^Not every old file was back in \/mnt\/kb\/wiki: .* They are in SAVED\/files\.$/
  );
  assert.deepEqual(seen.titles, [`A knowledge-base dream can't run: ${KB}`]);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(seen.folder).map(([path, text]) => [path.replace(/^sub\//i, ''), text])
    ),
    { 'Case.md': 'case', 'deep/Other.md': 'other' }
  );
});

test('dreams: the command memory dreams prints gets a note back although its folder is gone, asks once, leaves the note alone when that is refused, and the cone can change it', async (t) => {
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
      files: { 'a.md': 'a', 'my notes/on a trip.md': 'trip' },
      kb: '/home/cone/kb',
      steps: dreamOf('rm -r "my notes"; printf " longer" >> a.md'),
      prepare: folderSettings([], '/home/cone/kb'),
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
