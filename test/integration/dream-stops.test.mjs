import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings } from './fixtures/dreams.mjs';
import { KB, MIXED, opening } from './fixtures/write-back.mjs';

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
