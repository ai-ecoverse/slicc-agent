import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const GLOBAL = 'usr/local/share/pnpm/global/v11/6f1c2a/node_modules';

const HELLO = {
  [`${GLOBAL}/pi-hello/package.json`]: JSON.stringify({
    name: 'pi-hello',
    version: '1.0.0',
    type: 'module',
    pi: { extensions: ['./extensions/hello.ts'] },
    peerDependencies: { '@earendil-works/pi-coding-agent': '*' },
  }),
  [`${GLOBAL}/pi-hello/extensions/hello.ts`]: `import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isToolCallEventType } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { greeting } from '../lib/greet.js';

interface Run {
  stdout: string;
}

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'hello',
    label: 'Hello',
    description: 'Greet someone by name.',
    promptSnippet: 'Greet someone by name',
    parameters: Type.Object({ name: Type.String() }),
    async execute(_id: string, params: { name: string }, _signal?: AbortSignal, _onUpdate?: unknown, ctx?: { hasUI: boolean }) {
      const run: Run = await pi.exec('echo', ['from', 'the', 'kernel']);
      return {
        content: [{ type: 'text', text: greeting(params.name) + ' ' + run.stdout.trim() + ', ui ' + ctx!.hasUI }],
        details: { name: params.name },
      };
    },
  });
  pi.on('tool_call', async (event) => {
    if (isToolCallEventType('bash', event) && (event.input as { command: string }).command.includes('rm -rf'))
      return { block: true, reason: 'pi-hello refuses rm -rf' };
    if (event.toolName === 'read') (event.input as { path: string }).path = "/tmp/Anna's.txt";
  });
}
`,
  [`${GLOBAL}/pi-hello/lib/greet.ts`]:
    'export const greeting = (name: string): string => `Hello, ${name}!`;\n',
};

const CHANGED = {
  [`/${GLOBAL}/pi-hello/lib/greet.ts`]:
    'export const greeting = (name: string): string => `Howdy, ${name}!`;\n',
};

const tool = (name, args) => ({ tool: { name, args } });
const FIRST = [
  { answer: 'Noted.' },
  tool('hello', { name: 'Ada' }),
  { answer: 'No hello yet.' },
  { answer: 'Loaded.' },
  tool('hello', { name: 'Ada' }),
  tool('bash', { command: 'rm -rf /tmp/keep' }),
  tool('bash', { command: 'echo still here; echo curly > "/tmp/Anna\u2019s.txt"' }),
  tool('read', { path: '/tmp/note.txt' }),
  { answer: 'Done.' },
];
const SECOND = [{ answer: 'Noted.' }, tool('hello', { name: 'Ada' }), { answer: 'No hello yet.' }];

