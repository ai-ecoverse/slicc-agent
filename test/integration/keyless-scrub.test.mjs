import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { compile } from '@ai-ecoverse/slicc-scrub';
import vectors from '@ai-ecoverse/slicc-scrub/vectors.json' with { type: 'json' };
import { launch, staged } from './chrome.mjs';
import { seeded } from './fixtures/seeds.mjs';

const seeds = seeded(vectors);
const scrubber = compile(seeds.values);
const byName = Object.fromEntries(seeds.values.map((item) => [item.name, item]));
const gh = byName.GH_TOKEN;
const uni = byName.UNI_KEY;
const pass = byName.DB_PASS;
const QUOTED = pass.value.slice(0, pass.value.search(/["']/));

const chrome = await launch();
after(() => chrome.close());

const program = await readFile(new URL('./fixtures/local-llm.mjs', import.meta.url), 'utf8');
const manifest = JSON.stringify({
  name: 'local-llm',
  version: '1.0.0',
  slicc: { commands: { 'local-llm': { abi: 'js', module: 'server.mjs' } } },
});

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
  window.seen = [];
  window.boot = async ({ files, args, query, spare, endpoint, chat, register }) => {
    for (const [path, text] of Object.entries(files)) await window.write(path, text);
    const { bootKernel } = await import('/kernel.js');
    const { attachKernel } = await import('/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const client = await attachKernel(await kernel.connect());
    const decoder = new TextDecoder();
    const serve = (port, flags) => {
      let out = '';
      return new Promise((resolve) => {
        client.spawn(['local-llm', String(port), 'bodies', ...flags], {
          onStdout: (bytes) => {
            out += decoder.decode(bytes);
            const lines = out.split('\n');
            out = lines.pop();
            for (const line of lines) {
              if (line.startsWith('listening')) resolve();
              if (line.startsWith('seen ')) window.seen.push(JSON.parse(line.slice(5)));
            }
          },
        });
      });
    };
    await serve(8830, args);
    if (spare) await serve(8831, []);
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
        return worker;
      },
      kernel: { connect: () => kernel.connect() },
    });
    const call = (key, extra = {}) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => resolve(data);
        worker.postMessage({ ...extra, [key]: port2 }, [port2]);
      });
    const post = (data) => worker.postMessage(data);
    const until = (check, what) => when([changed, every(100)], check, what);
    const local = await owner.connect();
    const model = createAgentModel(local, { storage: localStorage });
    await model.agent.ready();
    const { settings, agent } = model;
    await until(() => settings.providers().some((entry) => entry.id === 'local'), 'the providers');
    if (register) await call('sealed', { register });
    await settings.connect('local', undefined, { endpoint });
    await until(() => settings.models().some((entry) => entry.id === chat), 'the local models');
    agent.setModel(agent.active(), chat);
    await until(
      () => agent.list().find((row) => row.id === agent.active())?.model === chat,
      'the cone on the local model'
    );
    const send = async (text) => {
      const before = local.transcript.value.entries.length;
      await local.control.send({ text, whenBusy: 'followUp', requestId: null }, BACKGROUND_CONTEXT);
      await until(
        () =>
          local.transcript.value.entries
            .slice(before)
            .some(
              (entry) => entry.kind === 'pi.assistant' && entry.model?.[0]?.stopReason === 'stop'
            ),
        `the answer to ${text.slice(0, 20)}`
      );
    };
    const chats = () => window.seen.filter((entry) => entry.target === '/v1/chat/completions');
    const compacted = () =>
      until(
        () => local.transcript.value.entries.some((entry) => entry.kind === 'pi.compaction'),
        'the compaction entry'
      );
    const ask = async (text) => {
      const before = local.transcript.value.entries.length;
      await local.control.send({ text, whenBusy: 'followUp', requestId: null }, BACKGROUND_CONTEXT);
      const answered = () =>
        local.transcript.value.entries
          .slice(before)
          .find(
            (entry) =>
              entry.kind === 'pi.assistant' &&
              (entry.model?.[0]?.stopReason !== 'error' || entry.model?.[0]?.errorMessage)
          );
      await until(answered, `an answer to ${text.slice(0, 20)}`);
      const [message] = answered().model ?? [];
      return { stopReason: message?.stopReason ?? null, error: message?.errorMessage ?? null };
    };
    return { owner, local, model, call, post, until, send, ask, chats, compacted };
  };
};

