import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { init, parse } from 'es-module-lexer';
import { launch } from './chrome.mjs';

const root = resolve(import.meta.dirname, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'slicc-agent-package-'));
const packed = spawnSync(
  'npm',
  ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch],
  {
    cwd: root,
    encoding: 'utf8',
  }
);
const listed = JSON.parse(packed.stdout || '[{}]');
const [tarball] = Array.isArray(listed) ? listed : Object.values(listed);
spawnSync('tar', ['-xzf', join(scratch, tarball.filename ?? 'missing.tgz'), '-C', scratch]);
const pkg = join(scratch, 'package');
const chrome = await launch({
  roots: [
    ['/pack/', pkg],
    ['/node_modules/@ai-ecoverse/', join(root, 'node_modules/@ai-ecoverse')],
  ],
});
after(async () => {
  await chrome.close();
  rmSync(scratch, { recursive: true, force: true });
});
await init();

const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
const peers = Object.keys(manifest.peerDependencies ?? {});
const builtins = new Set(builtinModules);
const files = readdirSync(pkg, { recursive: true }).filter((name) =>
  statSync(join(pkg, name)).isFile()
);
const modules = files.filter((name) => /\.m?js$/.test(name));
const nodeBuiltin = (name) => name.startsWith('node:') || builtins.has(name);
const peer = (name) => peers.some((one) => name === one || name.startsWith(`${one}/`));
const absent = (name, type) =>
  type === 'dynamic' && !existsSync(join(root, 'node_modules', name, 'package.json'));
