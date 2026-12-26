import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings, keyOf, QUIET } from './fixtures/dreams.mjs';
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
  window.hiddenIn = async () =>
    (await window.sh(`ls -A ${window.kb}`)).stdout
      .split('\n')
      .filter((name) => name.startsWith('.slicc'));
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

const stopped = (
  { old, rest = {}, dreamt = {}, state = 'undo', since = '$(date +%s)', ...more },
  at
) => {
  const kb = more.kb ?? KB;
  const mounted = more.host === false ? 'fsa:before' : 'device/kb';
  const source = kb === KB ? mounted : "''";
  const key = keyOf(kb);
  const texts = [...Object.values(dreamt), ...Object.values(old)];
  const script = [
    'set -e',
    `cd /var/lib/slicc/agent/dreams 2>/dev/null || { mkdir -p /var/lib/slicc/agent/dreams && cd /var/lib/slicc/agent/dreams; }`,
    `at=${since}`,
    `saved=$PWD/${key}-saved-$at name=.slicc-dream-in-progress-${key}-undo-$at`,
    'mkdir -p hidden "$saved/files"',
    ...Object.entries(old).map(
      ([path, text]) =>
        `mkdir -p "$(dirname "$saved/files/"${quoted(path)})" && printf %s ${quoted(text)} > "$saved/files/"${quoted(path)}`
    ),
    `printf '%s\\0' ${texts.map(sha).join(' ')} > "$saved/made"`,
    `: > "$saved/rest"`,
    ...Object.entries(rest).map(
      ([path, text]) => `printf '%s\\0' ${quoted(`${sha(text)} ./${path}`)} >> "$saved/rest"`
    ),
    `: > "$saved/list"; printf '%s\\n' ${kb} > "$saved/folder"; : > "$saved/complete"`,
    `printf '%s\\0' ${state} cone ${source} ${kb} "$saved" end > "hidden/$name"`,
    `sudo -u cone -- mkdir ${kb}/"$name"`,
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

test("dreams: a note that got a removed one's name or a line of its owner after the stop stays, the old one goes beside it under the next free name unless its whole text is still there, and a note is put back also if no line of it is missing", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the note with a new name',
    async (given) => {
      await window.stopped(given);
      await window.sh(
        `cd ${given.kb} && mv c.md a.md && printf '\\nmine' >> longer.md && printf '\\nmine' >> short.md`,
        'cone'
      );
      await window.owner.restart();
      const folder = await window.inOrder();
      const saved = await window.savedLine();
      await window.owner.release();
      return { folder, saved };
    },
    stopped(
      {
        old: {
          'a.md': 'a',
          'd.md': 'same',
          'twice.md': 'x\ny\nx',
          'short.md': 'x\ny\nx',
          'longer.md': 'l',
        },
        now: {
          'a (before the dream).md': 'mine',
          'twice.md': 'x\ny',
          'short.md': 'x\ny',
          'longer.md': 'l',
        },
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
    'short.md': 'x\ny\nmine',
    'short (before the dream).md': 'x\ny\nx',
    'longer.md': 'l\nmine',
  });
  assert.match(seen.saved, /\tput back beside newer files: .*a \(before the dream 2\)\.md/);
  assert.match(seen.saved, /\tput back beside newer files: .*short \(before the dream\)\.md/);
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

const SOON = `mkdir -p /etc/slicc/agent /mnt/kb && printf '%s' '${JSON.stringify({
  ...QUIET,
  dream: { idleMinutes: 0.03, memory: false, bundles: [] },
})}' > /etc/slicc/agent/settings.json`;

test("dreams: what a finished dream left in a folder that wasn't there at a start is removed when it is there and the cone has been quiet", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the leftovers',
    async (given) => {
      await window.stopped(given);
      await window.kernel.umount('/mnt/kb');
      await window.owner.restart();
      await (await window.owner.connect()).prompt('Go on.');
      await window.mountFolder(given);
      const between = await window.sh(`ls -A ${given.kb}`);
      await when(
        [every(200)],
        async () => !(await window.sh(`ls -A ${given.kb}`)).stdout.includes('.slicc'),
        'the folder tidy'
      );
      const folder = await window.inFolder();
      await window.owner.release();
      return { between: between.stdout, folder };
    },
    {
      ...stopped(
        { state: 'settled', old: {}, now: { 'b.md': 'b' }, dreamt: { 'b.md': 'b' } },
        'tidy'
      ),
      prepare: SOON,
    }
  );
  assert.match(seen.between, /\.slicc-dream-in-progress-/);
  assert.deepEqual(seen.folder, { 'b.md': 'b' });
});

test("dreams: a hidden folder in the cone's home that SLICC can't look for at one start isn't taken for gone, and goes at the next one", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder it could not look for',
    async (given) => {
      let refused = 0;
      let refusing = false;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const looks = data?.op === 'spawn' && /\[ -d '[^']*-undo-/.test(data.argv.at(-1));
          if (refusing && looks) {
            refused += 1;
            port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
          } else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      await window.stopped(given);
      refusing = true;
      await window.owner.restart();
      await when([every(100)], () => refused > 0, 'the look');
      await window.agent.ready();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      refusing = false;
      const between = await window.hiddenIn();
      await window.owner.restart();
      await when(
        [every(200)],
        async () => (await window.hiddenIn()).length === 0,
        'the folder tidy'
      );
      const folder = await window.inFolder();
      await window.owner.release();
      return { between: between.length, folder };
    },
    stopped(
      {
        kb: '/home/cone/kb',
        state: 'settled',
        old: {},
        now: { 'b.md': 'b' },
        dreamt: { 'b.md': 'b' },
      },
      'look'
    )
  );
  assert.deepEqual(seen, { between: 1, folder: { 'b.md': 'b' } });
});