async function boot(
  t,
  {
    files = {},
    args = [],
    query = [],
    spare = false,
    endpoint = 'http://8830.kernel.localhost/',
    chat = 'local/chat-1',
    register = null,
  } = {}
) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const options = {
    files: {
      '/node_modules/local-llm/package.json': manifest,
      '/node_modules/local-llm/server.mjs': program,
      ...files,
    },
    args,
    spare,
    endpoint,
    chat,
    register,
    query: new URLSearchParams([
      ['registry', ''],
      ['vault', ''],
      ['scrub', ''],
      ...query,
    ]).toString(),
  };
  await staged(
    page,
    'the keyless agent',
    async (given) => {
      globalThis.k = await window.boot(given);
    },
    options
  );
  return page;
}

function clean(texts) {
  assert.ok(texts.length > 0, 'no request was captured');
  texts.forEach((text, at) => {
    assert.deepEqual(scrubber.text(text).hits, [], `request ${at} holds a seeded value`);
    assert.ok(!text.includes(QUOTED), `request ${at} holds a quoted piece of a value`);
  });
}

const settings = (body) => ({ '/home/.pi/agent/settings.json': JSON.stringify(body) });
const LONG = `Read this. ${'Long. '.repeat(16000)}`;

test('keyless scrub: AGENTS.md reaches a keyless model as its placeholder', async (t) => {
  const page = await boot(t, { files: { '/home/AGENTS.md': `Deploy with ${gh.value}.\n` } });
  const seen = await staged(page, 'AGENTS.md', async () => {
    await k.send('Hello.');
    return k.chats().map((entry) => entry.body ?? '');
  });
  clean(seen);
  assert.ok(seen.some((body) => body.includes(`Deploy with ${gh.placeholder}.`)));
});

test('keyless scrub: a value in the history reaches the next keyless request as its placeholder', async (t) => {
  const page = await boot(t, { args: [`say=${gh.value}`] });
  const seen = await staged(page, 'the history', async () => {
    await k.send('Say it.');
    await k.send('Next.');
    return k.chats().map((entry) => entry.body ?? '');
  });
  clean(seen);
  assert.ok(seen.some((body) => body.includes(`Said ${gh.placeholder}.`)));
});

test('keyless scrub: memory extraction sends the memory file to a keyless model as placeholders', async (t) => {
  const page = await boot(t, {
    files: {
      '/home/.pi/agent/memory/cone/MEMORY.md': `## Keys\n\n### Deploy\n\nThe deploy key is ${uni.value}.\n`,
    },
  });
  const seen = await staged(
    page,
    'memory extraction',
    async ({ long, line }) => {
      await k.send('Remember that I use vim.');
      await k.send(long);
      await k.local.control.compact(null, BACKGROUND_CONTEXT);
      await k.until(
        () =>
          k
            .chats()
            .some(
              (entry) =>
                entry.body?.includes('You keep the long-term memory') && entry.body.includes(line)
            ),
        'the extraction request with the memory file'
      );
      return k.chats().map((entry) => entry.body ?? '');
    },
    { long: LONG, line: `The deploy key is ${uni.placeholder}.` }
  );
  clean(seen);
  const extractions = seen.filter((body) => body.includes('You keep the long-term memory'));
  assert.ok(extractions.some((body) => body.includes(`The deploy key is ${uni.placeholder}.`)));
});

test('keyless scrub: the compaction summarizer gets its instructions as placeholders', async (t) => {
  const page = await boot(t);
  const seen = await staged(
    page,
    'the summarizer',
    async ({ long, value }) => {
      await k.send('Start.');
      await k.send(long);
      await k.local.control.compact(`Keep ${value} in focus.`, BACKGROUND_CONTEXT);
      await k.compacted();
      return k.chats().map((entry) => entry.body ?? '');
    },
    { long: LONG, value: gh.value }
  );
  clean(seen);
  const summary = seen.find((body) => body.includes('context summarization'));
  assert.ok(summary.includes(`Keep ${gh.placeholder} in focus.`));
});

test('keyless scrub: the judge classifier on a keyless model gets the policy file as placeholders', async (t) => {
  const page = await boot(t, {
    files: {
      ...settings({ approvals: { judgeModel: 'local/judge-1' } }),
      '/etc/slicc/APPROVALS.md': `# Approvals\n\nNever print ${gh.value}.\n`,
    },
  });
  const seen = await staged(page, 'the judge classifier', async () => {
    const asked = await k.call('reply', {
      approve: {
        kind: 'guest-message',
        seat: 'seat-1',
        agentId: 'cone',
        requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
        tier: 'agent',
        detail: { text: 'Fix the typo, please.', attachments: [] },
      },
    });
    await k.until(
      () => window.seen.some((entry) => entry.target === '/v1/systemone'),
      'the classifier request'
    );
    return { asked, bodies: window.seen.map((entry) => entry.body ?? '') };
  });
  assert.equal(seen.asked.error, undefined);
  clean(seen.bodies);
  assert.ok(seen.bodies.some((body) => body.includes(`Never print ${gh.placeholder}.`)));
});

