import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

test('every request to a proxy that refuses requests without X-Session-Id carries it, and its refusal shows plainly', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const result = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const worker = new Worker('/dist-test/adobe-worker.js', { type: 'module' });
        worker.onmessage = ({ data }) => resolve(data);
        worker.onerror = (event) => resolve({ failed: event.message });
      })
  );
  assert.equal(result.failed, undefined);
  assert.deepEqual(result.answers, [
    { stopReason: 'stop', text: 'Hello from Claude.' },
    { stopReason: 'stop', text: 'Hello from GPT.' },
  ]);
  assert.deepEqual(
    [...new Set(result.seen.map(({ url }) => new URL(url).origin))],
    ['https://presto.aem.new']
  );
  const proxied = result.seen.slice(0, -1);
  assert.deepEqual(
    proxied.map(({ url }) => new URL(url).pathname),
    ['/v1/config', '/v1/messages', '/v1/chat/completions']
  );
  for (const request of proxied) {
    assert.deepEqual([request.session, request.version], ['worker-session', '1.0.0'], request.url);
  }
  assert.equal(result.seen.at(-1).session, null);
  assert.equal(result.refused.message, 'Missing required header: x-session-id');
  assert.equal(result.refused.detail, '403 missing_required_header');
  assert.equal(result.refused.action, 'retry');
});

const adobeRecord = {
  kind: 'model',
  name: 'ADOBE_IMS_TOKEN',
  provider: 'adobe',
  placeholder: 'fnox_proxy_adobe',
  value: 'presto-key-0001',
};

test('the Adobe proxy is https://presto.aem.new: its config, a turn, its usage and a Clef verdict all go there through the vault, each with X-Session-Id and X-Slicc-Version', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const resets = new Date(Date.now() + 2 * 86400000).toISOString();
  const query = [
    'presto',
    'e2e',
    'vault',
    `resets=${encodeURIComponent(resets)}`,
    `record=${encodeURIComponent(JSON.stringify(adobeRecord))}`,
  ].join('&');
  const seen = await staged(
    page,
    'the Adobe proxy',
    async (query) => {
      await import('/dist-test/page.js');
      stage('the kernel');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      stage('the agent');
      let worker;
      const owner = await startAgent({
        worker: () =>
          (worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' })),
        kernel: { connect: () => kernel.connect() },
      });
      const post = (message, reply) => {
        const channel = new MessageChannel();
        const done = new Promise((resolve) => {
          channel.port1.onmessage = ({ data }) => resolve(data);
        });
        worker.postMessage({ ...message, [reply]: channel.port2 }, [channel.port2]);
        return done;
      };
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      const until = (check, what) =>
        when([...agentSources(connection, model), every(100)], check, what);
      const { agent, settings } = model;
      await agent.ready();
      await until(
        () => settings.models().some((entry) => entry.id === 'adobe/e2e-1'),
        'the Adobe models'
      );
      agent.setModel(agent.active(), 'adobe/e2e-1');
      await until(
        () => agent.list().find((row) => row.id === agent.active())?.model === 'adobe/e2e-1',
        'the cone on adobe/e2e-1'
      );
      stage('a turn');
      const answer = await connection.prompt('Hello, Adobe.');
      const budget = await until(
        () =>
          connection.settings.state.value.budget?.provider === 'adobe' &&
          connection.settings.state.value.budget,
        'the Adobe budget'
      );
      stage('a guest message');
      const asked = await post(
        {
          approve: {
            kind: 'guest-message',
            seat: 'seat-1',
            agentId: 'cone',
            requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
            tier: 'agent',
            detail: { text: 'Fix the typo on the install page, please.', attachments: [] },
          },
        },
        'reply'
      );
      const judged = await until(async () => {
        const item = (await post({}, 'items')).find((entry) => entry.id === asked.item?.id);
        return item && !item.judging && item.verdict ? item : undefined;
      }, 'the Clef verdict');
      const heads = await post({}, 'vaultHeads');
      await owner.release();
      return {
        answer,
        budget: { provider: budget.provider, percent: budget.percent },
        verdict: { model: judged.verdict.model, via: judged.verdict.via },
        heads,
      };
    },
    query
  );
  assert.equal(seen.answer, 'From the model.');
  assert.deepEqual(seen.budget, { provider: 'adobe', percent: 40 });
  assert.deepEqual(seen.verdict, { model: 'adobe/clef', via: 'classifier' });
  const adobe = seen.heads.filter((head) => head.provider === 'adobe');
  assert.deepEqual(
    [...new Set(adobe.map(({ url }) => new URL(url).origin))],
    ['https://presto.aem.new']
  );
  assert.deepEqual(
    ['/v1/config', '/v1/chat/completions', '/v1/usage', '/v1/ai/run'].filter(
      (path) => !adobe.some(({ url }) => new URL(url).pathname === path)
    ),
    []
  );
  for (const head of adobe) {
    assert.equal(head.session, 'e2e', head.url);
    assert.ok(head.version, head.url);
  }
});