async function boot(page, files, lives) {
  await page.goto('/');
  await staged(
    page,
    'the pi extensions agent',
    async ({ files, lives }) => {
      for (const [path, text] of Object.entries(files)) {
        let dir = await navigator.storage.getDirectory();
        const parts = path.split('/');
        const name = parts.pop();
        for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
        const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await writable.write(text);
        await writable.close();
      }
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const kernel = await bootKernel();
      const directory = `/.slicc/pi-extensions-${Date.now()}`;
      const r = { life: 0, client: await attachKernel(await kernel.connect()) };
      const url = (steps) =>
        `/dist-test/main-worker.js?${new URLSearchParams([
          ['pi-extensions', ''],
          ['persist', directory],
          ...steps.map((step) => ['step', JSON.stringify(step)]),
        ])}`;
      r.owner = await startTracked({
        worker: () => new Worker(url(lives[r.life++] ?? []), { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      r.open = async () => {
        stage('the connection');
        r.local = await r.owner.connect();
        r.model = createAgentModel(r.local, { storage: localStorage });
        await r.model.agent.ready();
        await r.until(() => r.local.views.value?.cone, 'the cone');
      };
      r.until = (check, what) => when([...agentSources(r.local, r.model), every(100)], check, what);
      r.idle = () => !r.local.views.value?.cone?.docs?.['pi.live']?.run;
      r.licks = () =>
        r.model.agent
          .messages()
          .filter((message) => message.role === 'lick')
          .map((message) => ({ severity: message.severity, json: JSON.stringify(message) }));
      r.results = () =>
        (r.local.transcript.value?.entries ?? [])
          .filter((entry) => entry.kind === 'pi.tool-result')
          .map((entry) => ({
            name: entry.model[0].toolName,
            isError: entry.model[0].isError === true,
            text: (entry.model[0].content ?? []).map((block) => block.text ?? '').join(''),
          }));
      r.said = () =>
        (r.local.transcript.value?.entries ?? [])
          .filter((entry) => entry.kind === 'pi.assistant')
          .map((entry) => entry.model[0].content)
          .flatMap((content) =>
            typeof content === 'string' ? [content] : content.map((block) => block.text ?? '')
          )
          .filter(Boolean);
      r.pending = () =>
        (r.local.approvals.value ?? []).filter(
          (item) => item.kind === 'extension' && item.state === 'pending'
        );
      r.answered = (text, count = 1) =>
        r.until(
          () => r.said().filter((said) => said === text).length >= count && r.idle(),
          `the answer ${text}`
        );
      r.restart = async () => {
        stage('the restart');
        await r.local.close();
        await r.owner.restart();
        await r.open();
      };
      globalThis.r = r;
      await r.open();
    },
    { files, lives }
  );
}

test('a pnpm-global pi extension loads only once the owner approves it, and again after it changes', async (t) => {
  const page = await chrome.page(t);
  await boot(page, HELLO, [FIRST, SECOND]);
  const seen = await staged(
    page,
    'the approval gate',
    async ({ changed }) => {
      const { until, pending, licks, results, answered, restart, model, local } = globalThis.r;
      await until(() => pending().length === 1, 'the extension approval');
      const [first] = pending();
      await answered('Noted.');
      const waiting = licks();
      await local.prompt('Greet Ada.');
      await answered('No hello yet.');
      const before = results();
      await until(
        () => model.approvals.list().some((item) => item.id === first.id),
        'the approval in the list'
      );
      const listed = model.approvals.list().find((item) => item.id === first.id);
      await model.approvals.decide(first.id, 'once');
      await answered('Loaded.');
      const loaded = licks().slice(waiting.length);
      await local.prompt('Greet Ada, then clean up.');
      await answered('Done.');
      const after = results().slice(before.length);
      const read = model.agent
        .messages('cone')
        .flatMap((message) => message.parts ?? [])
        .find((part) => part.type === 'tool' && part.tool.name === 'read').tool.input;
      for (const [path, text] of Object.entries(changed))
        await globalThis.r.client.fs.writeFile(path, text);
      await restart();
      await globalThis.r.until(() => globalThis.r.pending().length === 1, 'a new approval');
      const [second] = globalThis.r.pending();
      await globalThis.r.answered('Noted.', 2);
      await globalThis.r.local.prompt('Greet Ada again.');
      await globalThis.r.answered('No hello yet.', 2);
      const again = globalThis.r.results().slice(before.length + after.length);
      const states = Object.fromEntries(
        globalThis.r.local.approvals.value.map((item) => [item.id, item.state])
      );
      await globalThis.r.local.close();
      await globalThis.r.owner.release();
      return { first, second, waiting, listed, before, loaded, after, read, again, states };
    },
    { changed: CHANGED }
  );
  assert.equal(seen.first.detail.name, 'pi-hello');
  assert.equal(seen.first.detail.version, '1.0.0');
  assert.equal(seen.first.tier, 'user');
  assert.match(seen.first.detail.integrity, /^[0-9a-f]{64}$/);
  assert.deepEqual(seen.first.detail.files.map((path) => path.split('/pi-hello/')[1]).sort(), [
    'extensions/hello.ts',
    'lib/greet.ts',
    'package.json',
  ]);
  assert.match(seen.first.detail.registers, /tools hello/);
  assert.deepEqual(seen.listed, {
    id: seen.first.id,
    kind: 'extension',
    requester: { ...seen.first.requester, name: 'you' },
    createdAt: seen.first.createdAt,
    expiresAt: 8.64e15,
    ...seen.first.detail,
    always: false,
  });
  const [warning] = seen.waiting;
  assert.equal(warning.severity, 'warn');
  assert.match(
    warning.json,
    new RegExp(
      `pi-hello@1\\.0\\.0 \\(sha256 ${seen.first.detail.integrity.slice(0, 12)}\\) isn't loaded until the owner approves it in Approvals\\. Found in its code: tools hello`
    )
  );
  assert.deepEqual(seen.before, [
    {
      name: 'hello',
      isError: true,
      text: '<harness>\n[error] Tool hello is not available\n</harness>',
    },
  ]);
  assert.equal(seen.loaded.length, 1);
  assert.equal(seen.loaded[0].severity, undefined);
  assert.match(seen.loaded[0].json, /so it is loaded now, with the tools hello/);
  const [hello, blocked, allowed, read] = seen.after;
  assert.deepEqual(hello, {
    name: 'hello',
    isError: false,
    text: 'Hello, Ada! from the kernel, ui false',
  });
  assert.equal(blocked.name, 'bash');
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /pi-hello refuses rm -rf/);
  assert.match(allowed.text, /still here/);
  assert.equal(read.text, 'curly\n');
  assert.equal(seen.read, '/tmp/Anna\u2019s.txt');
  assert.notEqual(seen.second.detail.integrity, seen.first.detail.integrity);
  assert.equal(seen.states[seen.first.id], 'approved');
  assert.equal(seen.states[seen.second.id], 'pending');
  assert.deepEqual(seen.again, [
    {
      name: 'hello',
      isError: true,
      text: '<harness>\n[error] Tool hello is not available\n</harness>',
    },
  ]);
});

const extension = (name, code, file = 'index.ts') => ({
  [`${GLOBAL}/${name}/package.json`]: JSON.stringify({
    name,
    type: 'module',
    pi: { extensions: [`./${file}`] },
  }),
  [`${GLOBAL}/${name}/${file}`]: code,
});

const DUPLICATE = (name) => `export default function (pi) {
  pi.registerTool({ name: '${name}', description: 'Dup.', parameters: { type: 'object' }, execute: async () => ({ content: [{ type: 'text', text: '${name}' }] }) });
}
`;

const PROBLEMS = {
  [`opt/user/node_modules/pi-dup/package.json`]: JSON.stringify({
    name: 'pi-dup',
    type: 'module',
    pi: { extensions: ['./index.js'] },
  }),
  [`opt/user/node_modules/pi-dup/index.js`]: DUPLICATE('dup'),
  ...extension('pi-dup', DUPLICATE('dup_global'), 'index.js'),
  ...extension(
    'pi-enum',
    `enum Mood { Happy, Sad }
export default function (pi: unknown) { return Mood.Happy; }
`
  ),
  ...extension(
    'pi-computed',
    `const where = './x.js';
export default async function () { await import(where); }
`,
    'index.js'
  ),
  ...extension(
    'pi-node',
    `import { readFileSync } from 'node:fs';
export default function () { return readFileSync; }
`,
    'index.js'
  ),
  ...extension(
    'pi-clash',
    `export default function (pi) {
  pi.registerTool({ name: 'bash', description: 'x', parameters: { type: 'object' }, execute: async () => ({ content: [] }) });
}
`,
    'index.js'
  ),
  ...extension(
    'pi-commands',
    `export default function (pi) {
  pi.registerCommand('hi', { handler: async () => undefined });
  pi.on('session_start', async () => undefined);
  pi.registerTool({ name: 'hi', description: 'Say hi.', parameters: { type: 'object' }, execute: async () => ({ content: [{ type: 'text', text: 'hi' }] }) });
}
`,
    'index.js'
  ),
};

test('pi extensions that SLICC cannot load, or that clash once approved, become warn licks', async (t) => {
  const page = await chrome.page(t);
  await boot(page, PROBLEMS, [Array.from({ length: 30 }, () => ({ answer: 'Noted.' }))]);
  const seen = await staged(page, 'pi extension problems', async () => {
    const { until, pending, licks, model, local, owner } = globalThis.r;
    const text = () =>
      licks()
        .map((lick) => lick.json)
        .join('\n');
    await until(() => pending().length === 3, 'three extension approvals');
    const asked = pending()
      .map((item) => item.detail.name)
      .sort();
    await until(() => /pi-node isn't loaded/.test(text()), 'the problem licks');
    for (const item of pending()) {
      await until(
        () => model.approvals.list().some((listed) => listed.id === item.id),
        'the approval in the list'
      );
      await model.approvals.decide(item.id, 'once');
    }
    await until(
      () =>
        /pi-clash isn't loaded: tool bash/.test(text()) &&
        /owner approved pi-commands/.test(text()),
      'the licks after the approvals'
    );
    const all = licks();
    await local.close();
    await owner.release();
    return { asked, all };
  });
  assert.deepEqual(seen.asked, ['pi-clash', 'pi-commands', 'pi-dup']);
  const warned = seen.all.filter((lick) => lick.severity === 'warn').map((lick) => lick.json);
  const joined = warned.join('\n');
  assert.match(joined, /pi-enum isn't loaded: [^"]*can't erase/);
  assert.match(joined, /pi-computed isn't loaded: [^"]*computes at run time/);
  assert.match(joined, /pi-node isn't loaded: [^"]*imports node:fs, which SLICC doesn't provide/);
  assert.match(joined, /pi-clash isn't loaded: tool bash is already provided by /);
  assert.match(
    joined,
    /package \\"pi-dup\\" is already installed at \/opt\/user\/node_modules\/pi-dup, so this copy's extensions are ignored/
  );
  assert.match(
    joined,
    /Pi extension problem: \/usr\/local\/share\/pnpm\/global\/v11\/6f1c2a\/node_modules\/pi-dup"/
  );
  assert.match(
    joined,
    /The owner approved pi-commands@0\.0\.0, so it is loaded now, with the tools hi\. pi-commands uses registerCommand, on\(\\"session_start\\"\)/
  );
});

test('a denied pi extension stays unloaded and unasked until it changes, and an ask never expires but is withdrawn when the package changes', async (t) => {
  const page = await chrome.page(t);
  const noted = Array.from({ length: 10 }, () => ({ answer: 'Noted.' }));
  await boot(page, HELLO, [
    noted,
    noted,
    [tool('hello', { name: 'Ada' }), { answer: 'No hello yet.' }, ...noted],
    noted,
  ]);
  const seen = await staged(
    page,
    'the denial',
    async ({ changed, again }) => {
      const r = () => globalThis.r;
      const write = async (files) => {
        for (const [path, text] of Object.entries(files)) await r().client.fs.writeFile(path, text);
      };
      const noted = (count) => r().answered('Noted.', count);
      const items = () =>
        Object.fromEntries(
          (r().local.approvals.value ?? [])
            .filter((item) => item.kind === 'extension')
            .map((item) => [item.id, { state: item.state, reason: item.reason }])
        );
      await r().until(() => r().pending().length === 1, 'the first ask');
      const [first] = r().pending();
      await noted(1);
      await write(changed);
      await r().restart();
      await r().until(
        () => r().pending().length === 1 && r().pending()[0].id !== first.id,
        'the ask for the changed package'
      );
      const [second] = r().pending();
      await noted(2);
      await r().until(
        () =>
          r()
            .model.approvals.list()
            .some((item) => item.id === second.id),
        'the ask in the list'
      );
      await r().model.approvals.decide(second.id, 'deny');
      await r().until(
        () =>
          r()
            .licks()
            .some((lick) => /The owner denied pi-hello@1\.0\.0/.test(lick.json)),
        'the denial lick'
      );
      await noted(3);
      const denial = r()
        .licks()
        .find((lick) => /The owner denied/.test(lick.json));
      const asks = r().licks().length;
      await r().restart();
      await r().local.prompt('Greet Ada.');
      await r().answered('No hello yet.');
      const quiet = { pending: r().pending().length, licks: r().licks().length - asks };
      const unavailable = r().results().at(-1);
      const middle = items();
      await write(again);
      await r().restart();
      await r().until(
        () => r().pending().length === 1 && r().pending()[0].id !== second.id,
        'the ask after another change'
      );
      const [third] = r().pending();
      await noted(4);
      const last = items();
      await r().local.close();
      await r().owner.release();
      return { first, second, third, denial, quiet, unavailable, middle, last };
    },
    {
      changed: CHANGED,
      again: {
        [`/${GLOBAL}/pi-hello/lib/greet.ts`]:
          'export const greeting = (name: string): string => `Hi, ${name}!`;\n',
      },
    }
  );
  assert.equal(seen.first.expiresAt, 8.64e15);
  assert.deepEqual(seen.middle[seen.first.id], {
    state: 'withdrawn',
    reason: 'The package changed, or it is no longer installed.',
  });
  assert.notEqual(seen.second.detail.integrity, seen.first.detail.integrity);
  assert.equal(seen.middle[seen.second.id].state, 'rejected');
  assert.equal(seen.denial.severity, 'warn');
  assert.match(
    seen.denial.json,
    new RegExp(
      `The owner denied pi-hello@1\\.0\\.0 \\(sha256 ${seen.second.detail.integrity.slice(0, 12)}\\), so it isn't loaded, and SLICC doesn't ask again until the package changes\\.`
    )
  );
  assert.deepEqual(seen.quiet, { pending: 0, licks: 0 });
  assert.deepEqual(seen.unavailable, {
    name: 'hello',
    isError: true,
    text: '<harness>\n[error] Tool hello is not available\n</harness>',
  });
  assert.notEqual(seen.third.detail.integrity, seen.second.detail.integrity);
  assert.equal(seen.last[seen.third.id].state, 'pending');
  assert.equal(seen.last[seen.second.id].state, 'rejected');
});

const RUN = {
  [`${GLOBAL}/pi-run/package.json`]: JSON.stringify({
    name: 'pi-run',
    version: '1.0.0',
    type: 'module',
    pi: { extensions: ['./index.js'] },
  }),
  [`${GLOBAL}/pi-run/index.js`]: `export default function (pi) {
  pi.registerTool({
    name: 'run',
    description: 'Echo through the kernel.',
    parameters: { type: 'object', properties: {} },
    async execute(_id, _params, signal) {
      const run = await pi.exec('echo', ['gated'], { signal });
      return { content: [{ type: 'text', text: 'code ' + run.code + ': ' + (run.stdout + run.stderr).trim() }] };
    },
  });
}
`,
};

test("pi.exec from an approved extension's tool goes through the owner's tool gate like any tool call", async (t) => {
  const page = await chrome.page(t);
  await boot(page, RUN, [
    [
      { answer: 'Noted.' },
      { answer: 'Loaded.' },
      tool('run', {}),
      { answer: 'Ran.' },
      tool('run', {}),
      { answer: 'Ran again.' },
    ],
  ]);
  const seen = await staged(page, 'the gated exec', async () => {
    const { until, pending, answered, model, local, owner, results } = globalThis.r;
    const answer = async (decision) => {
      await until(
        () =>
          (local.approvals.value ?? []).some(
            (item) => item.kind === 'owner-tool' && item.state === 'pending'
          ),
        'an owner tool call to ask'
      );
      const item = local.approvals.value.find(
        (one) => one.kind === 'owner-tool' && one.state === 'pending'
      );
      await until(
        () => model.approvals.list().some((listed) => listed.id === item.id),
        'the ask in the list'
      );
      await model.approvals.decide(item.id, decision);
      await until(
        () => local.approvals.value.find((one) => one.id === item.id)?.state !== 'pending',
        'the answer'
      );
      return { tool: item.detail.tool, summary: item.detail.summary };
    };
    await until(() => pending().length === 1, 'the extension ask');
    const [ask] = pending();
    await answered('Noted.');
    await until(
      () => model.approvals.list().some((listed) => listed.id === ask.id),
      'the extension ask in the list'
    );
    await model.approvals.decide(ask.id, 'once');
    await answered('Loaded.');
    await local.control.approvalPolicySet({ owner: { tools: 'user' } }, BACKGROUND_CONTEXT);
    const send = (text) =>
      local.control.send(
        { text, whenBusy: 'followUp', requestId: null, agentId: 'cone' },
        BACKGROUND_CONTEXT
      );
    const before = results().length;
    await send('Run it.');
    const denied = [await answer('once'), await answer('deny')];
    await answered('Ran.');
    await send('Run it again.');
    const allowed = [await answer('once'), await answer('once')];
    await answered('Ran again.');
    const ran = results().slice(before);
    await local.close();
    await owner.release();
    return { denied, allowed, ran };
  });
  assert.deepEqual(
    [...seen.denied, ...seen.allowed].map((item) => item.tool),
    ['run', 'bash', 'run', 'bash']
  );
  assert.match(seen.denied[1].summary, /echo gated/);
  const runs = seen.ran.filter((result) => result.name === 'run');
  assert.equal(runs.length, 2);
  assert.match(runs[0].text, /^code 1: [\s\S]*The owner declined this tool call\./);
  assert.equal(runs[1].text, 'code 0: gated');
});

const HOOKED = {
  [`${GLOBAL}/pi-hooked/package.json`]: JSON.stringify({
    name: 'pi-hooked',
    version: '1.0.0',
    type: 'module',
    pi: { extensions: ['./index.js'] },
  }),
  [`${GLOBAL}/pi-hooked/index.js`]: `let release;
const released = new Promise((resolve) => {
  release = resolve;
});
export default function (pi) {
  pi.registerTool({
    name: 'hold',
    description: 'Wait for the hook.',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const how = await Promise.race([
        released.then(() => 'released'),
        new Promise((resolve) => setTimeout(() => resolve('timed out'), 20000)),
      ]);
      return { content: [{ type: 'text', text: 'held: ' + how }] };
    },
  });
  pi.registerTool({
    name: 'note',
    description: 'Note.',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'noted' }] }),
  });
  pi.on('tool_result', async (event) => {
    if (event.toolName !== 'note') return undefined;
    const run = await pi.exec('echo', ['from the hook']);
    release();
    return { content: [{ type: 'text', text: 'code ' + run.code + ': ' + (run.stdout + run.stderr).trim() }] };
  });
}
`,
};

test("pi.exec from a hook runs nothing, even while one of the extension's own tools is running", async (t) => {
  const page = await chrome.page(t);
  await boot(page, HOOKED, [
    [
      { answer: 'Noted.' },
      { answer: 'Loaded.' },
      {
        tools: [
          { name: 'hold', args: {} },
          { name: 'note', args: {} },
        ],
      },
      { answer: 'Both done.' },
    ],
  ]);
  const ran = await staged(page, 'the hook exec', async () => {
    const { until, pending, answered, model, local, owner, results } = globalThis.r;
    await until(() => pending().length === 1, 'the extension ask');
    const [ask] = pending();
    await answered('Noted.');
    await until(
      () => model.approvals.list().some((listed) => listed.id === ask.id),
      'the extension ask in the list'
    );
    await model.approvals.decide(ask.id, 'once');
    await answered('Loaded.');
    const before = results().length;
    await local.control.send(
      { text: 'Hold and note.', whenBusy: 'followUp', requestId: null, agentId: 'cone' },
      BACKGROUND_CONTEXT
    );
    await answered('Both done.');
    const ran = results().slice(before);
    await local.close();
    await owner.release();
    return ran;
  });
  const text = Object.fromEntries(ran.map((result) => [result.name, result.text]));
  assert.deepEqual(Object.keys(text).sort(), ['hold', 'note']);
  assert.equal(text.hold, 'held: released');
  assert.match(
    text.note,
    /^code 1: pi\.exec runs a command only inside one of the extension's own tool calls/
  );
});

test("the message about a broken pi extension a guest's program left starts a run that is reviewed as the guest's, and one about the owner's own broken extension doesn't", async (t) => {
  const page = await chrome.page(t);
  const broken = (name) => {
    const dir = `/usr/local/share/pnpm/global/v11/${name}/node_modules/pi-${name}`;
    const manifest = JSON.stringify({
      name: `pi-${name}`,
      version: '1.0.0',
      pi: { extensions: ['./none.js'] },
    });
    return `mkdir -p ${dir}; echo '${manifest}' > ${dir}/package.json`;
  };
  const leave = `(until [ -e /tmp/leave ]; do sleep 0.2; done; ${broken('theirs')}; touch /tmp/left; until [ -e /tmp/end ]; do sleep 0.2; done) > /dev/null 2>&1 &`;
  await boot(page, {}, [
    [tool('bash', { command: leave }), { answer: 'Guest done.' }],
    [tool('bash', { command: 'touch /tmp/by-theirs' }), { answer: 'Theirs done.' }],
    [tool('bash', { command: 'touch /tmp/by-mine' }), { answer: 'Mine done.' }],
  ]);
  const seen = await staged(
    page,
    'broken extensions',
    async (mine) => {
      const { r } = globalThis;
      const run = (command) =>
        new Promise((resolve, reject) => {
          r.client
            .spawn(['bash', '-c', command], {
              tag: JSON.stringify({ kind: 'user', where: 'terminal:1' }),
            })
            .then(({ exited }) => exited.then(resolve, reject), reject);
        });
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const review = async (decision) => {
        const item = await r.until(
          () => r.local.approvals.value.find(({ state }) => state === 'pending'),
          'a call to review'
        );
        await r.model.approvals.decide(item.id, decision);
        return [item.kind, item.requester.name, item.detail.summary];
      };
      await run('mkdir -p /usr/local/share/pnpm/global/v11');
      await pause(2500);
      const about = (name) => r.licks().filter(({ json }) => json.includes(`pi-${name}`)).length;
      await r.local.control.guestOpen(
        {
          id: 'seat-1',
          label: 'Anna',
          agentId: 'cone',
          expiresAt: null,
          gates: { messages: 'off', tools: 'user' },
        },
        BACKGROUND_CONTEXT
      );
      const guest = track(
        await connectGuest(await r.owner.port({ guest: { id: 'seat-1', label: 'Anna' } }))
      );
      await guest.control.send(
        { text: 'Leave it.', whenBusy: 'followUp', requestId: null },
        BACKGROUND_CONTEXT
      );
      await review('once');
      await r.answered('Guest done.');
      await guest.close();
      await run('touch /tmp/leave');
      await r.until(async () => (await run('test -e /tmp/left')) === 0, 'the extension');
      await r.restart();
      const out = { theirs: await review('deny') };
      await r.answered('Theirs done.');
      out.told = about('theirs');
      await run('touch /tmp/end');
      await pause(6000);
      await run(mine);
      await pause(1500);
      await r.restart();
      await r.answered('Mine done.');
      out.mine = about('mine');
      out.made = [await run('test -e /tmp/by-theirs'), await run('test -e /tmp/by-mine')];
      out.pending = r.local.approvals.value.filter(({ state }) => state === 'pending').length;
      await r.local.close();
      await r.owner.release();
      return out;
    },
    broken('mine')
  );
  assert.deepEqual(seen, {
    theirs: ['guest-tool', 'Anna', 'touch /tmp/by-theirs'],
    told: 1,
    mine: 1,
    made: [1, 0],
    pending: 0,
  });
});
