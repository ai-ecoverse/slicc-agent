import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const seed = { name: 'PANEL', value: 'SEEDED-VALUE-1', placeholder: proxyId(601) };
const late = { name: 'LATER', value: 'SEEDED-VALUE-2', placeholder: proxyId(602) };
const script = await readFile('test/integration/fixtures/changes/fake-git.sh', 'utf8');

const helpers = () => {
  window.panels = async ({ seed, script }) => {
    await import('/dist-test/page.js');
    const { bootKernel } = await import('/kernel.js');
    const { attachKernel } = await import('/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const kernel = await bootKernel();
    const client = await attachKernel(await kernel.connect());
    const { fs } = client;
    const read = async (path) => new TextDecoder().decode(await fs.readFile(path));
    const sh = (line) => kernel.run(['bash', '-c', line], { cwd: '/' });
    const file = `/home/.pi/agent/memory/${seed.value}/MEMORY.md`;
    const repo = '/home/work';
    const write = async (path, text) => {
      await fs.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      await fs.writeFile(path, text);
    };
    await write(file, `## ${seed.value}\n\n### ${seed.value}\n\nOriginal ${seed.value}\n`);
    if (script) {
      const env = await sh('printf %s "$PNPM_HOME"');
      const bin = `${env.stdout || '/home/.local/share/pnpm'}/bin/git`;
      await write(bin, script);
      const mode = await sh(`chmod +x ${bin}`);
      if (mode.status) throw new Error(mode.stderr);
      for (const name of [seed.value, seed.placeholder, 'plain.txt']) {
        await write(`${repo}/.git/index-files/${name}`, `before ${seed.value}\n`);
        await write(`${repo}/${name}`, `after ${seed.value}\n`);
      }
      await write(
        `${repo}/.git/status`,
        [seed.value, seed.placeholder, 'plain.txt'].map((name) => ` M ${name}\n`).join('')
      );
    }
    const vault = fakeVault([seed]);
    vault.holdReplies(seed.value);
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker('/dist-test/main-worker.js?novault', { type: 'module' });
        worker.postMessage({ vault: vault.port, scrub: vault.pair }, [vault.port]);
        vault.welcome({ scrub: vault.pair, locked: false });
        return worker;
      },
      kernel: { connect: () => kernel.connect() },
    });
    const local = await owner.connect();
    const viewer = await owner.connect({ readOnly: true });
    const model = createAgentModel(local, { storage: localStorage });
    const snapshots = [];
    for (const connection of [local, viewer]) {
      for (const state of script
        ? [connection.changes]
        : [connection.memories, connection.memoryScopes]) {
        const record = (value) => snapshots.push(JSON.stringify(value ?? null));
        record(state.value);
        state.subscribe(record);
      }
    }
    if (!script) model.memory.on('memories', (rows) => snapshots.push(JSON.stringify(rows)));
    const until = (predicate, what) => when([changed, every(50)], predicate, what);
    const listed = (c = local) => c.changes?.value?.changes ?? [];
    const rows = (c = local) => c.memories?.value ?? [];
    const scopes = (c = local) => c.memoryScopes?.value ?? [];
    const reseal = async (record, state, list) => {
      const histories = [local, viewer].map((connection) => {
        const events = [];
        const off = connection[state].subscribe((value) => events.push(list(value)));
        return { events, off };
      });
      vault.holdReplies(record.value);
      vault.add({ kind: 'secret', ...record });
      vault.publish({ needed: true, version: vault.version });
      await until(
        () => vault.heldReplies > 0 && histories.every(({ events }) => !events.at(-1).length),
        'both revisions cleared while re-scrubbing'
      );
      vault.releaseReplies();
      await until(
        () =>
          histories.every(({ events }) =>
            JSON.stringify(events.at(-1)).includes(record.placeholder)
          ),
        'both new revisions'
      );
      return histories.every(({ events, off }) => {
        off();
        return events
          .slice(events.findIndex((rows) => !rows.length))
          .every((rows) => !JSON.stringify(rows).includes(record.value));
      });
    };
    return {
      reseal,
      owner,
      client,
      write,
      read,
      sh,
      vault,
      local,
      viewer,
      model,
      snapshots,
      until,
      file,
      repo,
      listed,
      rows,
      scopes,
    };
  };
};

async function open(t, git = false) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the held device panels',
    async (data) => {
      window.p = await window.panels(data);
    },
    { seed, script: git ? script : null }
  );
  return page;
}

const clean = (events) => {
  assert.ok(events.length > 0);
  assert.ok(
    events.every((event) => !event.includes(seed.value)),
    'a device snapshot contains the seeded value'
  );
};