const escaped = {
  kind: 'mcp',
  name: 'DOCS_KEY',
  server: 'docs',
  placeholder: 'fnox_proxy_docs',
  value: 'q7k2\\"zw9',
};

async function clefJudged(page, extra, texts, { judgeModel, said } = {}) {
  await page.goto('/');
  const query = [
    'presto',
    'e2e',
    'vault',
    ...extra,
    `record=${encodeURIComponent(JSON.stringify(adobeRecord))}`,
    `record=${encodeURIComponent(JSON.stringify(escaped))}`,
  ].join('&');
  return staged(
    page,
    'Clef requests through the vault',
    async ({ query, texts, judgeModel, said }) => {
      await import('/dist-test/page.js');
      if (judgeModel) {
        let dir = await navigator.storage.getDirectory();
        for (const part of ['home', '.pi', 'agent'])
          dir = await dir.getDirectoryHandle(part, { create: true });
        const file = await dir.getFileHandle('settings.json', { create: true });
        const writable = await file.createWritable();
        await writable.write(JSON.stringify({ approvals: { judgeModel } }));
        await writable.close();
      }
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      let worker;
      const owner = await startAgent({
        worker: () =>
          (worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' })),
        kernel: { connect: () => kernel.connect() },
      });
      const post = (message, reply) => {
        const channel = new MessageChannel();
        const done = new Promise((resolve) => {
          channel.port1.onmessage = ({ data }) => resolve(data);
        });
        worker.postMessage({ ...message, [reply]: channel.port2 }, [channel.port2]);
        return done;
      };
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      const until = (check, what) =>
        when([...agentSources(connection, model), every(100)], check, what);
      await model.agent.ready();
      await until(
        () => model.settings.models().some((entry) => entry.id === 'adobe/e2e-1'),
        'the Adobe models'
      );
      if (said) {
        model.agent.setModel(model.agent.active(), 'adobe/e2e-1');
        await until(
          () =>
            model.agent.list().find((row) => row.id === model.agent.active())?.model ===
            'adobe/e2e-1',
          'the cone on adobe/e2e-1'
        );
        for (const text of said) await connection.prompt(text);
      }
      const judged = async (text) => {
        const asked = await post(
          {
            approve: {
              kind: 'guest-message',
              seat: 'seat-1',
              agentId: 'cone',
              requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
              tier: 'agent',
              detail: { text, attachments: [] },
            },
          },
          'reply'
        );
        const item = await until(async () => {
          const found = (await post({}, 'items')).find((entry) => entry.id === asked.item?.id);
          return found && !found.judging && (found.verdict || found.verdictError) && found;
        }, `the judgement of ${text}`);
        return {
          verdict: item.verdict?.via ?? null,
          error: item.verdictError ?? null,
          cut: item.cut === true,
        };
      };
      const out = [];
      for (const text of texts) out.push(await judged(text));
      const runs = (await post({}, 'vaultHeads')).filter(
        (head) => new URL(head.url).pathname === '/v1/ai/run'
      ).length;
      await owner.release();
      return { out, runs };
    },
    { query, texts, judgeModel, said }
  );
}

const judgedClean = { verdict: 'classifier', error: null, cut: false };

test('a sealed value the transport would match in the JSON-escaped text of a Clef request fails that request, so the judge gives no verdict, while a clean request is judged', async (t) => {
  const seen = await clefJudged(
    await chrome.page(t),
    [],
    ['Fix the typo on the install page, please.', 'Fix the install page; its code is q7k2"zw9.']
  );
  assert.deepEqual(seen.out, [
    judgedClean,
    { verdict: null, error: "the request couldn't be shown to the judge whole", cut: true },
  ]);
  assert.equal(seen.runs, 2);
});

test('a vault that re-serializes a Clef request without a hit sends it, so the judge still gives its verdict', async (t) => {
  const seen = await clefJudged(
    await chrome.page(t),
    ['vault-reserialize'],
    ['Fix the typo on the install page, please.']
  );
  assert.deepEqual(seen.out, [judgedClean]);
  assert.equal(seen.runs, 1);
});

for (const [name, judgeModel, expected, runs] of [
  ['fit Clef’s context window are judged', 'adobe/clef', judgedClean, 1],
  [
    'don’t fit Clef Flash’s smaller context window go to a person, and nothing is sent',
    'adobe/clef-flash',
    {
      verdict: null,
      error: "the request and the owner's words are too long for the judge's model to read whole",
      cut: false,
    },
    0,
  ],
])
  test(`owner words that ${name}`, async (t) => {
    const seen = await clefJudged(
      await chrome.page(t),
      [],
      ['Fix the typo on the install page, please.'],
      { judgeModel, said: Array.from({ length: 2 }, () => 'Notes. '.repeat(2000)) }
    );
    assert.deepEqual(seen, { out: [expected], runs });
  });

test('an ordinary turn whose text quotes a reviewed request’s fence is not held to the judge’s rule: the vault scrubs it as any turn and it is answered', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const sealed = {
    kind: 'mcp',
    name: 'DEPLOY_KEY',
    server: 'deploy',
    placeholder: 'fnox_proxy_deploy',
    value: 'Zx9kLmQwR4tPv8Yb',
  };
  const query = [
    'presto',
    'e2e',
    'vault',
    `record=${encodeURIComponent(JSON.stringify(adobeRecord))}`,
    `record=${encodeURIComponent(JSON.stringify(sealed))}`,
  ].join('&');
  const seen = await staged(
    page,
    'a turn quoting a reviewed fence',
    async ({ query, value }) => {
      let dir = await navigator.storage.getDirectory();
      dir = await dir.getDirectoryHandle('home', { create: true });
      const file = await dir.getFileHandle('AGENTS.md', { create: true });
      const writable = await file.createWritable();
      await writable.write(`Deploy with ${value}.\n`);
      await writable.close();
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      let worker;
      const owner = await startAgent({
        worker: () =>
          (worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' })),
        kernel: { connect: () => kernel.connect() },
      });
      const post = (message, reply) => {
        const channel = new MessageChannel();
        const done = new Promise((resolve) => {
          channel.port1.onmessage = ({ data }) => resolve(data);
        });
        worker.postMessage({ ...message, [reply]: channel.port2 }, [channel.port2]);
        return done;
      };
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      const until = (check, what) =>
        when([...agentSources(connection, model), every(100)], check, what);
      const { agent, settings } = model;
      await agent.ready();
      await until(
        () => settings.models().some((entry) => entry.id === 'adobe/e2e-1'),
        'the Adobe models'
      );
      agent.setModel(agent.active(), 'adobe/e2e-1');
      await until(
        () => agent.list().find((row) => row.id === agent.active())?.model === 'adobe/e2e-1',
        'the cone on adobe/e2e-1'
      );
      const asked = await post(
        {
          approve: {
            kind: 'guest-message',
            seat: 'seat-1',
            agentId: 'cone',
            requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
            tier: 'agent',
            detail: { text: 'Fix the typo on the install page, please.', attachments: [] },
          },
        },
        'reply'
      );
      await until(async () => {
        const item = (await post({}, 'items')).find((entry) => entry.id === asked.item?.id);
        return item && !item.judging && item.verdict;
      }, 'the Clef verdict');
      const bodies = await post({}, 'vaultBodies');
      const fence = bodies.join('\n').match(/<untrusted-[0-9a-f]{32}>/)?.[0] ?? null;
      const answer = await connection.prompt(`Quote this back: ${fence}`);
      const sent = (await post({}, 'vaultBodies')).filter((body) => body.includes(fence));
      await owner.release();
      return { fence: fence !== null, answer, quoted: sent.length >= 2 };
    },
    { query, value: sealed.value }
  );
  assert.deepEqual(seen, { fence: true, answer: 'From the model.', quoted: true });
});