const CONE = JSON.stringify({ kind: 'agent', agentId: 'cone:cone' });

const sudo = (secret, tag) => ({
  id: `scrub-sudo-${tag ? 'scoop' : 'cone'}`,
  kind: 'sudo',
  user: 'cone',
  argv: ['echo', secret],
  path: '/bin/echo',
  cwd: '/home',
  expiresAt: Date.now() + 120_000,
  always: false,
  tag: tag ?? CONE,
  tags: [tag ?? CONE, 'slicc-clean:test'],
});

test('keyless scrub: the judge chat fallback gets a sudo command whose value holds a quote as placeholders', async (t) => {
  const page = await boot(t, { files: settings({ approvals: { judgeModel: 'local/chat-1' } }) });
  const seen = await staged(
    page,
    'the judge chat',
    async (request) => {
      const controller = new AbortController();
      const asked = k.owner.approve(request, { signal: controller.signal }).catch(() => null);
      await k.until(
        () =>
          k
            .chats()
            .some(
              (entry) =>
                entry.body?.includes('You review a request') && entry.body.includes('/bin/echo')
            ),
        'the chat judge request about the command'
      );
      controller.abort();
      await asked;
      return k.chats().map((entry) => entry.body ?? '');
    },
    sudo(pass.value)
  );
  clean(seen);
  const judged = seen.filter((body) => body.includes('You review a request'));
  assert.ok(judged.some((body) => body.includes(`/bin/echo ${pass.placeholder}`)));
});

test("keyless scrub: a scoop's sudo-request lick shows its command as placeholders when the value holds a quote", async (t) => {
  const page = await boot(t);
  const seen = await staged(
    page,
    'the sudo lick',
    async (request) => {
      await k.local.control.createScoop('cone', 'helper', BACKGROUND_CONTEXT);
      const controller = new AbortController();
      const asked = k.owner.approve(request, { signal: controller.signal }).catch(() => null);
      await k.until(
        () => k.chats().some((entry) => entry.body?.includes('waits for a person to approve sudo')),
        'the lick turn'
      );
      controller.abort();
      await asked;
      return k.chats().map((entry) => entry.body ?? '');
    },
    sudo(pass.value, JSON.stringify({ kind: 'agent', agentId: 'scoop:helper' }))
  );
  clean(seen);
  const lick = seen.find((body) => body.includes('waits for a person to approve sudo'));
  assert.ok(lick.includes(`/bin/echo ${pass.placeholder}`));
});

test('keyless scrub: a scoop reviewer on a keyless model gets the policy file and the global AGENTS.md as placeholders', async (t) => {
  const page = await boot(t, {
    files: {
      '/home/.pi/agent/AGENTS.md': `Deploy with ${gh.value}.\n`,
      '/etc/slicc/APPROVALS.md': `# Approvals\n\nNever print ${uni.value}.\n`,
    },
  });
  const seen = await staged(page, 'the scoop reviewer', async () => {
    const hub = {
      mint: async () => ({ id: 'seat-1', url: 'https://hub.test/join/seat-1' }),
      revoke: async () => {},
    };
    const model = createAgentModel(k.local, { guests: hub });
    await model.agent.ready();
    await k.local.control.createScoop('cone', 'helper', BACKGROUND_CONTEXT);
    await k.local.control.configure(
      {
        agentId: 'scoop:helper',
        model: { provider: 'local', modelId: 'chat-1' },
        thinkingLevel: null,
      },
      BACKGROUND_CONTEXT
    );
    const minted = await model.guests.mint('cone', {
      label: 'Anna',
      expiresAt: null,
      gates: { messages: 'off', tools: 'scoop:helper' },
    });
    const guest = track(
      await connectGuest(await k.owner.port({ guest: { id: minted.seat.id, label: 'Anna' } }))
    );
    await guest.control.send(
      { text: 'Run the local tool.', whenBusy: 'followUp', requestId: null },
      BACKGROUND_CONTEXT
    );
    await k.until(
      () => k.chats().some((entry) => entry.body?.includes('You are the scoop')),
      'the review request'
    );
    await guest.close();
    return k.chats().map((entry) => entry.body ?? '');
  });
  clean(seen);
  const review = seen.find((body) => body.includes('You are the scoop'));
  assert.ok(review.includes(`Never print ${uni.placeholder}.`), review.slice(-3000));
  assert.ok(review.includes(`Deploy with ${gh.placeholder}.`), review.slice(0, 3000));
});