test('memory publishes empty snapshots while held, then only scrubbed scopes, rows, save replies and Spectrum events', async (t) => {
  const page = await open(t);
  const first = await staged(page, 'the held memory snapshot', async () => {
    await p.until(() => p.vault.heldReplies > 0 || p.rows().length, 'the held rows');
    return { rows: p.rows(), scopes: p.scopes(), viewer: p.rows(p.viewer), events: p.snapshots };
  });
  clean(first.events);
  assert.deepEqual([first.rows, first.scopes, first.viewer], [[], [], []]);
  const result = await staged(
    page,
    'the published edit and remove',
    async ({ seed, late }) => {
      p.vault.releaseReplies();
      await p.until(() => p.rows(p.viewer).length === 1 && p.rows().length === 1, 'both pages');
      const old = p.rows()[0];
      const scope = p.scopes().find((item) => item.id === old.scope);
      const ctx = BACKGROUND_CONTEXT;
      const ok = async (call) =>
        call.then(
          () => true,
          () => false
        );
      const edit = (id, body) => p.local.control.memorySave({ ...old, id, body }, ctx);
      const unknown = await ok(edit('unpublished-id', 'not written'));
      const original = await p.read(p.file);
      const saved = await edit(old.id, `Edited ${seed.value}`);
      const stale = await ok(p.local.control.memoryRemove(old.id, ctx));
      await p.until(() => p.rows().some((row) => row.id === saved.id), 'published save');
      p.vault.holdReplies('Draft ');
      const draft = p.model.memory.save({ ...saved, body: `Draft ${seed.value} ${late.value}` });
      await p.until(() => p.vault.heldReplies > 0, 'the held save');
      const pending = p.model.memory.list();
      p.vault.releaseReplies();
      await p.until(() => p.rows().some((row) => row.body.includes('Draft ')), 'the real save');
      const prior = p.rows()[0];
      const invalidated = await p.reseal(late, 'memories', (rows) => rows);
      const afterVersion = await ok(edit(prior.id, 'not written'));
      const fresh = p.rows()[0];
      await p.local.control.memoryRemove(fresh.id, ctx);
      await p.until(() => !p.rows(p.viewer).length, 'the removal');
      const events = p.snapshots;
      const file = await p.read(p.file);
      await p.owner.release();
      return {
        old,
        scope,
        unknown,
        original,
        saved,
        stale,
        draft,
        pending,
        afterVersion,
        invalidated,
        fresh,
        file,
        events,
      };
    },
    { seed, late }
  );
  clean(result.events);
  assert.equal(result.scope.label, seed.placeholder);
  assert.equal(result.old.title, seed.placeholder);
  assert.equal(result.unknown, false);
  assert.ok(!result.original.includes('not written'));
  assert.equal(result.saved.body, `Edited ${seed.placeholder}`);
  assert.equal(result.stale, false);
  assert.ok(!JSON.stringify([result.draft, result.pending]).includes('Draft '));
  assert.equal(result.afterVersion, false);
  assert.ok(result.invalidated);
  assert.equal(result.fresh.body, `Draft ${seed.placeholder} ${late.placeholder}`);
  assert.equal(result.file, '');
});

test('while a memory scrub is held, reloads publish only the latest revision', async (t) => {
  const page = await open(t);
  const seen = await staged(page, 'coalesced memory reloads', async () => {
    p.vault.releaseReplies();
    await p.until(() => p.rows().length === 1, 'the original row');
    p.vault.holdReplies('Burst revision');
    const revise = async (n) => {
      await p.client.fs.writeFile(p.file, '## Marker\n\n### Version\n\nBurst revision ' + n + '\n');
      const result = await p.sh('memory scopes');
      if (result.status !== 0) throw new Error(result.stderr);
    };
    await revise(0);
    await p.until(
      () => p.vault.heldReplies > 0 || p.rows()[0]?.body === 'Burst revision 0',
      'the held revision'
    );
    for (const n of [1, 2, 3]) await revise(n);
    const count = p.vault.heldReplies;
    const before = p.snapshots.slice();
    p.vault.releaseReplies();
    await p.until(() => p.rows(p.viewer)[0]?.body === 'Burst revision 3', 'the latest revision');
    await p.owner.release();
    return { count, before, events: p.snapshots };
  });
  clean(seen.events);
  assert.equal(seen.count, 1);
  assert.ok(!seen.before.some((event) => event.includes('Burst revision')));
  assert.ok(!seen.events.some((event) => /Burst revision [012]/.test(event)));
});