test("dreams: when the command that removes a dream's copy fails once, the next look removes it, so that the dream doesn't count as still running", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the copy that stays',
    async (given) => {
      let ending = false;
      let refused = 0;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          ending ||= script.includes(".result'.part");
          if (ending && !refused && /rm -f -- '[^']*\/ready'/.test(script)) {
            refused += 1;
            port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
          } else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.sh('memory dream', 'cone');
      await window.ended();
      await when(
        [every(200)],
        async () =>
          (await window.sh(`[ -e /var/lib/slicc/agent/dreams/${given.key} ]`)).status !== 0,
        'the copy to go'
      );
      const row = await window.row();
      await window.owner.release();
      return { row, refused };
    },
    {
      ...given({ kb: '/home/cone/kb', dream: 'echo x > a.md', files: { 'a.md': 'a' } }, 'remove'),
      key: keyOf('/home/cone/kb'),
    }
  );
  assert.deepEqual(seen, { row: ['done', 'Filed.'], refused: 1 });
});

test("dreams: when a cone is put away while its dream is at work, and the commands that remove the dream's copy fail, the next look removes it without a new start", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the cone that is put away',
    async (given) => {
      let ending = false;
      let refused = 0;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          if (ending && refused < 2 && /rm -f -- '[^']*\/ready'/.test(script)) {
            refused += 1;
            port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
          } else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copy = `/var/lib/slicc/agent/dreams/${given.key}`;
      await window.atWork(`cat ${copy}/bundle/a.md`, 'x\n', 'the dream');
      ending = true;
      await window.connection.control.freeze('cone', BACKGROUND_CONTEXT);
      await when(
        [every(200)],
        async () => (await window.sh(`[ -e ${copy} ]`)).status !== 0,
        'the copy to go'
      );
      const [state] = (await window.dreams()).split('\t');
      const folder = await window.inFolder();
      await window.openGate('looked');
      await window.owner.release();
      return { refused, state, folder };
    },
    {
      ...given(
        {
          kb: '/home/cone/kb',
          dream: 'echo x > a.md; cat /tmp/looked',
          files: { 'a.md': 'a' },
        },
        'away'
      ),
      extra: [],
      key: keyOf('/home/cone/kb'),
    }
  );
  assert.deepEqual(seen, { refused: 2, state: 'aborted', folder: { 'a.md': 'a' } });
});