const ASSET = /(["'])([^"']+)\1, import\.meta\.url\)/g;
const ORIGIN = /^\/\/ (node_modules\/(?:.+\/node_modules\/)?(?:@[^/]+\/)?[^/]+)\//gm;

const importsOf = (name) => {
  const code = readFileSync(join(pkg, name), 'utf8');
  return parse(code)[0]
    .filter((found) => found.specifier && (found.type === 'static' || found.type === 'dynamic'))
    .map((found) => ({ ...found, code }));
};

test('the published agent depends only on its peers: its own modules and every package it uses ship inside it, each import names a packed file, a peer or a Node built-in, and each asset it loads by URL is packed beside it', () => {
  assert.equal(packed.status, 0, packed.stderr);
  assert.deepEqual(
    ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies'].filter(
      (field) => Object.hasOwn(manifest, field)
    ),
    []
  );
  assert.deepEqual(peers.sort(), ['@ai-ecoverse/slicc-kernel', '@ai-ecoverse/slicc-spectrum']);
  assert.ok(
    files.length < 1000,
    `the package has ${files.length} files; seven's cold install copies each one`
  );
  for (const entry of Object.values(manifest.exports)) {
    assert.ok(existsSync(join(pkg, entry.default)), `${entry.default} isn't packed`);
  }
  const unresolved = [];
  for (const name of modules) {
    for (const { specifier, type } of importsOf(name)) {
      if (/^\.{1,2}\//.test(specifier)) {
        if (!existsSync(resolve(pkg, dirname(name), specifier)))
          unresolved.push(`${name} imports ${specifier}`);
      } else if (!nodeBuiltin(specifier) && !peer(specifier) && !absent(specifier, type)) {
        unresolved.push(`${name} imports ${specifier} (${type})`);
      }
    }
    for (const [, , asset] of readFileSync(join(pkg, name), 'utf8').matchAll(ASSET)) {
      if (!existsSync(resolve(pkg, dirname(name), asset)))
        unresolved.push(`${name} loads ${asset} by URL`);
    }
  }
  assert.deepEqual(unresolved, []);
});

test("the published agent's third-party notices name every package bundled into it, at the version it bundled, with its license", () => {
  const notices = readFileSync(join(pkg, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8');
  const origins = new Set();
  for (const name of modules)
    for (const [, origin] of readFileSync(join(pkg, name), 'utf8').matchAll(ORIGIN))
      origins.add(origin);
  origins.add('node_modules/quickjs-wasi');
  assert.ok(origins.size > 20, `only ${origins.size} bundled packages: ${[...origins]}`);
  const missing = [];
  for (const origin of origins) {
    const { name, version, license } = JSON.parse(
      readFileSync(join(root, origin, 'package.json'), 'utf8')
    );
    if (!notices.includes(`${name}@${version} (${license ?? 'see below'})`))
      missing.push(`${name}@${version}`);
  }
  assert.deepEqual(missing, []);
});

test("the published agent's dist/vendor/inventory.json lists each package bundled into it, sorted by name, with the version, resolved URL and integrity package-lock.json locks, its license, and every packed file that holds its code or its wasm, and lists no file the package lacks", () => {
  const inventory = JSON.parse(readFileSync(join(pkg, 'dist/vendor/inventory.json'), 'utf8'));
  const notices = readFileSync(join(pkg, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8');
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const { packages } = inventory;
  assert.equal(inventory.format, 1);
  assert.ok(packages.length > 20, `only ${packages.length} packages are listed`);
  const names = packages.map(({ name }) => name);
  assert.deepEqual(names, [...names].sort());
  const problems = new Set();
  for (const name of modules) {
    const origins = new Set(
      [...readFileSync(join(pkg, name), 'utf8').matchAll(ORIGIN)].map(([, origin]) => origin)
    );
    for (const origin of origins) {
      const locked = lock.packages[origin] ?? {};
      const named = locked.name ?? origin.split('node_modules/').at(-1);
      const entry = packages.find((one) => one.name === named && one.version === locked.version);
      if (!entry) problems.add(`${named}@${locked.version}, in ${name}, isn't listed`);
      else if (entry.resolved !== locked.resolved || entry.integrity !== locked.integrity)
        problems.add(`${named}@${locked.version} isn't listed as package-lock.json locks it`);
      else if (!entry.files.includes(name)) problems.add(`${named} doesn't list ${name}`);
    }
  }
  for (const wasm of files.filter((name) => name.endsWith('.wasm')))
    if (!packages.some((entry) => entry.files.includes(wasm))) problems.add(`${wasm} isn't listed`);
  for (const entry of packages) {
    if (!entry.license) problems.add(`${entry.name} has no license`);
    if (!notices.includes(`${entry.name}@${entry.version} (${entry.license})`))
      problems.add(`${entry.name}@${entry.version} isn't in the notices`);
    for (const file of entry.files)
      if (!files.includes(file)) problems.add(`${entry.name} lists ${file}, which isn't packed`);
  }
  assert.deepEqual([...problems], []);
});

function stubs() {
  const named = new Map();
  for (const name of modules) {
    for (const { specifier, type, importStart, importEnd, code } of importsOf(name)) {
      if (type !== 'static' || !nodeBuiltin(specifier)) continue;
      const names = named.get(specifier) ?? new Set();
      named.set(specifier, names);
      const statement = code.slice(importStart, importEnd);
      const braces = /\{([^}]*)\}/.exec(statement)?.[1] ?? '';
      for (const one of braces.split(',')) {
        const imported = one.trim().split(/\s+as\s+/)[0];
        if (imported) names.add(imported);
      }
      if (/^import\s+[\w$]+/.test(statement) && !/^import\s+\*/.test(statement))
        names.add('default');
    }
  }
  return [...named].map(([specifier, names]) => ({
    specifier,
    path: `/stubs/${specifier.replace(/[^\w]/g, '_')}.js`,
    code: [...names]
      .map((one) => (one === 'default' ? 'export default {};' : `export const ${one} = undefined;`))
      .join('\n'),
  }));
}

test("Chromium loads the published agent's page, spectrum and core entries from the packed files, with its peer slicc-kernel and empty Node built-ins, and its SQLite and QuickJS wasm load from where the bundle looks for them", async (t) => {
  const page = await chrome.page(t);
  const made = stubs();
  const map = {
    imports: {
      '@ai-ecoverse/slicc-kernel': '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js',
      ...Object.fromEntries(made.map(({ specifier, path }) => [specifier, path])),
    },
  };
  for (const { path, code } of made) chrome.overrides.set(path, code);
  chrome.overrides.set(
    '/package.html',
    `<!doctype html><script type="importmap">${JSON.stringify(map)}</script><title>package</title>`
  );
  await page.goto('/package.html');
  const loaded = await page.evaluate(async () => {
    const page = await import('/pack/dist/page.js');
    const spectrum = await import('/pack/dist/spectrum/index.js');
    const core = await import('/pack/dist/index.js');
    const { locateWasm } = await import('/pack/dist/codemode/index.js');
    const storage = await core.openMemorySqliteStorage();
    const quickjs = await locateWasm(
      (url) => fetch(url),
      new URL('/pack/dist/main.js', location.href)
    );
    return {
      page: ['startAgent', 'connectAgent', 'remoteControl'].filter(
        (name) => typeof page[name] !== 'function'
      ),
      spectrum: typeof spectrum.createAgentModel,
      core: ['openAgent', 'openOpfsSqliteStorage', 'kernelEnvironment'].filter(
        (name) => typeof core[name] !== 'function'
      ),
      storage: Boolean(storage),
      quickjs: quickjs instanceof WebAssembly.Module,
    };
  });
  assert.deepEqual(loaded, {
    page: [],
    spectrum: 'function',
    core: [],
    storage: true,
    quickjs: true,
  });
  assert.deepEqual(page.errors, []);
  t.diagnostic(`${tarball.filename}: ${files.length} files, ${tarball.size} bytes packed`);
});

const PEER_FILE = /node_modules\/@ai-ecoverse\/slicc-(kernel|spectrum)\//;
const CONSUMER = `import * as core from '@ai-ecoverse/slicc-agent';
import * as page from '@ai-ecoverse/slicc-agent/page';
import * as spectrum from '@ai-ecoverse/slicc-agent/spectrum';
import * as worker from '@ai-ecoverse/slicc-agent/agent-worker';
import * as testing from '@ai-ecoverse/slicc-agent/testing';
import type { AgentConnection } from '@ai-ecoverse/slicc-agent/page';
import type { Agent, AgentOptions } from '@ai-ecoverse/slicc-agent';

type IsAny<T> = 0 extends 1 & T ? true : false;
export const typed: [IsAny<AgentConnection>, IsAny<Agent>, IsAny<AgentOptions['models']>, IsAny<AgentConnection['transcript']>] = [false, false, false, false];
export const entries = [core.openAgent, page.connectAgent, spectrum.createAgentModel, worker, testing];

export async function quickStart(kernel: page.KernelSource, storage: Storage) {
  const owner = await page.startAgent({
    worker: () => new Worker(new URL('@ai-ecoverse/slicc-agent/agent-worker', import.meta.url), { type: 'module' }),
    kernel,
  });
  const agent = await owner.connect();
  const model = spectrum.createAgentModel(agent, { storage });
  await agent.prompt('What is in /home?');
  const follower = await page.connectAgent(await owner.port({ readOnly: true }));
  const followed = spectrum.createAgentModel(follower, { storage });
  const fromCore: core.AgentConnection = await core.connectAgent(await owner.port());
  const toPage: page.AgentConnection = fromCore;
  return [model, followed, toPage];
}

export async function ownWorker(scope: core.WorkerScope) {
  const opened = await core.openAgent({ storage: await core.openOpfsSqliteStorage() } as core.AgentOptions);
  const host = core.hostAgent(opened);
  core.serveConnections(scope, host);
  const served: typeof worker.host = host;
  return served;
}
`;

test('a TypeScript consumer with only the peers installed type-checks every public entry of the published agent and the README’s hand-offs between them (a /page connection into /spectrum’s createAgentModel, the core’s connection as /page’s, the core’s host as /agent-worker’s), without skipLibCheck, and its types are not any (errors inside the peers’ own declarations aside)', () => {
  const consumer = join(scratch, 'consumer');
  const scope = join(consumer, 'node_modules/@ai-ecoverse');
  mkdirSync(scope, { recursive: true });
  symlinkSync(pkg, join(scope, 'slicc-agent'), 'dir');
  for (const name of peers)
    symlinkSync(join(root, 'node_modules', name), join(consumer, 'node_modules', name), 'dir');
  writeFileSync(join(consumer, 'consumer.ts'), CONSUMER);
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2024',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2024', 'DOM', 'DOM.Iterable'],
        types: [],
        strict: true,
        skipLibCheck: false,
        preserveSymlinks: true,
        noEmit: true,
      },
      files: ['consumer.ts'],
    })
  );
  writeFileSync(join(consumer, 'package.json'), '{ "type": "module" }\n');
  const checked = spawnSync(join(root, 'node_modules/.bin/tsc'), ['-p', consumer], {
    cwd: consumer,
    encoding: 'utf8',
  });
  const lines = `${checked.stdout}${checked.stderr}`.trim().split('\n');
  const ours = lines.filter((line) => /error TS/.test(line) && !PEER_FILE.test(line));
  assert.deepEqual(ours, []);
  assert.ok(checked.status === 0 || lines.some((line) => PEER_FILE.test(line)), lines.join('\n'));
});
