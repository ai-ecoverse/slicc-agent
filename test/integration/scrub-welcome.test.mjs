import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());

const value = 'welcome-fake-token-value-001';
const secret = { name: 'WELCOME_TOKEN', value, placeholder: proxyId(3) };
const steps = [
  { answer: 'Ready.' },
  {
    tool: {
      name: 'bash',
      args: { command: "printf '%s=%s%s\\n' probe welcome-fake- token-value-001" },
    },
  },
  { answer: 'Scrubbed.' },
];

const helpers = () => {
  window.write = async (path, text) => {
    let dir = await navigator.storage.getDirectory();
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  };
  window.boot = async (steps, more = []) => {
    await import('/dist-test/page.js');
    const { fakeVault, serveVault } = await import('/dist-test/scrub-receipts.js');
    const { bootKernel } = await import('/kernel.js');
    stage('the kernel');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      ['novault', ''],
      ...more,
      ...steps.map((step) => ['step', JSON.stringify(step)]),
    ]);
    let worker;
    stage('the agent');
    const owner = await startAgent({
      worker: () =>
        (worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' })),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const inspect = (key) => {
      const { port1, port2 } = new MessageChannel();
      return new Promise((resolve) => {
        port1.onmessage = ({ data }) => {
          port1.close();
          resolve(data);
        };
        worker.postMessage({ [key]: port2 }, [port2]);
      });
    };
    const seen = async () => ({
      state: { ...connection.vault.value },
      entries: JSON.stringify(connection.transcript.value.entries),
      docs: JSON.stringify(connection.transcript.value.docs),
      requests: await inspect('requests'),
    });
    const probe = async (welcome) => {
      const answering = connection.prompt('Run the probe.');
      await when(
        [connection.transcript, connection.vault],
        () =>
          connection.vault.value.port === 'waiting' ||
          JSON.stringify(connection.transcript.value.entries).includes('probe='),
        'the hold before the welcome'
      );
      const before = await seen();
      stage('the welcome');
      welcome();
      const answer = await answering;
      return { before, answer, after: await seen() };
    };
    return { owner, worker, connection, fakeVault, serveVault, probe, seen };
  };
};

const unscrubbed = (seen, label) => {
  for (const text of [seen.entries, seen.docs, ...seen.requests])
    assert.ok(!text.includes(value), `${label} holds the value`);
};

const scrubbed = (result) => {
  unscrubbed(result.before, 'before the welcome');
  assert.ok(!result.before.entries.includes('probe='));
  assert.equal(result.before.state.needed, true);
  assert.equal(result.before.state.port, 'waiting');
  assert.equal(result.answer, 'Scrubbed.');
  assert.equal(result.after.state.needed, true);
  unscrubbed(result.after, 'after the welcome');
  assert.ok(result.after.entries.includes(`probe=${secret.placeholder}`));
  assert.ok(result.after.requests.some((request) => request.includes(secret.placeholder)));
};

test('scrub welcome: a null and then a cached empty pair from the host hold tool output until the vault welcomes, which scrubs it', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const result = await staged(
    page,
    'a cached pair before the welcome',
    async ({ secret, steps }) => {
      const { owner, worker, connection, fakeVault, probe } = await boot(steps.slice(1));
      const first = fakeVault([secret], 1);
      const second = fakeVault([secret], 1);
      first.pause();
      second.pause();
      worker.postMessage({ vault: first.port, scrub: null }, [first.port]);
      worker.postMessage({ vault: second.port, scrub: { needed: false, version: 0 } }, [
        second.port,
      ]);
      const result = await probe(() => {
        second.welcome({ scrub: { needed: true, version: 1, ready: true }, locked: false });
        second.resume();
      });
      await owner.release();
      return result;
    },
    { secret, steps }
  );
  scrubbed(result);
});

test('scrub welcome: after a vault reload the cached empty pair holds tool output until the new port welcomes, which scrubs it', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const result = await staged(
    page,
    'a vault reload before the welcome',
    async ({ secret, steps }) => {
      const { owner, worker, connection, fakeVault, probe } = await boot(steps);
      const first = fakeVault([], 0);
      worker.postMessage({ vault: first.port, scrub: { needed: false, version: 0 } }, [first.port]);
      first.welcome({ scrub: first.pair, locked: false });
      const ready = await connection.prompt('Say ready.');
      const cleared = { ...connection.vault.value };
      const second = fakeVault([secret], 1);
      second.pause();
      worker.postMessage({ vault: second.port, scrub: { needed: false, version: 0 } }, [
        second.port,
      ]);
      const result = await probe(() => {
        second.welcome({ scrub: { needed: true, version: 1, ready: true }, locked: false });
        second.resume();
      });
      await owner.release();
      return { ...result, ready, cleared };
    },
    { secret, steps }
  );
  assert.equal(result.ready, 'Ready.');
  assert.equal(result.cleared.needed, false);
  scrubbed(result);
});

