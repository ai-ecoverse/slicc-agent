import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { folderSettings } from './fixtures/dreams.mjs';
import {
  dreamOf,
  HOLDING_MV,
  KB,
  KEPT,
  MIXED,
  opening,
  SAVED,
  WAITS,
} from './fixtures/write-back.mjs';

const chrome = await launch();
after(() => chrome.close());

const opened = opening(chrome);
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

test('dreams: a file that is new or changed in the folder while a dream runs stays as it is, is named, and then nothing is removed', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the busy folder',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      await window.closeGate('looked');
      await window.sh('memory dream', 'cone');
      const copied = '/var/lib/slicc/agent/dreams/*/bundle/moved.md';
      await window.atWork(`cat ${copied}`, 'five', 'dream at work');
      await window.sh(
        `echo mine > ${given.kb}/both.md; echo theirs > ${given.kb}/moved.md`,
        'cone'
      );
      await window.openGate('looked');
      await window.ended();
      const out = { row: await window.row(), folder: await window.inFolder() };
      await window.owner.release();
      return out;
    },
    {
      kb: KB,
      host: true,
      steps: dreamOf(
        'echo dreamt > both.md; echo dreamt > edited.md; echo more >> longer.md; mv note-5.md moved.md; cat /tmp/looked'
      ),
      files: { 'both.md': 'old', 'edited.md': 'old', 'longer.md': 'old\n', 'note-5.md': 'five' },
      prepare: folderSettings([]),
    }
  );
  assert.deepEqual(seen.row, [
    'done',
    `Filed. ${KEPT} both.md, moved.md. ${WAITS} edited.md, note-5.md. ${SAVED}`,
  ]);
  assert.deepEqual(seen.folder, {
    'both.md': 'mine',
    'edited.md': 'old',
    'longer.md': 'old\nmore',
    'moved.md': 'theirs',
    'note-5.md': 'five',
  });
});

test('dreams: a file that goes from the folder while a dream is written back stays gone, is named, and then nothing is removed, also when SLICC restarts meanwhile', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the vanished file',
    async (given) => {
      window.kb = given.kb;
      await window.bootFolder(given);
      await window.fill(given.files);
      window.holding = { at: '^mkdir wiki/\\.slicc-dream', how: 'late' };
      await window.sh('memory dream', 'cone');
      await when([every(100)], () => window.heldAt(), 'the write-back');
      await window.sh(`rm ${given.kb}/vanished.md`, 'cone');
      window.letGo();
      await window.owner.restart();
      await window.ended();
      const out = { row: await window.row(), folder: await window.inFolder() };
      await window.owner.release();
      return out;
    },
    {
      kb: KB,
      host: true,
      steps: dreamOf('echo dreamt > edited.md; echo dreamt > vanished.md'),
      files: { 'edited.md': 'old', 'vanished.md': 'old' },
      prepare: folderSettings([]),
      extra: [['persist', '/.slicc/test-dream-busy']],
    }
  );
  assert.deepEqual(seen.row, ['done', `Filed. ${KEPT} vanished.md. ${WAITS} edited.md. ${SAVED}`]);
  assert.deepEqual(seen.folder, { 'edited.md': 'old' });
});