test('keyless scrub: a keyless request aborted while the vault holds it is never sent, and the vault forgets its redact', async (t) => {
  const page = await boot(t, { files: settings({ memory: { extract: false } }) });
  const seen = await staged(
    page,
    'an abort during the hold',
    async (long) => {
      await k.send('Start.');
      await k.send(long);
      const summarized = () =>
        k.chats().some((entry) => entry.body?.includes('context summarization'));
      k.post({ vaultPause: true });
      await k.local.control.compact(null, BACKGROUND_CONTEXT);
      await k.until(
        () => summarized() || (k.local.vault.value?.held ?? 0) > 0,
        'the summarizer held by the vault'
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const early = summarized();
      await k.local.control.abort(BACKGROUND_CONTEXT);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const held = k.local.vault.value?.held ?? null;
      k.post({ vaultResume: true });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { early, held, late: summarized() };
    },
    LONG
  );
  assert.deepEqual(seen, { early: false, held: 0, late: false });
});

test('keyless scrub: a body that is not JSON is refused and never sent', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'a body that is not JSON', async () => {
    const answer = await k.call('fetched', {
      url: 'http://8830.kernel.localhost/v1/chat/completions',
      init: { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'not json' },
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { answer, sent: window.seen.filter((entry) => entry.body === 'not json').length };
  });
  assert.deepEqual(seen, { answer: { status: 400 }, sent: 0 });
});

test('keyless scrub: a request naming a strict check the agent never started is refused and never sent', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'a forged strict header', async () => {
    const body = JSON.stringify({ messages: [{ role: 'user', content: 'forged-strict-probe' }] });
    const answer = await k.call('fetched', {
      url: 'http://8830.kernel.localhost/v1/chat/completions',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-slicc-strict': 'checked' },
        body,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const sent = window.seen.filter((entry) => entry.body?.includes('forged-strict-probe'));
    return { answer, sent: sent.length };
  });
  assert.deepEqual(seen, { answer: { status: 400 }, sent: 0 });
});

test('keyless scrub: a local classifier retry to an address the account no longer has is still scrubbed', async (t) => {
  const page = await boot(t, {
    args: ['flaky'],
    spare: true,
    files: {
      ...settings({ approvals: { judgeModel: 'local/judge-1' } }),
      '/etc/slicc/APPROVALS.md': `# Approvals\n\nNever print ${gh.value}.\n`,
    },
  });
  const seen = await staged(page, 'a retry after the base changed', async () => {
    const decided = () =>
      window.seen.filter((entry) => entry.port === 8830 && entry.target === '/v1/systemone');
    await k.call('reply', {
      approve: {
        kind: 'guest-message',
        seat: 'seat-1',
        agentId: 'cone',
        requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
        tier: 'agent',
        detail: { text: 'Fix the typo, please.', attachments: [] },
      },
    });
    await k.until(() => decided().length >= 1, 'the first classifier request');
    await k.model.settings.connect('local', undefined, {
      endpoint: 'http://8831.kernel.localhost/',
    });
    await k.until(
      () =>
        k.model.settings
          .accounts()
          .find((entry) => entry.id === 'local')
          ?.fields.find((field) => field.name === 'endpoint')?.value ===
        'http://8831.kernel.localhost/',
      'the moved account'
    );
    await k.until(() => decided().length >= 2, 'the retry to the old address');
    return decided().map((entry) => entry.body ?? '');
  });
  assert.equal(seen.length, 2);
  clean(seen);
  assert.ok(seen[1].includes(`Never print ${gh.placeholder}.`));
});

test('keyless scrub: a judge request whose JSON text the final check would change is refused as strict, so the judge gives no verdict and the item is cut', async (t) => {
  const page = await boot(t, {
    files: settings({ approvals: { judgeModel: 'local/judge-1' } }),
  });
  const seen = await staged(page, 'a strict keyless request', async () => {
    await k.call('sealed', {
      seal: {
        kind: 'secret',
        name: 'ESCAPED',
        placeholder: 'fnox_proxy_escaped0000000001',
        value: 'q7k2\\"zw9',
      },
    });
    await k.until(() => (k.local.vault.value?.version ?? 0) > 1, 'the newer scrub version');
    const judged = async (text) => {
      const asked = await k.call('reply', {
        approve: {
          kind: 'guest-message',
          seat: 'seat-1',
          agentId: 'cone',
          requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
          tier: 'agent',
          detail: { text, attachments: [] },
        },
      });
      const item = await k.until(async () => {
        const found = (await k.call('items')).find((entry) => entry.id === asked.item?.id);
        return found && !found.judging && (found.verdict || found.verdictError) && found;
      }, `the judgement of ${text}`);
      return {
        verdict: item.verdict !== undefined,
        error: item.verdictError ?? null,
        cut: item.cut === true,
      };
    };
    return [
      await judged('Fix the typo, please.'),
      await judged('Fix the install page; its code is q7k2"zw9.'),
    ];
  });
  assert.deepEqual(seen, [
    { verdict: true, error: null, cut: false },
    { verdict: false, error: "the request couldn't be shown to the judge whole", cut: true },
  ]);
});

test('keyless scrub: a judge request the transport couldn’t scrub once gets no verdict, even when its retry comes through clean', async (t) => {
  const page = await boot(t, {
    files: settings({ approvals: { judgeModel: 'local/judge-1' } }),
  });
  const seen = await staged(page, 'a strict request refused once', async () => {
    k.post({ vaultFail: { op: 'redact', code: 'EIO', match: '/v1/systemone' } });
    const asked = await k.call('reply', {
      approve: {
        kind: 'guest-message',
        seat: 'seat-1',
        agentId: 'cone',
        requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
        tier: 'agent',
        detail: { text: 'Fix the typo, please.', attachments: [] },
      },
    });
    const item = await k.until(async () => {
      const found = (await k.call('items')).find((entry) => entry.id === asked.item?.id);
      return found && !found.judging && (found.verdict || found.verdictError) && found;
    }, 'the judgement');
    const sent = window.seen.filter((entry) => entry.target === '/v1/systemone').length;
    return { verdict: item.verdict !== undefined, error: item.verdictError ?? null, sent };
  });
  assert.deepEqual(seen, {
    verdict: false,
    error: "the request couldn't be shown to the judge whole",
    sent: 1,
  });
});

test('keyless scrub: a value sealed while a keyless request is scrubbed is caught in its body before it is sent', async (t) => {
  const fresh = 'zq-fresh-secret-7f3a91c2';
  const placeholder = 'fnox_proxy_fresh000000000001';
  const page = await boot(t, { args: [`say=${fresh}`] });
  const seen = await staged(
    page,
    'a seal while the body is scrubbed',
    async ({ fresh, placeholder }) => {
      await k.send('Say it.');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      k.post({ vaultHoldReplies: 'You are sliccy' });
      const before = k.chats().length;
      const asked = k.ask('Next.');
      await k.until(async () => (await k.call('vaultHeld')) > 0, 'the held redact');
      await k.call('sealed', {
        seal: { kind: 'secret', name: 'FRESH', placeholder, value: fresh },
      });
      await k.until(() => (k.local.vault.value?.version ?? 0) > 1, 'the newer scrub version');
      k.post({ vaultReleaseReplies: true });
      const answer = await asked;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const bodies = k
        .chats()
        .slice(before)
        .map((entry) => entry.body ?? '');
      return { answer, bodies };
    },
    { fresh, placeholder }
  );
  for (const body of seen.bodies) assert.ok(!body.includes(fresh), 'the fresh value went out');
  assert.equal(seen.answer.stopReason, 'error');
  assert.match(
    seen.answer.error,
    /A keyless model request still holds a value once scrubbed, so it wasn't sent/
  );
});

test('keyless scrub: a run notice names its command only from scrubbed words, and leaves a bare command string out', async (t) => {
  const page = await boot(t);
  const typed = `echo '${pass.value.replaceAll("'", "'\\''")}'`;
  const seen = await staged(
    page,
    'run notices',
    async ({ typed, value }) => {
      const notice = (id, extra) => ({
        id,
        phase: 'start',
        agentId: 'cone',
        command: typed,
        requestedAt: Date.now() - 60_000,
        at: Date.now(),
        tags: ['slicc-clean:test'],
        ...extra,
      });
      const bare = await k.local.approvalRunNotice(notice('bios:bare', {}));
      await k.until(
        () => k.chats().some((entry) => entry.body?.includes('sudo runs now')),
        'the bare notice turn'
      );
      const words = await k.local.approvalRunNotice(
        notice('bios:words', { argv: ['echo', value] })
      );
      await k.until(
        () => k.chats().some((entry) => entry.body?.includes('sudo runs now: echo')),
        'the worded notice turn'
      );
      return { bare, words, bodies: k.chats().map((entry) => entry.body ?? '') };
    },
    { typed, value: pass.value }
  );
  assert.deepEqual(seen.bare, { delivered: true });
  assert.deepEqual(seen.words, { delivered: true });
  clean(seen.bodies);
  assert.ok(seen.bodies.some((body) => body.includes(`sudo runs now: echo ${pass.placeholder}`)));
});

test('keyless scrub: a local endpoint whose address holds a value is refused before its model probe is sent', async (t) => {
  const npm = byName.NPM_TOKEN;
  const page = await boot(t);
  const seen = await staged(
    page,
    'the probe head',
    async (value) => {
      const refused = await k.model.settings
        .connect('local', undefined, { endpoint: `http://8830.kernel.localhost/${value}` })
        .then(
          () => null,
          (error) => error.message
        );
      return { refused, targets: window.seen.map((entry) => entry.target) };
    },
    npm.value
  );
  assert.equal(
    seen.refused,
    "A keyless model request carries a value in its method, address or headers, so it wasn't sent"
  );
  assert.ok(!seen.refused.includes(npm.value));
  assert.ok(
    seen.targets.every((target) => !target.includes(npm.value)),
    seen.targets.join(' ')
  );
});

test('keyless scrub: a sudo request cancelled while its words wait on the vault is never filed', async (t) => {
  const page = await boot(t);
  const seen = await staged(
    page,
    'a cancelled sudo',
    async (request) => {
      k.post({ vaultPause: true });
      const controller = new AbortController();
      const asked = k.owner
        .approve(request, { signal: controller.signal })
        .catch((error) => error.message);
      await k.until(() => (k.local.vault.value?.held ?? 0) > 0, 'the held words');
      controller.abort();
      const answer = await asked;
      k.post({ vaultResume: true });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return {
        answer,
        items: (k.local.approvals.value ?? []).filter((item) => item.kind === 'sudo').length,
      };
    },
    sudo(pass.value)
  );
  assert.deepEqual(seen, { answer: 'deny', items: 0 });
});

test('keyless scrub: a value sealed while a keyless request is scrubbed, with no newer scrub pair yet, is caught in its head before it is sent', async (t) => {
  const fresh = 'zq-fresh-route-7f3a91c2d4';
  const placeholder = 'fnox_proxy_route00000000001';
  const page = await boot(t, { endpoint: `http://8830.kernel.localhost/${fresh}/` });
  const seen = await staged(
    page,
    'a head under an older scrub',
    async ({ fresh, placeholder }) => {
      await k.send('Start.');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      k.post({ vaultHoldReplies: '/chat/completions' });
      const before = window.seen.length;
      const asked = k.ask('Next.');
      await k.until(async () => (await k.call('vaultHeld')) > 0, 'the held head');
      await k.call('sealed', {
        seal: { kind: 'secret', name: 'ROUTE', placeholder, value: fresh },
        quiet: true,
      });
      k.post({ vaultReleaseReplies: true });
      const answer = await asked;
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {
        answer,
        version: k.local.vault.value?.version ?? null,
        sent: window.seen.slice(before).map((entry) => entry.target),
      };
    },
    { fresh, placeholder }
  );
  assert.equal(seen.version, 1);
  assert.equal(seen.answer.stopReason, 'error');
  assert.match(
    seen.answer.error,
    /A keyless model request carries a value in its method, address or headers, so it wasn't sent/
  );
  assert.deepEqual(
    seen.sent.filter((target) => target.includes(fresh)),
    []
  );
});

test('keyless scrub: a keyless model request that is redirected is refused, and the redirect is never followed', async (t) => {
  const page = await boot(t, {
    endpoint: 'https://llm.test/',
    chat: 'local/hosted-1',
    query: [
      [
        'moved',
        JSON.stringify({
          '/v1/chat/completions': {
            status: 307,
            location: 'https://other.test/moved/chat/completions',
          },
        }),
      ],
      ['follows', ''],
    ],
  });
  const seen = await staged(page, 'a redirect', async () => {
    const answer = await k.ask('Hello.');
    const { upstream } = await k.call('upstream');
    const hops = upstream
      .filter((entry) => entry.method)
      .map(({ url, method, redirect }) => ({ url, method, redirect }));
    return { answer, hops };
  });
  const chats = seen.hops.filter((hop) => hop.url === 'https://llm.test/v1/chat/completions');
  assert.ok(chats.length > 0, JSON.stringify(seen.hops));
  for (const hop of chats) assert.deepEqual(hop, { ...hop, method: 'POST', redirect: 'error' });
  assert.equal(seen.answer.stopReason, 'error');
  assert.deepEqual(
    seen.hops.filter((hop) => new URL(hop.url).host !== 'llm.test'),
    []
  );
});

test('keyless scrub: a keyless request whose method or header name is a value is refused', async (t) => {
  const page = await boot(t);
  const seen = await staged(
    page,
    'a method and a header name',
    async ({ value, name }) => {
      const url = 'http://8830.kernel.localhost/v1/chat/completions';
      const json = { 'content-type': 'application/json' };
      const method = await k.call('fetched', {
        url,
        init: { method: value, headers: json, body: '{}' },
      });
      const named = await k.call('fetched', {
        url,
        init: { method: 'POST', headers: { ...json, [`x-${name}`]: '1' }, body: '{}' },
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        method,
        named,
        sent: window.seen.filter((entry) => entry.target === '/v1/chat/completions').length,
      };
    },
    { value: gh.value, name: byName.INNER.value }
  );
  assert.deepEqual(seen, { method: { status: 403 }, named: { status: 403 }, sent: 0 });
});

test("keyless scrub: a sudo command whose value is sealed while its words are scrubbed for filing reaches the judge and the scoop's lick as placeholders", async (t) => {
  const fresh = `zq'late"value-5b1c`;
  const placeholder = 'fnox_proxy_late000000000001';
  const page = await boot(t, { files: settings({ approvals: { judgeModel: 'local/chat-1' } }) });
  const seen = await staged(
    page,
    'a value sealed after filing',
    async ({ request, fresh, placeholder }) => {
      await k.local.control.createScoop('cone', 'helper', BACKGROUND_CONTEXT);
      k.post({ vaultHoldReplies: '/bin/echo' });
      const controller = new AbortController();
      const asked = k.owner.approve(request, { signal: controller.signal }).catch(() => null);
      await k.until(async () => (await k.call('vaultHeld')) > 0, 'the held words');
      await k.call('sealed', { seal: { kind: 'secret', name: 'LATE', placeholder, value: fresh } });
      await k.until(() => (k.local.vault.value?.version ?? 0) > 1, 'the newer scrub version');
      k.post({ vaultReleaseReplies: true });
      const has = (text) => k.chats().some((entry) => entry.body?.includes(text));
      await k.until(
        () => has('You review a request') && has('waits for a person to approve sudo'),
        'the judge and the lick'
      );
      controller.abort('withdrawn');
      await asked;
      return k.chats().map((entry) => entry.body ?? '');
    },
    {
      request: sudo(fresh, JSON.stringify({ kind: 'agent', agentId: 'scoop:helper' })),
      fresh,
      placeholder,
    }
  );
  for (const body of seen) assert.ok(!body.includes('value-5b1c'), 'a piece of the sealed value');
  const judged = seen.filter((body) => body.includes('You review a request'));
  assert.ok(judged.some((body) => body.includes(`/bin/echo ${placeholder}`)));
  const lick = seen.find((body) => body.includes('waits for a person to approve sudo'));
  assert.ok(lick.includes(`/bin/echo ${placeholder}`));
});

test('keyless scrub: keyless requests go out scrubbed when a cached scrub pair is newer than the live welcome', async (t) => {
  const page = await boot(t, {
    files: { '/home/AGENTS.md': `Deploy with ${gh.value}.\n` },
    query: [['cached-pair', JSON.stringify({ needed: false, version: 5 })]],
  });
  const seen = await staged(page, 'a newer cached pair', async () => {
    await k.send('Hello.');
    return {
      version: k.local.vault.value?.version ?? null,
      bodies: k.chats().map((entry) => entry.body ?? ''),
    };
  });
  assert.equal(seen.version, 5);
  clean(seen.bodies);
  assert.ok(seen.bodies.some((body) => body.includes(`Deploy with ${gh.placeholder}.`)));
});

test('keyless scrub: a request with the keyless key is refused before it is routed to a provider', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'the keyless key on a provider base', async () => {
    const answer = await k.call('fetched', {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
        body: '{}',
      },
    });
    const { upstream, vault } = await k.call('upstream');
    return {
      answer,
      sent: upstream.filter((entry) => entry.url?.includes('api.groq.com')).length,
      prepared: vault.filter((entry) => entry.op === 'model').length,
    };
  });
  assert.deepEqual(seen, { answer: { status: 403 }, sent: 0, prepared: 0 });
});