test("dreams: when the end of a finished dream can't be recorded at first, its changes stay and it isn't undone later", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the end that is recorded late',
    async (given) => {
      const refused = [];
      let ending = false;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          ending ||= script.includes('/done.part');
          const what =
            (script.includes("'settled'") && 'record') ||
            (/rm -f -- '[^']*\/done'/.test(script) && 'done');
          if (ending && what && !refused.includes(what)) {
            refused.push(what);
            port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
          } else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.sh('memory dream', 'cone');
      await window.ended();
      const [state] = await window.row();
      await window.owner.restart();
      await when([every(200)], async () => (await window.hiddenIn()).length === 0, 'the tidying');
      const folder = await window.inFolder();
      await window.owner.release();
      return { refused, state, folder };
    },
    given({ kb: '/home/cone/kb', dream: 'echo x > a.md', files: { 'a.md': 'a' } }, 'end-late')
  );
  assert.deepEqual(seen, { refused: ['record', 'done'], state: 'done', folder: { 'a.md': 'x' } });
});

for (const [at, skip, where] of [
  ['at the first look', 0, 'kb'],
  ['at the look before the first change', 2, 'kb'],
  ["in both of SLICC's copies", 0, 'base bundle'],
])
  test(`dreams: notes that can't be read ${at} are looked at again before they count as changed`, async (t) => {
    const page = await opened(t);
    const seen = await staged(
      page,
      'the notes that are read later',
      async (given) => {
        window.kb = given.kb;
        await window.bootFolder(given);
        await window.sh(
          `mkdir -p /usr/local/bin; printf '%s' '${given.sums}' > /usr/local/bin/sha256sum; chmod 755 /usr/local/bin/sha256sum`
        );
        await window.fill(given.files);
        await window.sh('memory dream', 'cone');
        await window.ended();
        const out = {
          row: await window.row(),
          folder: await window.inFolder(),
          looks: Number((await window.sh(`wc -l < /tmp/${given.where}`)).stdout),
        };
        await window.owner.release();
        return out;
      },
      {
        ...given({ kb: '/home/cone/kb', dream: 'echo x > a.md', files: { 'a.md': 'a' } }, 'unread'),
        where: where.split(' ')[0],
        sums: [
          '#!/bin/bash',
          'PATH=/usr/bin; name=${PWD##*/} n=0; [ ! -e "/tmp/$name" ] || n=$(wc -l < "/tmp/$name")',
          `if [[ " ${where} " == *" $name "* ]]; then echo x >> "/tmp/$name"; [ "$n" -lt ${skip} ] || [ "$n" -ge ${skip + 2} ] || exit 1; fi`,
          'exec sha256sum "$@"',
        ].join('\n'),
      }
    );
    assert.ok(seen.looks >= skip + 2);
    assert.deepEqual([seen.row, seen.folder], [['done', 'Filed.'], { 'a.md': 'x' }]);
  });

test("dreams: when SLICC can't even look for its hidden folder for a while after a finished dream, the dream is done and says nothing about old files, and a later look tidies up", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder that is not found',
    async (given) => {
      let ended = false;
      let refusing = true;
      let refused = 0;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          ended ||= script.includes('/done.part');
          if (ended && refusing && /if \[ -d '[^']*\/\.slicc-dream/.test(script)) {
            refused += 1;
            port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
          } else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.sh('memory dream', 'cone');
      await window.ended();
      const row = await window.row();
      const between = Object.keys(await window.inFolder()).filter((path) => !path.startsWith('.'));
      const saved = await window.savedLine();
      refusing = false;
      await window.owner.restart();
      await when([every(200)], async () => (await window.hiddenIn()).length === 0, 'the tidying');
      const folder = await window.inFolder();
      await window.owner.release();
      return { refused, row, between, folder, saved };
    },
    given(
      {
        dream: 'rm gone.md; mv old.md new.md',
        files: { 'a.md': 'a', 'gone.md': 'gone', 'old.md': 'text' },
      },
      'not-found'
    )
  );
  assert.ok(seen.refused >= 3);
  assert.deepEqual(seen.row, ['done', 'Filed.']);
  assert.doesNotMatch(seen.saved, /not every old file/);
  assert.match(seen.saved, /\tSLICC still has to tidy up after this dream/);
  assert.deepEqual(seen.between.sort(), ['a.md', 'new.md']);
  assert.deepEqual(seen.folder, { 'a.md': 'a', 'new.md': 'text' });
});

