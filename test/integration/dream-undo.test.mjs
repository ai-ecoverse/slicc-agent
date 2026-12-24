import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings, keyOf } from './fixtures/dreams.mjs';
import { dreamOf, KB, opening } from './fixtures/write-back.mjs';

const chrome = await launch();
after(() => chrome.close());

const undoing = () => {
  window.stopped = async (given) => {
    window.kb = given.kb;
    await window.bootFolder(given);
    await window.pending.pop()?.insert();
    await window.fill(given.now);
    await window.sh(given.stopped);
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
  window.linkedAgain = (path) =>
    when([every(200)], async () => path in (await window.inFolder()), 'the linked computer');
  window.titles = async (pattern) => {
    const asked = JSON.stringify(await window.requests()).replaceAll('\\', '');
    const licks = asked.matchAll(/<lick id="([^"]+)"[^>]*title="([^"]*)"/g);
    const titles = [...new Map([...licks].map(([, id, title]) => [id, title])).values()];
    return titles.filter((title) => title.includes(pattern));
  };
};

const opened = opening(chrome, undoing);

const given = ({ dream = 'true', ...more }, at) => ({
  kb: KB,
  host: true,
  ...more,
  steps: Array.from({ length: 4 }, () => dreamOf(dream)).flat(),
  prepare: folderSettings([], more.kb),
  extra: [['persist', `/.slicc/test-dream-${at}`]],
});

const sha = (text) => createHash('sha256').update(text).digest('hex');
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;

const stopped = ({ old, rest = {}, dreamt = {}, ...more }, at) => {
  const source = more.host === false ? 'fsa:before' : 'device/kb';
  const key = keyOf(KB);
  const texts = [...Object.values(dreamt), ...Object.values(old)];
  const script = [
    'set -e',
    `cd /var/lib/slicc/agent/dreams 2>/dev/null || { mkdir -p /var/lib/slicc/agent/dreams && cd /var/lib/slicc/agent/dreams; }`,
    'at=$(date +%s)',
    `saved=$PWD/${key}-saved-$at name=.slicc-dream-in-progress-${key}-undo-$at`,
    'mkdir -p hidden "$saved/files"',
    ...Object.entries(old).map(
      ([path, text]) =>
        `mkdir -p "$(dirname "$saved/files/"${quoted(path)})" && printf %s ${quoted(text)} > "$saved/files/"${quoted(path)}`
    ),
    `printf '%s\\n' ${texts.map(sha).join(' ')} > "$saved/made"`,
    `: > "$saved/rest"`,
    ...Object.entries(rest).map(
      ([path, text]) => `printf '%s\\0' ${quoted(`${sha(text)} ./${path}`)} >> "$saved/rest"`
    ),
    `: > "$saved/list"; printf '%s\\n' ${KB} > "$saved/folder"; : > "$saved/complete"`,
    `printf '%s\\n' undo cone ${source} ${KB} "$saved" > "hidden/$name"`,
    `sudo -u cone -- mkdir ${KB}/"$name"`,
  ].join('\n');
  return { ...given(more, at), now: { ...rest, ...more.now }, stopped: script };
};

test('dreams: when a linked folder is gone in the middle of a write-back and is there again after SLICC, every line of every note is back in it, and no file SLICC makes there is readable for other accounts on the computer', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder that comes back',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      window.holding = { at: given.stop, how: 'before' };
      await window.sh('memory dream', 'cone');
      await when([every(100)], () => window.heldAt(), 'the write-back');
      await window.owner.restart();
      await window.kernel.umount('/mnt/kb');
      window.letGo();
      await window.ended();
      const row = await window.row();
      await window.mountFolder(given);
      const between = await window.inFolder();
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { row, between, folder, created: window.created };
    },
    given(
      {
        dream:
          'echo a > a.md; echo from b >> a.md; echo b > b.md; echo from c >> b.md; echo c > c.md; echo from a >> c.md',
        files: { 'a.md': 'a\n\nfrom a', 'b.md': 'b\nfrom b', 'c.md': 'c\nfrom c' },
        stop: 'new/b\\.md wiki/',
      },
      'away'
    )
  );
  assert.equal(seen.row[0], 'failed');
  assert.match(
    seen.row[1],
    /^writing the dream's changes to \/mnt\/kb\/wiki stopped, .*: the folder isn't open\. /
  );
  assert.equal(seen.between['a.md'], 'a\nfrom b');
  assert.deepEqual(seen.folder, {
    'a.md': 'a\n\nfrom a',
    'b.md': 'b\nfrom b',
    'c.md': 'c\nfrom c',
  });
  for (const dir of ['/new/', '/back/'])
    assert.ok(seen.created.some(([path]) => path.includes(dir)));
  assert.deepEqual(
    seen.created.filter(([, mode]) => mode & 0o077),
    []
  );
});

test('dreams: when SLICC stops while it puts old notes back, a folder a dream had renamed only in case has them all after the next start', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the second stop',
    async (given) => {
      await window.stopped(given);
      window.holding = { at: '-undo-.*/back/.* wiki/', how: 'after' };
      await window.owner.restart();
      await when([every(100)], () => window.heldAt(), 'the second stop');
      window.letGo();
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return folder;
    },
    stopped(
      {
        names: 'case',
        old: { 'sub/Case.md': 'case', 'sub/deep/Other.md': 'other' },
        now: { 'Sub/Case.md': 'case, changed' },
        dreamt: { 'Sub/Case.md': 'case, changed' },
        rest: { 'a.md': 'a' },
      },
      'again'
    )
  );
  assert.deepEqual(seen, { 'a.md': 'a', 'Sub/Case.md': 'case', 'Sub/deep/Other.md': 'other' });
});