test('scrub welcome: a welcome that needs scrubbing wins over a newer cached empty pair', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const result = await staged(
    page,
    'a newer cached pair than the welcome',
    async ({ secret, steps }) => {
      const { owner, worker, connection, fakeVault, probe } = await boot(steps.slice(1));
      const vault = fakeVault([secret], 1);
      vault.pause();
      worker.postMessage({ vault: vault.port, scrub: { needed: false, version: 5 } }, [vault.port]);
      const result = await probe(() => {
        vault.welcome({ scrub: { needed: true, version: 1, ready: true }, locked: false });
        vault.resume();
      });
      await owner.release();
      return result;
    },
    { secret, steps }
  );
  assert.equal(result.after.state.version, 5);
  scrubbed(result);
});

test('scrub welcome: a reloaded vault port that answers at once and greets invalidly gets nothing of a tool already in flight until it welcomes', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const slow = [
    { tool: { name: 'bash', args: { command: `sleep 1; ${steps[1].tool.args.command}` } } },
    steps[2],
  ];
  const result = await staged(
    page,
    'an invalid greeting with a tool in flight',
    async ({ secret, slow }) => {
      const { owner, worker, connection, fakeVault, serveVault, seen } = await boot(slow);
      const first = fakeVault([secret], 1);
      worker.postMessage({ vault: first.port, scrub: null }, [first.port]);
      first.welcome({ scrub: first.pair, locked: false });
      const answering = connection.prompt('Run the slow probe.');
      await when(
        [connection.transcript],
        () => JSON.stringify(connection.transcript.value.entries).includes('sleep 1'),
        'the tool call'
      );
      first.pause();
      await when(
        [connection.vault, every(50)],
        () => first.log.some((message) => message.op === 'push'),
        'the output in flight'
      );
      stage('the reload');
      const { port1, port2 } = new MessageChannel();
      const received = [];
      port2.onmessage = ({ data }) => {
        received.push(data.op);
        port2.postMessage({
          v: 1,
          id: data.id,
          op: data.op,
          texts: data.texts,
          chunk: data.chunk ?? new Uint8Array(),
          stream: data.stream,
          idleMs: 1000,
          hits: [],
          version: 1,
        });
      };
      port2.postMessage({ v: 1, op: 'welcome', role: 'agent', status: { scrub: null } });
      port2.postMessage({
        v: 1,
        op: 'welcome',
        role: 'agent',
        status: { scrub: { needed: 'no', version: 1 } },
      });
      worker.postMessage({ vault: port1, scrub: { needed: false, version: 0 } }, [port1]);
      for (let id = 1; id <= 400; id++)
        port2.postMessage({
          v: 1,
          id,
          texts: ['spoofed'],
          chunk: new TextEncoder().encode('spoofed'),
          hits: [],
          version: 1,
        });
      await when(
        [connection.transcript, connection.vault],
        () =>
          connection.vault.value.port === 'waiting' ||
          JSON.stringify(connection.transcript.value.entries).includes('probe='),
        'the hold before the welcome'
      );
      const before = { ...(await seen()), received: [...received] };
      stage('the welcome');
      const second = serveVault(port2, [secret], 1);
      second.welcome({ scrub: second.pair, locked: false });
      const answer = await answering;
      const result = { before, answer, after: await seen() };
      await owner.release();
      return result;
    },
    { secret, slow }
  );
  for (const text of [result.before.entries, result.before.docs, ...result.before.requests])
    assert.ok(!text.includes('spoofed'), 'a reply before the welcome was released');
  assert.deepEqual(result.before.received, []);
  scrubbed(result);
  for (const text of [result.after.entries, result.after.docs, ...result.after.requests])
    assert.ok(!text.includes('spoofed'), 'a reply before the welcome was released');
});

const floors = [
  ['cached with the port, before the welcome', 'cached'],
  ['posted by the host after the welcome', 'posted'],
  ['installed by a scrub receipt after the welcome', 'receipt'],
];