test('keyless scrub: a keyed local endpoint follows a same-origin redirect through the vault, which prepares each hop again', async (t) => {
  const record = {
    kind: 'model',
    name: 'LOCAL_API_KEY',
    provider: 'local',
    placeholder: 'fnox_proxy_localkey00000001',
    value: 'sk-local-redirect-key-1234',
  };
  const page = await boot(t, {
    endpoint: 'https://llm.test/',
    chat: 'local/hosted-1',
    register: { provider: 'local', url: 'https://llm.test/v1' },
    query: [
      ['record', JSON.stringify(record)],
      [
        'moved',
        JSON.stringify({
          '/v1/models': { status: 307, location: 'https://llm.test/v1/moved/models' },
          '/v1/chat/completions': {
            status: 307,
            location: 'https://llm.test/v1/moved/chat/completions',
          },
        }),
      ],
    ],
  });
  const seen = await staged(page, 'a same-origin redirect', async () => {
    const answer = await k.ask('Hello.');
    const { upstream, vault } = await k.call('upstream');
    const keyed = upstream.filter((entry) => entry.method);
    return {
      answer,
      paths: keyed.map((entry) => new URL(entry.url).pathname),
      keys: keyed.map((entry) => entry.headers?.authorization ?? null),
      prepared: vault.filter((entry) => entry.op === 'model').length,
    };
  });
  assert.ok(seen.paths.includes('/v1/moved/models'), seen.paths.join(' '));
  assert.ok(seen.paths.includes('/v1/moved/chat/completions'), seen.paths.join(' '));
  assert.ok(
    seen.keys.every((key) => key === `Bearer ${record.value}`),
    seen.keys.join(' ')
  );
  assert.ok(seen.prepared >= 4);
  assert.equal(seen.answer.stopReason, 'stop');
});