test("dreams: a note that got a removed one's name after the stop stays, the old one goes beside it under the next free name, and a note is put back also if no line of it is missing", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the note with a new name',
    async (given) => {
      await window.stopped(given);
      await window.sh(`cd ${given.kb} && mv c.md a.md`, 'cone');
      await window.owner.restart();
      const folder = await window.inOrder();
      const saved = await window.savedLine();
      await window.owner.release();
      return { folder, saved };
    },
    stopped(
      {
        old: { 'a.md': 'a', 'd.md': 'same', 'twice.md': 'x\ny\nx' },
        now: { 'a (before the dream).md': 'mine', 'twice.md': 'x\ny' },
        dreamt: { 'twice.md': 'x\ny' },
        rest: { 'c.md': 'c', 'twin.md': 'same' },
      },
      'names'
    )
  );
  assert.deepEqual(seen.folder, {
    'a.md': 'c',
    'a (before the dream).md': 'mine',
    'a (before the dream 2).md': 'a',
    'd.md': 'same',
    'twin.md': 'same',
    'twice.md': 'x\ny\nx',
  });
  assert.match(seen.saved, /\tput back beside newer files: a \(before the dream 2\)\.md$/);
});

const OTHER = {
  old: { 'a.md': 'a' },
  rest: { 'b.md': 'b', 'c.md': 'c' },
};

test('dreams: when another folder of the same name is linked after a stop, nothing of the old one is written into it, dreams run there, and the cone is told', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the other folder',
    async (given) => {
      await window.stopped(given);
      await window.fill({ 'theirs.md': 'theirs' });
      await window.sh('memory dream', 'cone');
      await window.ended();
      const [state] = await window.row();
      await when(
        [every(200)],
        async () => (await window.titles('wait for')).length > 0,
        'the message'
      );
      const titles = await window.titles('wait for');
      const out = {
        state,
        titles,
        saved: await window.savedLine(),
        folder: await window.inFolder(),
      };
      await window.owner.release();
      return out;
    },
    stopped({ ...OTHER, dream: 'printf new > new.md' }, 'other')
  );
  assert.equal(seen.state, 'done');
  assert.deepEqual(seen.titles, [`Old files of a dream wait for their folder: ${KB}`]);
  assert.match(
    seen.saved,
    /\tnot every old file is back, because another folder is there now: .* sudo rm -r \/var\/lib\/slicc\/agent\/dreams\/\S+-saved-\d+$/
  );
  assert.deepEqual(seen.folder, { 'theirs.md': 'theirs', 'new.md': 'new' });
});

test('dreams: when the right folder is linked again after another one of the same name, its old notes are back in it', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the right folder',
    async (given) => {
      const { memoryFolder } = await import('/hostfs-memory.js');
      const link = async (computer) => {
        await window.kernel.umount('/mnt/kb');
        window.computer = computer;
        await window.mountFolder(given);
      };
      await window.stopped(given);
      const right = window.computer;
      await link(memoryFolder());
      await window.fill({ 'theirs.md': 'x' });
      await window.owner.restart();
      await when(
        [every(200)],
        async () => (await window.savedLine()).includes('another folder'),
        'the look at it'
      );
      const other = await window.inFolder();
      await link(right);
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return { other, folder };
    },
    stopped(OTHER, 'right')
  );
  assert.deepEqual(seen, {
    other: { 'theirs.md': 'x' },
    folder: { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' },
  });
});

test('dreams: a picked folder that was ejected after a stop and picked again is the same one, although the kernel sees another source', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder that is picked again',
    async (given) => {
      await window.stopped(given);
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return folder;
    },
    stopped(
      { host: false, source: 'fsa:again', old: { 'a.md': 'a' }, now: { 'b.md': 'b' } },
      'picked'
    )
  );
  assert.deepEqual(seen, { 'a.md': 'a', 'b.md': 'b' });
});

const REFUSED = { old: { 'a.md': 'a' }, rest: { 'b.md': 'b' } };

test("dreams: as long as a folder doesn't take the old notes back, no dream starts there, and the cone is told why", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the refused dream',
    async (given) => {
      await window.stopped(given);
      window.refuses = /open .*-undo-.*\/back/;
      await window.sh('memory dream', 'cone');
      await window.ended();
      const row = await window.row();
      await when(
        [every(200)],
        async () => (await window.titles("can't run")).length > 0,
        'the message'
      );
      const out = { row, titles: await window.titles("can't run"), notes: await window.inFolder() };
      await window.owner.release();
      return out;
    },
    stopped(REFUSED, 'refused')
  );
  assert.equal(seen.row[0], 'failed');
  assert.match(
    seen.row[1],
    /^Not every old file was back in \/mnt\/kb\/wiki: .* They are in SAVED\/files\.$/
  );
  assert.deepEqual(seen.titles, [`A knowledge-base dream can't run: ${KB}`]);
  assert.deepEqual(seen.notes, { 'b.md': 'b' });
});

test("dreams: old notes a folder didn't take at one start are back after a later one", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the later start',
    async (given) => {
      await window.stopped(given);
      const refuses = /open .*-undo-.*\/back/;
      window.refuses = refuses;
      await window.owner.restart();
      await when(
        [every(200)],
        () => window.changes.some((one) => refuses.test(one)),
        'the refusal'
      );
      window.refuses = undefined;
      await window.owner.restart();
      const folder = await window.inOrder();
      await window.owner.release();
      return folder;
    },
    stopped(REFUSED, 'later')
  );
  assert.deepEqual(seen, { 'a.md': 'a', 'b.md': 'b' });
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