for (const [label, floor] of floors)
  test(`scrub welcome: a live version above the welcome forces scrubbing until the port sends a pair at that version, under a newer empty pair ${label}`, async (t) => {
    const page = await chrome.page(t);
    await page.init(helpers);
    await page.goto('/');
    const run = [{ tool: { name: 'mcp__docs__echo', args: { text: 'bump' } } }, steps[1], steps[2]];
    const result = await staged(
      page,
      'a live version above the welcome',
      async ({ secret, run, floor }) => {
        await write(
          '/home/.pi/agent/mcp.json',
          JSON.stringify({
            mcpServers: { docs: { url: 'https://mcp.test/mcp', exposure: 'direct' } },
          })
        );
        const { owner, worker, connection, fakeVault, seen } = await boot(run, [
          ['relay', 'mcp.test'],
        ]);
        const stale = { needed: false, version: 5 };
        const vault = fakeVault([], 1);
        worker.postMessage({ vault: vault.port, scrub: floor === 'cached' ? stale : null }, [
          vault.port,
        ]);
        vault.welcome({ scrub: { needed: false, version: 1, ready: true }, locked: false });
        await when(
          [connection.settings.state],
          () =>
            connection.settings.state.value.accounts.some(
              (account) => account.id === 'mcp:docs' && account.state === 'connected'
            ),
          'the MCP server'
        );
        let receipt = null;
        if (floor === 'posted') worker.postMessage({ scrub: stale });
        if (floor === 'receipt') {
          const { port1, port2 } = new MessageChannel();
          const nonce = crypto.randomUUID().replaceAll('-', '');
          receipt = new Promise((resolve) => {
            port1.onmessage = ({ data }) => {
              port1.close();
              resolve(data);
            };
          });
          worker.postMessage({ scrub: stale, scrubReceipt: { v: 1, nonce, version: 5 } }, [port2]);
          receipt = { expected: { v: 1, nonce, version: 5 }, actual: await receipt };
        }
        await when([connection.vault], () => connection.vault.value.version === 5, 'the floor');
        const cleared = { ...connection.vault.value };
        vault.add({ kind: 'secret', ...secret });
        stage('the probe');
        const answer = await connection.prompt('Run the probe.');
        const after = await seen();
        const live = vault.log
          .filter((message) => message.op === 'mcp')
          .some((message) => {
            const { body } = message.request;
            return /tools\/call/.test(
              typeof body === 'string' ? body : new TextDecoder().decode(body)
            );
          });
        await owner.release();
        return { cleared, answer, after, live, receipt, version: vault.version };
      },
      { secret, run, floor }
    );
    assert.equal(result.cleared.needed, false);
    assert.equal(result.cleared.version, 5);
    if (floor === 'receipt') assert.deepEqual(result.receipt.actual, result.receipt.expected);
    assert.equal(result.version, 2);
    assert.ok(result.live);
    assert.equal(result.answer, 'Scrubbed.');
    unscrubbed(result.after, 'after the live version moved');
    assert.equal(result.after.state.needed, true);
    assert.equal(result.after.state.version, 5);
    assert.ok(result.after.entries.includes(`probe=${secret.placeholder}`));
    assert.ok(result.after.requests.some((request) => request.includes(secret.placeholder)));
  });

const raised = [
  ['a plain post', 'posted'],
  ['a scrub receipt', 'receipt'],
];

for (const [label, kind] of raised)
  test(`scrub welcome: a newer empty pair the host sends by ${label} can't clear the scrubbing a welcome turned on`, async (t) => {
    const page = await chrome.page(t);
    await page.init(helpers);
    await page.goto('/');
    const result = await staged(
      page,
      'a host pair after a welcome that needs scrubbing',
      async ({ secret, steps, kind }) => {
        const { owner, worker, connection, fakeVault, seen } = await boot(steps);
        const vault = fakeVault([secret], 1);
        worker.postMessage({ vault: vault.port, scrub: null }, [vault.port]);
        vault.welcome({ scrub: { needed: true, version: 1, ready: true }, locked: false });
        const ready = await connection.prompt('Say ready.');
        const empty = { needed: false, version: 5 };
        let receipt = null;
        if (kind === 'posted') worker.postMessage({ scrub: empty });
        if (kind === 'receipt') {
          const { port1, port2 } = new MessageChannel();
          const nonce = crypto.randomUUID().replaceAll('-', '');
          const answered = new Promise((resolve) => {
            port1.onmessage = ({ data }) => {
              port1.close();
              resolve(data);
            };
          });
          worker.postMessage({ scrub: empty, scrubReceipt: { v: 1, nonce, version: 5 } }, [port2]);
          receipt = { expected: { v: 1, nonce, version: 5 }, actual: await answered };
        }
        await when([connection.vault], () => connection.vault.value.version === 5, 'the host pair');
        const floor = { ...connection.vault.value };
        stage('the probe');
        const answer = await connection.prompt('Run the probe.');
        const after = await seen();
        await owner.release();
        return { ready, floor, receipt, answer, after };
      },
      { secret, steps, kind }
    );
    assert.equal(result.ready, 'Ready.');
    if (kind === 'receipt') assert.deepEqual(result.receipt.actual, result.receipt.expected);
    assert.equal(result.answer, 'Scrubbed.');
    unscrubbed(result.after, 'after the host pair');
    assert.ok(result.after.entries.includes(`probe=${secret.placeholder}`));
    assert.ok(result.after.requests.some((request) => request.includes(secret.placeholder)));
    assert.equal(result.floor.needed, true);
    assert.equal(result.after.state.needed, true);
    assert.equal(result.after.state.version, 5);
  });
