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
    pi: { extensions: ['./extensions/hello.js'] },
    peerDependencies: { '@earendil-works/pi-coding-agent': '*' },
  }),
  [`${GLOBAL}/pi-hello/extensions/hello.js`]: `import { isToolCallEventType } from '@earendil-works/pi-coding-agent';
import { greeting } from '../lib/greet.js';
export default function (pi) {
  pi.registerTool({
    name: 'hello',
    label: 'Hello',
    description: 'Greet someone by name.',
    promptSnippet: 'Greet someone by name',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const run = await pi.exec('echo', ['from', 'the', 'kernel']);
      return {
        content: [{ type: 'text', text: greeting(params.name) + ' ' + run.stdout.trim() + ', ui ' + ctx.hasUI }],
        details: { name: params.name },
      };
    },
  });
  pi.on('tool_call', async (event) => {
    if (isToolCallEventType('bash', event) && event.input.command.includes('rm -rf'))
      return { block: true, reason: 'pi-hello refuses rm -rf' };
  });
}
`,
  [`${GLOBAL}/pi-hello/lib/greet.js`]: 'export const greeting = (name) => `Hello, ${name}!`;\n',
};

const PROBLEMS = {
  'opt/user/node_modules/pi-typed/package.json': JSON.stringify({
    name: 'pi-typed',
    type: 'module',
    pi: { extensions: ['./index.js'] },
  }),
  'opt/user/node_modules/pi-typed/index.js': `import { Type } from 'typebox';
export default function (pi) {
  pi.registerTool({ name: 'typed', description: 'x', parameters: Type.Object({}), execute: async () => ({ content: [] }) });
}
`,
  [`${GLOBAL}/pi-clash/package.json`]: JSON.stringify({
    name: 'pi-clash',
    type: 'module',
    pi: { extensions: ['./index.js'] },
  }),
  [`${GLOBAL}/pi-clash/index.js`]: `export default function (pi) {
  pi.registerTool({ name: 'bash', description: 'x', parameters: { type: 'object' }, execute: async () => ({ content: [] }) });
}
`,
  [`${GLOBAL}/pi-commands/package.json`]: JSON.stringify({
    name: 'pi-commands',
    type: 'module',
    pi: { extensions: ['./index.js'] },
  }),
  [`${GLOBAL}/pi-commands/index.js`]: `export default function (pi) {
  pi.registerCommand('hi', { handler: async () => undefined });
  pi.on('session_start', async () => undefined);
  pi.registerTool({ name: 'hi', description: 'Say hi.', parameters: { type: 'object' }, execute: async () => ({ content: [{ type: 'text', text: 'hi' }] }) });
}
`,
};

test('a pi extension installed with pnpm add -g adds its tool and blocks a bash call', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const steps = [
    { tool: { name: 'hello', args: { name: 'Ada' } } },
    { tool: { name: 'bash', args: { command: 'rm -rf /tmp/keep' } } },
    { tool: { name: 'bash', args: { command: 'echo still here' } } },
    { answer: 'Done.' },
  ];
  const seen = await staged(
    page,
    'a pnpm-global pi extension',
    async ({ files, steps }) => {
      for (const [path, text] of Object.entries(files)) {
        let dir = await navigator.storage.getDirectory();
        const parts = path.split('/');
        const name = parts.pop();
        for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
        const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await writable.write(text);
        await writable.close();
      }
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const params = new URLSearchParams([
        ['pi-extensions', ''],
        ...steps.map((step) => ['step', JSON.stringify(step)]),
      ]);
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const agent = createAgentModel(connection, { storage: localStorage }).agent;
      await agent.ready();
      await connection.prompt('Greet Ada, then clean up.');
      const results = () =>
        (connection.transcript.value?.entries ?? [])
          .filter((entry) => entry.kind === 'pi.tool-result')
          .map((entry) => ({
            name: entry.model[0].toolName,
            isError: entry.model[0].isError === true,
            text: (entry.model[0].content ?? []).map((block) => block.text ?? '').join(''),
          }));
      await when([changed, every(100)], () => results().length >= 3, 'three tool results');
      const result = {
        results: results(),
        warnings: agent
          .messages()
          .filter((message) => message.role === 'lick' && message.severity === 'warn'),
      };
      await owner.release();
      return result;
    },
    { files: HELLO, steps }
  );
  const [hello, blocked, allowed] = seen.results;
  assert.deepEqual(hello, {
    name: 'hello',
    isError: false,
    text: 'Hello, Ada! from the kernel, ui false',
  });
  assert.equal(blocked.name, 'bash');
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /pi-hello refuses rm -rf/);
  assert.equal(allowed.name, 'bash');
  assert.match(allowed.text, /still here/);
  assert.deepEqual(seen.warnings, []);
});

test('pi extensions that SLICC cannot load or that clash become warn licks', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'pi extension problems',
    async ({ files }) => {
      for (const [path, text] of Object.entries(files)) {
        let dir = await navigator.storage.getDirectory();
        const parts = path.split('/');
        const name = parts.pop();
        for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
        const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await writable.write(text);
        await writable.close();
      }
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const owner = await startTracked({
        worker: () =>
          new Worker(
            '/dist-test/main-worker.js?pi-extensions&answer=Done.&answer=Done.&answer=Done.',
            {
              type: 'module',
            }
          ),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const agent = createAgentModel(connection, { storage: localStorage }).agent;
      await agent.ready();
      const warnings = () =>
        agent
          .messages()
          .filter((message) => message.role === 'lick' && message.severity === 'warn')
          .map((message) => JSON.stringify(message));
      await when([changed, every(100)], () => warnings().length >= 3, 'three warn licks');
      const result = { warnings: warnings() };
      await owner.release();
      return result;
    },
    { files: PROBLEMS }
  );
  const joined = seen.warnings.join('\n');
  assert.match(joined, /pi-typed isn't loaded: .*imports typebox, which SLICC doesn't provide/);
  assert.match(joined, /tool bash is already provided by [^,]+, so pi-clash isn't loaded/);
  assert.match(joined, /pi-commands uses registerCommand, on\(\\"session_start\\"\)/);
});