test('memory show and memory scopes scrub the response before the command spool publishes it', async (t) => {
  const page = await open(t);
  const result = await staged(
    page,
    'the memory spool',
    async (seed) => {
      p.vault.releaseReplies();
      const exe = (await p.sh('command -v memory')).stdout.trim();
      const cli = await p.read(exe);
      const kept = '/home/probe/memory';
      await p.write(
        kept,
        cli.replace(
          'rm -f "$dir/out/$id.out"',
          'cp "$dir/out/$id.out" /home/probe/last.out\nrm -f "$dir/out/$id.out"'
        )
      );
      await p.sh('chmod +x /home/probe/memory');
      const ask = async (args) => {
        const result = await p.sh(kept + ' ' + args);
        if (result.status !== 0) throw new Error(result.stderr);
        return {
          text: await p.read('/home/probe/last.out'),
          code: String(result.status),
          stdout: result.stdout,
        };
      };
      const show = await ask('show ' + seed.value);
      const scopes = await ask('scopes');
      await p.owner.release();
      return { show, scopes, cmd: show.stdout };
    },
    seed
  );
  clean([JSON.stringify(result)]);
  assert.equal(result.show.code, '0', result.show.text);
  assert.equal(result.scopes.code, '0');
  assert.ok(result.show.text.includes(`Original ${seed.placeholder}`));
  assert.ok(result.scopes.text.includes(`/memory/${seed.placeholder}/MEMORY.md`));
  assert.equal(result.cmd, result.show.text);
});

test('Changes publishes only scrubbed snapshots and binds colliding displayed paths to separate files', async (t) => {
  const page = await open(t, true);
  const first = await staged(page, 'the held Changes snapshot', async () => {
    await p.local.control.changesOpen(BACKGROUND_CONTEXT);
    await p.until(
      () =>
        p.vault.log.some((op) => op.op === 'redact' && op.texts.includes(`/home/work/plain.txt`)) ||
        p.listed().length,
      'the held Changes view'
    );
    return { rows: p.listed(), events: p.snapshots };
  });
  clean(first.events);
  assert.deepEqual(first.rows, []);
  const result = await staged(
    page,
    'the Changes bindings',
    async ({ seed, late }) => {
      p.vault.releaseReplies();
      await p.until(
        () => p.listed().length === 3 && p.listed(p.viewer).length === 3,
        'the changed files'
      );
      const initial = p.listed();
      const same = initial.filter((row) => row.path.includes(seed.placeholder));
      const plain = initial.find((row) => row.path.endsWith('plain.txt'));
      const guessed = await p.local.control.changeRevert(plain.path, BACKGROUND_CONTEXT);
      await p.write(`${p.repo}/.git/locked`, 'locked');
      const errors = await Promise.all(
        same.map((row) => p.local.control.changeRevert(row.handle, BACKGROUND_CONTEXT))
      );
      await p.sh(`rm ${p.repo}/.git/locked`);
      await p.client.fs.writeFile(plain.path, `new ${late.value}`);
      const stale = await p.local.control.changeAccept(plain.handle, BACKGROUND_CONTEXT);
      await p.until(
        () => p.listed().some((row) => row.after?.includes(late.value)),
        'the changed contents'
      );
      const invalidated = await p.reseal(late, 'changes', (view) => view.changes);
      await p.model.changes.revert(plain.path);
      const restored = await p.read(plain.path);
      await p.until(() => p.listed().length === 2, 'the remaining collisions');
      await p.model.changes.revert(same[0].path);
      await p.until(() => p.listed().length === 1, 'the stable remaining path');
      const left = p.listed()[0];
      const file = `${p.repo}/${seed.value}`;
      const after = await p.read(file);
      const other = await p.read(`${p.repo}/${seed.placeholder}`);
      const gone = await p.model.changes.revert(same[0].path).then(
        () => false,
        () => true
      );
      const events = p.snapshots;
      await p.owner.release();
      return {
        initial,
        guessed,
        stale,
        restored,
        left,
        same,
        after,
        other,
        gone,
        events,
        errors,
        invalidated,
      };
    },
    { seed, late }
  );
  clean(result.events);
  assert.equal(new Set(result.initial.map((row) => row.path)).size, 3);
  assert.ok(
    result.initial.every(
      (row) => row.before.includes(seed.placeholder) && row.after.includes(seed.placeholder)
    )
  );
  assert.ok(result.guessed.error);
  assert.ok(result.invalidated);
  assert.ok(
    result.errors.every(({ error }) => error.includes(`unable to restore ${seed.placeholder}`))
  );
  assert.ok(result.stale.error);
  assert.equal(result.restored, `before ${seed.value}\n`);
  assert.equal(result.left.path, result.same[1].path);
  assert.deepEqual([result.after, result.other].sort(), [
    `after ${seed.value}\n`,
    `before ${seed.value}\n`,
  ]);
  assert.ok(result.gone);
});
