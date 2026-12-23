import { copyFile, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';

import { logged } from './changes-log.mjs';

await rm('dist-test', { recursive: true, force: true });
const page = {
  entryPoints: [
    'test/integration/page/agent-worker.js',
    'test/integration/page/storage-worker.js',
    'test/integration/page/handoff-worker.js',
    'test/integration/page/failure-worker.js',
    'test/integration/page/upgrade-worker.js',
    'test/integration/page/identities-worker.js',
    'test/integration/page/legacy-worker.js',
    'test/integration/page/page.js',
    'test/integration/page/main-worker.js',
    'test/integration/page/clock-main-worker.js',
    'test/integration/page/codemode-worker.js',
    'test/integration/page/adobe-worker.js',
    'test/integration/page/scrub-receipts.js',
  ],
  outdir: 'dist-test',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  sourcemap: 'linked',
  alias: {
    'node:worker_threads': './test/integration/shims/node-worker-threads.js',
    'node:fs/promises': './test/integration/shims/node-only.js',
    'node:module': './test/integration/shims/node-only.js',
    'node:child_process': './test/integration/shims/node-only.js',
    'node:process': './test/integration/shims/node-only.js',
    'cross-spawn': './test/integration/shims/node-only.js',
    'node:http': './test/integration/shims/node-only.js',
    'node:crypto': './test/integration/shims/node-only.js',
  },
  plugins: [
    {
      name: 'changes-log',
      setup(build) {
        build.onLoad({ filter: /src\/changes\/(index|git|panel)\.ts$/ }, async ({ path }) => ({
          loader: 'ts',
          contents: logged(path, await readFile(path, 'utf8')),
        }));
      },
    },
    {
      name: 'lazy-bedrock',
      setup(build) {
        build.onResolve({ filter: /bedrock-converse-stream\.js$/ }, (args) => ({
          path: args.path,
          external: true,
        }));
      },
    },
  ],
  logLevel: 'warning',
};
await build(page);
const next = resolve('test/integration/page/services-next.js');
await build({
  ...page,
  entryPoints: {
    'next-page': 'test/integration/page/page.js',
    'next-agent-worker': 'test/integration/page/agent-worker.js',
  },
  plugins: [
    ...page.plugins,
    {
      name: 'next-contracts',
      setup(build) {
        build.onResolve({ filter: /(^|\/)services\.ts$/ }, (args) =>
          args.importer === next ? undefined : { path: next }
        );
      },
    },
  ],
});
await build({
  entryPoints: [
    'test/integration/page/bedrock-worker.js',
    'test/integration/page/bedrock-agent-worker.js',
  ],
  outdir: 'dist-test',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  sourcemap: 'linked',
  logLevel: 'warning',
  alias: {
    'node:worker_threads': './test/integration/shims/node-worker-threads.js',
    'node:fs/promises': './test/integration/shims/node-only.js',
    'node:module': './test/integration/shims/node-only.js',
    'node:child_process': './test/integration/shims/node-only.js',
    'node:process': './test/integration/shims/node-only.js',
    'cross-spawn': './test/integration/shims/node-only.js',
    'node:http': './test/integration/shims/node-only.js',
    'node:crypto': './test/integration/shims/node-only.js',
    '@smithy/node-http-handler': './test/integration/shims/node-only.js',
    '@aws-sdk/credential-provider-node': './test/integration/shims/node-only.js',
    'http-proxy-agent': './test/integration/shims/node-only.js',
    'https-proxy-agent': './test/integration/shims/node-only.js',
  },
});
await copyFile('node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm', 'dist-test/sqlite3.wasm');