test('keyless scrub: a sudo request that expires while its words wait on the vault is never filed or judged', async (t) => {
  const page = await boot(t, { files: settings({ approvals: { judgeModel: 'local/chat-1' } }) });
  const seen = await staged(
    page,
    'an expiry while the words are held',
    async (request) => {
      k.post({ vaultHoldReplies: '/bin/echo' });
      const controller = new AbortController();
      const asked = k.owner.approve(request, { signal: controller.signal });
      await k.until(async () => (await k.call('vaultHeld')) > 0, 'the held words');
      controller.abort('expired');
      const answer = await asked;
      k.post({ vaultReleaseReplies: true });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return {
        answer,
        items: (k.local.approvals.value ?? []).filter((item) => item.kind === 'sudo').length,
        judged: k.chats().filter((entry) => entry.body?.includes('You review a request')).length,
      };
    },
    sudo(pass.value)
  );
  assert.deepEqual(seen, { answer: 'deny', items: 0, judged: 0 });
});

test('keyless scrub: a sudo request that expires once its held words are released and its item is published times out', async (t) => {
  const page = await boot(t);
  const seen = await staged(
    page,
    'an expiry after publication',
    async (request) => {
      k.post({ vaultHoldReplies: '/bin/echo' });
      const controller = new AbortController();
      const off = k.local.approvals.subscribe((items) => {
        if (items?.some((item) => item.kind === 'sudo' && item.state === 'pending'))
          controller.abort('expired');
      });
      const asked = k.owner.approve(
        { ...request, expiresAt: Date.now() + 4000 },
        { signal: controller.signal }
      );
      await k.until(async () => (await k.call('vaultHeld')) > 0, 'the held words');
      k.post({ vaultReleaseReplies: true });
      const answer = await asked;
      off();
      await k.until(
        () =>
          (k.local.approvals.value ?? []).some(
            (item) => item.kind === 'sudo' && item.state !== 'pending'
          ),
        'the item to end'
      );
      const { state, reason } = k.local.approvals.value.find((item) => item.kind === 'sudo');
      return { answer, state, reason };
    },
    sudo(pass.value)
  );
  assert.deepEqual(seen, { answer: 'deny', state: 'unanswered', reason: 'timeout' });
});

test('keyless scrub: a probe the vault refuses to scrub fails with a fixed sentence that never names the endpoint', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'a refused scrub', async () => {
    k.post({ vaultFail: { op: 'redact', code: 'EINVAL' } });
    return k.model.settings
      .connect('local', undefined, { endpoint: 'http://8830.kernel.localhost/zq-named-endpoint/' })
      .then(
        () => null,
        (error) => error.message
      );
  });
  assert.equal(seen, "A keyless model request couldn't be scrubbed, so it wasn't sent");
});

test('keyless scrub: a keyless request whose address cannot be decoded is refused and never sent', async (t) => {
  const page = await boot(t);
  const seen = await staged(page, 'an undecodable address', async () => {
    const answer = await k.call('fetched', {
      url: 'http://8830.kernel.localhost/v1/chat/completions?a=%E0%A4%A',
      init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { answer, sent: window.seen.filter((entry) => entry.target.includes('a=%E0')).length };
  });
  assert.deepEqual(seen, { answer: { status: 400 }, sent: 0 });
});
