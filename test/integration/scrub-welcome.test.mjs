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
  window.boot = async (steps) => {
    await import('/dist-test/page.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const { bootKernel } = await import('/kernel.js');
    stage('the kernel');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      ['novault', ''],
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
    return { owner, worker, connection, fakeVault, probe };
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