test("dreams: when SLICC can't read its hidden folder after a finished dream, a removed note stays removed and a renamed one isn't there twice, and the next look tidies up", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder that is not read',
    async (given) => {
      let unread = 0;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          const looks = /\/\.slicc-dream[^']*\/old'/.test(script) && script.includes('hashed()');
          if (looks && !unread) {
            unread += 1;
            const argv = [...data.argv.slice(0, -1), `sha256sum() { return 1; }\n${script}`];
            port.postMessage({ ...data, argv }, ports);
          } else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.sh('memory dream', 'cone');
      await window.ended();
      const row = await window.row();
      await when([every(200)], async () => (await window.hiddenIn()).length === 0, 'the tidying');
      const folder = await window.inFolder();
      await window.owner.release();
      return { unread, row, folder };
    },
    given(
      {
        dream: 'rm gone.md; mv old.md new.md',
        files: { 'a.md': 'a', 'gone.md': 'gone', 'old.md': 'text' },
      },
      'unread'
    )
  );
  assert.deepEqual(seen, {
    unread: 1,
    row: ['done', 'Filed.'],
    folder: { 'a.md': 'a', 'new.md': 'text' },
  });
});

test("dreams: what a finished dream left in the cone's home because SLICC couldn't look for it goes at the look 5 minutes later, without a start, a quiet cone or another dream", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the look in the home 5 minutes later',
    async (given) => {
      let ended = false;
      let refusing = true;
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          ended ||= script.includes('/done.part');
          if (ended && refusing && /if \[ -d '[^']*\/\.slicc-dream/.test(script))
            port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
          else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.sh('memory dream', 'cone');
      await window.ended();
      const row = await window.row();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      refusing = false;
      const between = (await window.hiddenIn()).length > 0;
      await when(
        [every(500)],
        async () => {
          window.worker.postMessage({ over: 300_000 });
          return (await window.hiddenIn()).length === 0;
        },
        'the look 5 minutes later'
      );
      const folder = await window.inFolder();
      const saved = await window.savedLine();
      await window.owner.release();
      return { row, between, folder, tidy: !saved.includes('tidy up') };
    },
    {
      ...given(
        { kb: '/home/cone/kb', dream: 'rm gone.md', files: { 'a.md': 'a', 'gone.md': 'gone' } },
        'five-minutes'
      ),
      extra: [
        ['persist', '/.slicc/test-dream-five-minutes'],
        ['waits', '1'],
      ],
    }
  );
  assert.deepEqual(seen, {
    row: ['done', 'Filed.'],
    between: true,
    folder: { 'a.md': 'a' },
    tidy: true,
  });
});

test('dreams: when a note in the hidden folder can never be read again, memory dreams and the next dream name both folders and what helps, and once the hidden one is moved away dreams start there again', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the folder that is never read',
    async (given) => {
      let ended = false;
      let looks = [];
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          ended ||= script.includes('/done.part');
          if (ended && looks && script.includes('echo "$key"'))
            return looks.push(() => port.postMessage(data, ports));
          const reads = /\/\.slicc-dream[^']*\/old'/.test(script) && script.includes('hashed()');
          if (!reads) return port.postMessage(data, ports);
          const argv = [...data.argv.slice(0, -1), `sha256sum() { return 1; }\n${script}`];
          port.postMessage({ ...data, argv }, ports);
        };
        port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
        return port2;
      };
      const dreamt = async () => {
        await window.sh('memory dream', 'cone');
        await window.ended();
        return window.row();
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      const first = await dreamt();
      const [name] = await window.hiddenIn();
      const early = await window.savedLine();
      const closed =
        'shopt -s nullglob; set -- /var/lib/slicc/agent/dreams/hidden/.slicc-dream-in-progress-*-undo-*; echo $#';
      const records = (await window.sh(closed)).stdout.trim();
      await when([every(100)], () => looks.length > 0, 'the look after the dream');
      for (const look of looks) look();
      looks = undefined;
      await when(
        [every(200)],
        async () => (await window.sh(closed)).stdout.trim() === '0',
        'the closed record gone'
      );
      const saved = await window.savedLine();
      const second = await dreamt();
      const moved = await window.sh(`mv ${given.kb}/${name} /mnt/kb/moved`, 'cone');
      const third = await dreamt();
      const after = await window.savedLine();
      const folder = await window.inFolder();
      await window.owner.release();
      return {
        name,
        first,
        early,
        records,
        saved,
        second,
        moved: moved.code,
        third,
        after,
        folder,
      };
    },
    given({ dream: 'rm -f gone.md', files: { 'a.md': 'a', 'gone.md': 'gone' } }, 'never-read')
  );
  const helps = (dir) =>
    `move ${KB}/${seen.name} out of the knowledge base, or remove it if its files are exactly the same in ${dir}/files: a note somebody changed`;
  assert.deepEqual(seen.first, ['done', 'Filed.']);
  assert.equal(seen.records, '1');
  for (const line of [seen.early, seen.saved])
    assert.ok(line.includes(helps(line.split('\t')[3])), line);
  assert.equal(seen.second[0], 'failed');
  assert.ok(seen.second[1].includes(helps('SAVED')));
  assert.doesNotMatch(`${seen.saved} ${seen.second[1]}`, /not every old file/i);
  assert.deepEqual(seen.third, ['done', 'Filed.']);
  assert.doesNotMatch(seen.after, /tidy up/);
  assert.deepEqual(seen.folder, { 'a.md': 'a' });
});

