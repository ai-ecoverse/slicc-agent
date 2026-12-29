import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const helpers = () => {
  const dir = async (parts, create) => {
    let handle = await navigator.storage.getDirectory();
    for (const part of parts) handle = await handle.getDirectoryHandle(part, { create });
    return handle;
  };
  window.write = async (path, text) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    const writable = await (
      await (await dir(parts, true)).getFileHandle(name, { create: true })
    ).createWritable();
    await writable.write(text);
    await writable.close();
  };
};

test('idle compaction: a cone left idle past compaction.idleMinutes is compacted once its context reaches compaction.minTokens, and a smaller one is left alone', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'the idle compaction', async () => {
    const MINUTE = 60_000;
    await window.write(
      '/home/.pi/agent/settings.json',
      JSON.stringify({
        memory: { extract: false },
        compaction: { idleMinutes: 5, minTokens: 5000 },
      })
    );
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      ['answer', 'Hello back.'],
      ['answer', 'Read it.'],
      ['answer', 'Summary of the chat.'],
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/clock-main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const off = model.monitor.on('snapshot', () => {});
    const sources = [connection.monitor, connection.transcript, heard(model.monitor, 'snapshot')];
    const watchesOf = (kind) =>
      (connection.monitor.value?.tasks ?? []).filter((row) => row.kind === kind);
    const watches = () => watchesOf('slicc.compact-idle');
    const sleeping = (after) =>
      when(
        sources,
        () => {
          const rows = watches();
          return rows.length === 1 && rows[0].status === 'sleeping' && rows[0].until > after
            ? rows[0]
            : undefined;
        },
        `the compaction watch sleeping past ${after}`
      );
    const compacted = () =>
      (connection.transcript.value?.entries ?? []).filter((entry) => entry.kind === 'pi.compaction')
        .length;
    const clock = new BroadcastChannel('slicc-test-clock');
    const base = Date.now();
    const at = (minutes) => clock.postMessage({ now: base + minutes * MINUTE });
    await sleeping(0);
    stage('a short turn');
    const hello = await connection.prompt('Hello.');
    at(20);
    const skipped = await sleeping(base + 20 * MINUTE);
    const small = compacted() + watchesOf('pi.compaction').length;
    stage('a long turn');
    at(21);
    const read = await connection.prompt(`Read this. ${'Long. '.repeat(16000)}`);
    at(25.5);
    const rearmed = await sleeping(skipped.until);
    const early = compacted();
    at(27);
    await when(sources, () => compacted() === 1, 'the compaction entry');
    const summary = (connection.transcript.value?.entries ?? []).find(
      (entry) => entry.kind === 'pi.compaction'
    );
    const agents = watches().map((row) => row.agentId);
    const rows =
      model.monitor.snapshot().sections.find((section) => section.id === 'tasks')?.rows ?? [];
    const label = rows.find((row) => row.id === watches()[0]?.id)?.name;
    off();
    await owner.release();
    return {
      hello,
      read,
      skipped: (skipped.until - base) / MINUTE,
      rearmed: (rearmed.until - base) / MINUTE,
      small,
      early,
      agents,
      label,
      summary: JSON.stringify(summary),
    };
  });
  assert.equal(seen.hello, 'Hello back.');
  assert.equal(seen.read, 'Read it.');
  assert.ok(seen.skipped >= 25 && seen.skipped < 25.5, `${seen.skipped}`);
  assert.ok(seen.rearmed >= 26 && seen.rearmed < 26.5, `${seen.rearmed}`);
  assert.equal(seen.small, 0);
  assert.equal(seen.early, 0);
  assert.deepEqual(seen.agents, ['cone']);
  assert.equal(seen.label, 'compaction idle watch');
  assert.match(seen.summary, /Summary of the chat\./);
});

test('idle watches: a cone whose chat is cleared while another cone is watched gets its memory, compaction and dream watches again', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(page, 'the cleared cone', async () => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([['answer', 'Hello back.']]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const off = model.monitor.on('snapshot', () => {});
    const sources = [connection.monitor, heard(model.monitor, 'snapshot')];
    const kinds = ['slicc.memory-idle', 'slicc.compact-idle', 'slicc.dream-idle'];
    const watches = (agentId, old = new Set()) =>
      (connection.monitor.value?.tasks ?? []).filter(
        (row) => kinds.includes(row.kind) && row.agentId === agentId && !old.has(row.id)
      );
    const all = (agentId, old) => {
      const rows = watches(agentId, old);
      return kinds.every((kind) => rows.some((row) => row.kind === kind)) ? rows : undefined;
    };
    stage('a turn and a second cone');
    await connection.prompt('Hello.');
    const other = await connection.control.createCone('other', BACKGROUND_CONTEXT);
    const first = await when(sources, () => all('cone'), 'the first cone watched');
    await when(sources, () => all(other.id), 'the second cone watched');
    stage('a new chat in the first cone');
    await connection.control.newChat('cone', BACKGROUND_CONTEXT);
    const old = new Set(first.map((row) => row.id));
    const again = await when(sources, () => all('cone', old), 'the cleared cone watched again');
    const others = all(other.id);
    off();
    await owner.release();
    return {
      again: again.map((row) => row.kind).sort(),
      others: (others ?? []).map((row) => row.kind).sort(),
    };
  });
  const kinds = ['slicc.compact-idle', 'slicc.dream-idle', 'slicc.memory-idle'];
  assert.deepEqual(seen.again, kinds);
  assert.deepEqual(seen.others, kinds);
});

test('a long conversation whose model thinks for longer than the reserved tokens is summarised, and goes on', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'a summary after long thinking', async () => {
    const quiet = { memory: { extract: false }, compaction: { idleMinutes: 0 } };
    await window.write('/home/.pi/agent/settings.json', JSON.stringify(quiet));
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      ['thinks', '30000'],
      ...['Read it.', 'Read more.', 'Summary of the chat.', 'Still here.'].map((text) => [
        'answer',
        text,
      ]),
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const long = `Read this. ${'Long. '.repeat(16000)}`;
    await connection.prompt(long);
    await connection.prompt(long);
    await connection.control.compact(null, BACKGROUND_CONTEXT);
    const live = () => connection.transcript.value?.docs?.['pi.live'];
    const summary = () =>
      connection.transcript.value?.entries.find((entry) => entry.kind === 'pi.compaction');
    await when(
      [connection.transcript],
      () => summary() || live()?.compactionFailure,
      'the end of the compaction'
    );
    const out = { failed: live()?.compactionFailure?.error ?? null };
    out.summary = JSON.stringify(summary() ?? null);
    out.answer = await connection.prompt('Are you there?');
    await owner.release();
    return out;
  });
  assert.equal(seen.failed, null);
  assert.match(seen.summary, /Summary of the chat\./);
  assert.equal(seen.answer, 'Still here.');
});
