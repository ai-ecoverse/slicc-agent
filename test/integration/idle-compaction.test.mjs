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