test("dreams: a look for left-over copies that began before a dream doesn't remove that dream's copy", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the look that is late',
    async (given) => {
      let held;
      let released = false;
      const looked = [];
      window.guard = (port) => {
        const { port1, port2 } = new MessageChannel();
        const asked = new Set();
        port1.onmessage = ({ data, ports }) => {
          const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
          if (released && script.includes(given.key)) asked.add(data.id);
          if (!held && script.includes('=~ ^[0-9a-f]')) held = () => port.postMessage(data, ports);
          else port.postMessage(data, ports);
        };
        port.onmessage = ({ data, ports }) => {
          if (asked.delete(data?.id)) looked.push(data.id);
          port1.postMessage(data, ports);
        };
        return port2;
      };
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await when([every(50)], () => held !== undefined, 'the look at the start');
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copy = `/var/lib/slicc/agent/dreams/${given.key}`;
      await window.atWork(`cat ${copy}/bundle/a.md`, 'new\n', 'the dream');
      released = true;
      held();
      await when([every(50)], () => looked.length > 0, 'the late look');
      await window.dreams();
      const kept = (await window.sh(`[ -e ${copy}/ready ]`)).status === 0;
      await window.openGate('looked');
      await window.ended();
      const out = { kept, row: await window.row(), folder: await window.inFolder() };
      await window.owner.release();
      return out;
    },
    {
      ...given(
        {
          kb: '/home/cone/kb',
          dream: 'echo new > a.md; cat /tmp/looked',
          files: { 'a.md': 'a' },
        },
        'late'
      ),
      extra: [],
      key: keyOf('/home/cone/kb'),
    }
  );
  assert.deepEqual(seen, { kept: true, row: ['done', 'Filed.'], folder: { 'a.md': 'new' } });
});

test("dreams: a dream's copy that is left over although no dream runs is removed at the next start, and keeps no old note from going back", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the copy that is left over',
    async (given) => {
      await window.stopped(given);
      const copy = `/var/lib/slicc/agent/dreams/${given.key}`;
      await window.sh(`mkdir -p ${copy}/bundle ${copy}/base && : > ${copy}/ready`);
      await window.owner.restart();
      const folder = await window.inOrder();
      await when(
        [every(200)],
        async () => (await window.sh(`[ -e ${copy} ]`)).status !== 0,
        'the copy to go'
      );
      await window.owner.release();
      return folder;
    },
    { ...stopped({ old: { 'a.md': 'a' }, rest: { 'b.md': 'b' } }, 'copy'), key: keyOf(KB) }
  );
  assert.deepEqual(seen, { 'a.md': 'a', 'b.md': 'b' });
});

const HOME = '/home/cone/kb';

