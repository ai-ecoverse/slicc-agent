import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());

test('a panel edit or create never replaces a second heading that displays the same, and removal selects the original entry', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'colliding memory headings',
    async (secret) => {
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const { fakeVault } = await import('/dist-test/scrub-receipts.js');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const kernel = await bootKernel();
      const { fs } = await attachKernel(await kernel.connect());
      const dir = '/home/.pi/agent/memory/cone';
      const file = `${dir}/MEMORY.md`;
      const read = async () => new TextDecoder().decode(await fs.readFile(file));
      const before = `## Test\n\n### ${secret.value}\n\nFirst.\n\n### ${secret.placeholder}\n\nSecond.\n`;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, before);
      const vault = fakeVault([secret]);
      vault.holdReplies('First.');
      const owner = await startTracked({
        worker: () => {
          const worker = new Worker('/dist-test/main-worker.js?novault', { type: 'module' });
          worker.postMessage({ vault: vault.port, scrub: vault.pair }, [vault.port]);
          vault.welcome({ scrub: vault.pair, locked: false });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const local = await owner.connect();
      const rows = () => local.memories.value ?? [];
      const until = (check, why) => when([local.memories, every(50)], check, why);
      const events = [JSON.stringify(rows())];
      local.memories.subscribe((rows) => events.push(JSON.stringify(rows)));
      await until(() => vault.heldReplies || rows().length, 'the held file');
      const first = rows();
      vault.releaseReplies();
      await until(() => rows().length === 2, 'the two headings');
      const [a, b] = rows();
      const ctx = BACKGROUND_CONTEXT;
      const save = (id, title, body) =>
        local.control.memorySave({ ...a, id, title, body }, ctx).then(
          () => true,
          () => false
        );
      const edit = await save(a.id, a.title, 'edited');
      const create = await save(null, a.title, 'new row');
      const other = local.memoryScopes.value.find((scope) => scope.name === 'global');
      const cross = await local.control
        .memorySave({ ...a, scope: other.id, title: 'Unexpected' }, ctx)
        .then(
          () => true,
          () => false
        );
      const movedFile = await fs.exists('/home/.pi/agent/memory/MEMORY.md');
      const invalid = await save('', 'not a create', 'wrong');
      if (edit || create || invalid)
        throw new Error('A colliding or unbound edit changed the file');
      const intact = await read();
      await local.control.memoryRemove(a.id, ctx);
      await until(() => rows().length === 1, 'the one remaining entry');
      const remaining = await read();
      const retained = rows()[0].id === b.id;
      const old = await local.control.memoryRemove(a.id, ctx).then(
        () => true,
        () => false
      );
      const last = rows()[0];
      const newer = remaining.replace('Second.', 'Changed on disk.');
      await fs.writeFile(file, newer);
      const stale = await local.control.memoryRemove(last.id, ctx).then(
        () => true,
        () => false
      );
      const final = await read();
      await owner.release();
      return {
        first,
        events,
        a,
        b,
        edit,
        create,
        cross,
        movedFile,
        invalid,
        before,
        intact,
        remaining,
        retained,
        old,
        stale,
        newer,
        final,
      };
    },
    { name: 'PANEL', value: 'SEEDED-VALUE-1', placeholder: proxyId(601) }
  );
  assert.deepEqual(seen.first, []);
  assert.ok(seen.events.every((text) => !text.includes('SEEDED-VALUE-1')));
  assert.equal(seen.a.title, seen.b.title);
  assert.notEqual(seen.a.id, seen.b.id);
  assert.deepEqual(
    [seen.edit, seen.create, seen.invalid, seen.old, seen.stale],
    Array(5).fill(false)
  );
  assert.ok(seen.retained);
  assert.equal(seen.cross, false);
  assert.equal(seen.movedFile, false);
  assert.equal(seen.intact, seen.before);
  assert.ok(!seen.remaining.includes('First.') && seen.remaining.includes('Second.'));
  assert.equal(seen.final, seen.newer);
});
