import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings } from './fixtures/dreams.mjs';
import { KB, MIXED, opening, SAVED } from './fixtures/write-back.mjs';

const chrome = await launch();
after(() => chrome.close());

const opened = opening(chrome);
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

const picking = () => {
  const { promise, resolve } = Promise.withResolvers();
  new BroadcastChannel('stopped-folder').onmessage = ({ data }) => resolve(data);
  let folder;
  Object.defineProperty(window, 'folder', {
    get: () => folder,
    set: (one) => {
      const url = `/stopped-folder-kernel-worker.js?${window.stopAt}`;
      folder = window.stopAt ? { ...one, worker: new URL(url, location.href) } : one;
    },
  });
  const insert = async () => {
    await when([every(50)], () => window.pending.length, 'the question for the folder');
    await window.pending[0].insert();
  };
  const lastLook = (port) => {
    const { port1, port2 } = new MessageChannel();
    let ended = false;
    port1.onmessage = ({ data, ports }) => {
      const script = data?.op === 'spawn' ? data.argv.at(-1) : '';
      if (script.includes('/done.part')) ended = true;
      if (ended && script.includes('doubtful=()')) resolve();
      else port.postMessage(data, ports);
    };
    port.onmessage = ({ data, ports }) => port1.postMessage(data, ports);
    return port2;
  };
  window.untilStop = async (given) => {
    window.kb = given.kb;
    if (!given.stop) window.guard = lastLook;
    window.stopAt = given.stop;
    await window.bootFolder(given);
    await insert();
    await window.fill(given.files);
    await window.sh('memory dream', 'cone');
    await promise;
  };
  window.nextStart = async (given) => {
    window.kb = given.kb;
    if (given.emptied) await window.write(`picked/wiki/${given.emptied}`, '');
    window.beforeStart = async () => {
      await window.kernel.users.add({ name: 'cone' });
      await window.mountFolder({ source: given.next });
    };
    const picked = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked');
    window.pending = [];
    window.folder = {
      requestDirectory: async () => picked,
      onMountPending: (medium) => window.pending.push(medium),
    };
    await window.boot(given.steps, 'enforce', given.prepare, given.extra);
    await window.ended();
    if (given.next !== given.source) await insert();
    const tidy = async () => {
      window.worker.postMessage({ over: 300_000 });
      return !(await window.sh(`ls -A ${given.kb}`)).stdout.includes('.slicc');
    };
    await when([every(200)], tidy, 'the folder without leftovers');
    const out = {
      row: await window.row(),
      folder: await window.inFolder(),
      saved: await window.inSaved(),
    };
    await window.owner.release();
    return out;
  };
};

async function stoppedPicked(t, stop, more = {}) {
  const page = await opened(t, picking);
  const given = {
    ...MIXED,
    kb: KB,
    source: 'fsa:one',
    next: 'fsa:one',
    stop: new URLSearchParams(stop).toString(),
    prepare: folderSettings([]),
    extra: [
      ['persist', '/.slicc/test-dream-picked'],
      ['waits', '1'],
    ],
    ...more,
  };
  await staged(page, 'the dream until the stop', (given) => window.untilStop(given), given);
  await page.goto('/');
  return staged(page, 'the next start', (given) => window.nextStart(given), given);
}

for (const [what, at, how] of [
  ['an edited note is replaced', '^move .*/new/old\\.md to wiki/old\\.md$', 'after'],
  ['a removed note goes', '^move wiki/gone\\.md to ', 'before'],
])
  test(`dreams: a write-back into a picked folder whose page goes while ${what} is finished after the next start and loses nothing`, async (t) => {
    const seen = await stoppedPicked(t, { at, how });
    assert.deepEqual(seen, { row: ['done', 'Filed.'], folder: MIXED.after, saved: MIXED.files });
  });

test('dreams: when a picked folder is only opened a while after the start, and as another source, the old notes of a write-back whose page went are back, and what was already written stays', async (t) => {
  const stop = { at: '^move wiki/gone\\.md to ', how: 'before' };
  const seen = await stoppedPicked(t, stop, { next: 'fsa:two' });
  assert.equal(seen.row[0], 'failed');
  assert.match(seen.row[1], /: the folder isn't open\. /);
  assert.deepEqual(seen.folder, { ...MIXED.after, ...MIXED.files });
  assert.deepEqual(seen.saved, MIXED.files);
});

for (const [what, emptied, row] of [
  ['is done after the next start', undefined, ['done', 'Filed.']],
  [
    "isn't done after the next start if a removed note is back empty by then",
    'gone.md',
    ['failed', `These notes in ${KB} had text and are empty now: gone.md. ${SAVED}`],
  ],
])
  test(`dreams: a dream whose page goes while it looks at its notes a last time ${what}`, async (t) => {
    const seen = await stoppedPicked(t, {}, { emptied });
    const folder = { ...MIXED.after, ...(emptied ? { [emptied]: '' } : {}) };
    assert.deepEqual(seen, { row, folder, saved: MIXED.files });
  });

test("dreams: where the browser can't move files in a picked folder and the page goes while a removed note is copied, the dream isn't done, and the note that is empty now is named", async (t) => {
  const seen = await stoppedPicked(t, {
    at: '^write wiki/.*/old/gone\\.md$',
    how: 'before',
    moves: 'no',
  });
  assert.deepEqual(seen, {
    row: ['failed', `These notes in ${KB} had text and are empty now: gone.md. ${SAVED}`],
    folder: { ...MIXED.after, 'gone.md': '' },
    saved: MIXED.files,
  });
});