test('dreams: a record of old notes that was cut off lets no dream start there, is named, and keeps its saved folder however old that is, while dreams elsewhere run', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the record that was cut off',
    async (given) => {
      await window.stopped(given);
      await window.sh(
        'at=$(echo /var/lib/slicc/agent/dreams/hidden/.slicc-*) && head -c 24 "$at" > /tmp/cut && cat /tmp/cut > "$at"'
      );
      await window.sh(`mkdir -p ${given.other} && echo x > ${given.other}/x.md`, 'cone');
      await window.owner.restart();
      await window.sh('memory dream', 'cone');
      await window.ended();
      const rows = (await window.dreams())
        .split('\n')
        .filter((line) => line.includes('\tcone\tkb '))
        .map((line) => line.split('\t'));
      const out = {
        rows: Object.fromEntries(rows.map(([state, , kb, , note]) => [kb, [state, note]])),
        saved: await window.savedLine(),
        kept: await window.inSaved(),
        folder: Object.keys(await window.inFolder()),
      };
      await window.owner.release();
      return out;
    },
    {
      ...stopped({ old: { 'a.md': 'a' }, rest: { 'b.md': 'b' }, since: '1700000000' }, 'cut'),
      other: HOME,
      prepare: `mkdir -p /etc/slicc/agent /mnt/kb && printf '%s' '${JSON.stringify({
        ...QUIET,
        dream: { idleMinutes: 0, memory: false, bundles: [KB, HOME] },
      })}' > /etc/slicc/agent/settings.json`,
    }
  );
  assert.deepEqual(seen.rows[`kb ${HOME}`], ['done', 'Filed.']);
  const [state, note] = seen.rows[`kb ${KB}`];
  assert.equal(state, 'failed');
  assert.match(
    note,
    /\/dreams\/hidden\/\.slicc-dream-in-progress-\w+-undo-1700000000, which says where they go, can't be read; if none is missing, remove it\./
  );
  assert.match(seen.saved, /-saved-1700000000\tnot every old file is back/);
  assert.deepEqual(seen.kept, { 'a.md': 'a' });
  assert.ok(seen.folder.includes('b.md') && !seen.folder.includes('a.md'));
});

const disk = async (page) => {
  const origin = await page.evaluate(() => location.origin);
  await page.expose('askSpace', async ({ left }) => {
    const usage = await page.evaluate(async () => (await navigator.storage.estimate()).usage);
    const quotaSize = left === null ? undefined : usage + left;
    await page.send('Storage.overrideQuotaForOrigin', {
      origin,
      ...(quotaSize ? { quotaSize } : {}),
    });
    await page.evaluate(() => {
      window.spaceAsked = false;
    });
  });
  await page.evaluate(() => {
    window.space = async (left = null) => {
      window.spaceAsked = true;
      window.askSpace(JSON.stringify({ left }));
      await when([every(20)], () => !window.spaceAsked, 'the disk');
    };
  });
};

