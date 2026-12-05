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
  tool('bash', { command: 'echo still here' }),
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
      return { first, second, waiting, listed, before, loaded, after, again, states };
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
  assert.equal(seen.listed.always, false);
  assert.match(seen.listed.summary, /Load the pi extension pi-hello@1\.0\.0/);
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
  const [hello, blocked, allowed] = seen.after;
  assert.deepEqual(hello, {
    name: 'hello',
    isError: false,
    text: 'Hello, Ada! from the kernel, ui false',
  });
  assert.equal(blocked.name, 'bash');
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /pi-hello refuses rm -rf/);
  assert.match(allowed.text, /still here/);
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

const PROBLEMS = {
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
  await boot(page, PROBLEMS, [Array.from({ length: 20 }, () => ({ answer: 'Noted.' }))]);
  const seen = await staged(page, 'pi extension problems', async () => {
    const { until, pending, licks, model, local, owner } = globalThis.r;
    const text = () =>
      licks()
        .map((lick) => lick.json)
        .join('\n');
    await until(() => pending().length === 2, 'two extension approvals');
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
  assert.deepEqual(seen.asked, ['pi-clash', 'pi-commands']);
  const warned = seen.all.filter((lick) => lick.severity === 'warn').map((lick) => lick.json);
  const joined = warned.join('\n');
  assert.match(joined, /pi-enum isn't loaded: [^"]*can't erase/);
  assert.match(joined, /pi-computed isn't loaded: [^"]*computes at run time/);
  assert.match(joined, /pi-node isn't loaded: [^"]*imports node:fs, which SLICC doesn't provide/);
  assert.match(joined, /pi-clash isn't loaded: tool bash is already provided by /);
  assert.match(
    joined,
    /The owner approved pi-commands@0\.0\.0, so it is loaded now, with the tools hi\. pi-commands uses registerCommand, on\(\\"session_start\\"\)/
  );
});