for (const [what, at, note] of [
  [
    'before the first change',
    '^mkdir wiki/\\.slicc-dream\\S*-undo-',
    /^the dream's changes weren't written to \/mnt\/kb\/wiki: /,
  ],
  ['between two changes', 'new/b\\.md wiki/', /Not every old file was back in \/mnt\/kb\/wiki: /],
])
  test(`dreams: when SLICC's disk gets full ${what}, the dream fails and every note is as before once there is space again`, async (t) => {
    const page = await opened(t);
    await disk(page);
    const seen = await staged(
      page,
      'the full disk',
      async (given) => {
        window.kb = given.kb;
        await window.bootFolder(given);
        await window.fill(given.files);
        window.holding = { at: given.at, how: 'late' };
        await window.sh('memory dream', 'cone');
        await when([every(50)], () => window.heldAt(), 'the write-back');
        await window.space(0);
        window.letGo();
        await when(
          [every(200)],
          async () =>
            (await window.sh(`[ -e /var/lib/slicc/agent/dreams/${given.key} ]`)).status !== 0,
          'the end of the write-back'
        );
        await window.space();
        await window.ended();
        const row = await window.row();
        await window.owner.restart();
        const folder = await window.inOrder();
        await window.owner.release();
        return { row, folder };
      },
      {
        ...given({
          dream: 'echo x > a.md; echo x > b.md; echo x > c.md',
          files: { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' },
        }),
        extra: [],
        at,
        key: keyOf(KB),
      }
    );
    assert.equal(seen.row[0], 'failed');
    assert.match(seen.row[1], note);
    assert.deepEqual(seen.folder, { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' });
  });

for (const [what, undo] of [
  ["the dream's hidden folder", false],
  ['the record of the old notes', true],
])
  test(`dreams: when a dream has written everything and only tidying up ${what} fails, it is done and says nothing about old files, and the next start tidies up`, async (t) => {
    const page = await opened(t);
    const seen = await staged(
      page,
      'the tidying that fails',
      async (given) => {
        let refusing = false;
        let closed = false;
        let refused = 0;
        window.guard = (port) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data, ports }) => {
            const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
            const settles = script.includes("'settled'");
            if (script.includes('/done.part')) refusing = true;
            else if (refusing && settles && !closed) closed = true;
            else if (refusing && settles && script.includes('-undo-') === given.undo) {
              refused += 1;
              port1.postMessage({ id: data.id, error: 'EAGAIN: try again', code: 'EAGAIN' });
              return;
            }
            port.postMessage(data, ports);
          };
          port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
          return port2;
        };
        window.kb = given.kb;
        await window.bootFolder(given);
        await window.fill(given.files);
        await window.sh('memory dream', 'cone');
        await window.ended();
        const row = await window.row();
        const between = (await window.hiddenIn()).length;
        refusing = false;
        await window.owner.restart();
        await when(
          [every(200)],
          async () => (await window.hiddenIn()).length === 0,
          'the folder tidy'
        );
        const out = {
          row,
          left: between > 0,
          refused: refused > 0,
          folder: await window.inFolder(),
          saved: await window.savedLine(),
        };
        await window.owner.release();
        return out;
      },
      {
        ...given(
          { kb: '/home/cone/kb', dream: 'echo x > a.md', files: { 'a.md': 'a' } },
          'tidying'
        ),
        undo,
      }
    );
    assert.deepEqual(seen.row, ['done', 'Filed.']);
    assert.deepEqual([seen.left, seen.refused], [true, true]);
    assert.deepEqual(seen.folder, { 'a.md': 'x' });
    assert.doesNotMatch(seen.saved, /not every old file/);
  });

test("dreams: when the linked computer's disk is full, the dream fails and says so instead of blaming the names, and every note is as before", async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the full computer',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      window.refuses = /^open wiki\/\.slicc-dream\S*\/new\//;
      window.refusal = { code: 'ENOSPC', message: 'no space left on device' };
      await window.sh('memory dream', 'cone');
      await window.ended();
      const out = { row: await window.row(), folder: await window.inFolder() };
      await window.owner.release();
      return out;
    },
    {
      ...given({ dream: 'echo x > a.md; echo x > c.md', files: { 'a.md': 'a', 'b.md': 'b' } }),
      extra: [],
    }
  );
  assert.equal(seen.row[0], 'failed');
  assert.match(seen.row[1], /[Nn]o space left/);
  assert.doesNotMatch(seen.row[1], /can't hold a file of that name/);
  assert.deepEqual(seen.folder, { 'a.md': 'a', 'b.md': 'b' });
});

test("dreams: when SLICC's storage has no room for the answer, memory dreams says so instead of waiting forever, and answers once there is space", async (t) => {
  const page = await opened(t);
  await disk(page);
  const seen = await staged(
    page,
    'the answer that has no room',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.space(given.left);
      const full = await window.sh('timeout 20 memory dreams', 'cone');
      const left = (await window.sh('ls -A /var/lib/slicc/agent/requests/cone/*/')).stdout;
      await window.space();
      const after = await window.sh('timeout 20 memory dreams', 'cone');
      await window.owner.release();
      return { full, left, after: [after.status, after.stdout] };
    },
    { ...given({ kb: '/home/cone/kb' }, 'answer'), extra: [], left: 800 }
  );
  assert.equal(seen.full.status, 1);
  assert.match(
    seen.full.stderr,
    /^memory: SLICC couldn't write its answer; its storage may be full\. /
  );
  assert.doesNotMatch(seen.left, /\d{6}/);
  assert.deepEqual(seen.after, [0, 'no dreams yet\n']);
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
