import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { build } from 'esbuild';
import { bundled, closure } from './scripts/inventory.mjs';

const SRC = resolve('src');
const DIST = resolve('dist');
const VENDOR = 'vendor';
const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const peers = Object.keys(manifest.peerDependencies ?? {});
const builtins = new Set(builtinModules);

function external(specifier) {
  if (specifier.startsWith('node:') || builtins.has(specifier)) return true;
  return peers.some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

const relativeTs = /\.([cm]?)ts$/;

const ownModules = {
  name: 'own-modules',
  setup(on) {
    on.onResolve({ filter: /.*/ }, ({ path, importer, kind }) => {
      if (kind === 'entry-point') return undefined;
      if (external(path)) return { path, external: true };
      if (importer.startsWith(`${SRC}${sep}`) && /^\.\.?\//.test(path))
        return { path: path.replace(relativeTs, '.$1js'), external: true };
      return undefined;
    });
  },
};

async function sources(dir) {
  const names = await readdir(dir, { recursive: true });
  return names
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map((name) => join(dir, name));
}

const common = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  supported: { 'import-attributes': true },
  define: { 'process.env.NODE_ENV': '"production"' },
  metafile: true,
  logLevel: 'warning',
  plugins: [ownModules],
};

const ASSETS = [
  {
    module: '@sqlite.org/sqlite-wasm/dist/index.mjs',
    files: ['sqlite3.wasm', 'sqlite3-worker1.mjs', 'sqlite3-opfs-async-proxy.js'],
  },
];
const WORKERS = [
  {
    module: '@earendil-works/pi-codemode/dist/runtime/host.js',
    worker: '@earendil-works/pi-codemode/dist/runtime/worker.js',
    as: 'worker.js',
  },
];
const WASM = [{ file: 'quickjs-wasi/quickjs.wasm', to: `${VENDOR}/quickjs.wasm` }];

const inModules = (path) => resolve('node_modules', path);
const posix = (path) => relative(process.cwd(), path).split(sep).join('/');

function holders(outputs, module) {
  const input = posix(inModules(module));
  return Object.entries(outputs)
    .filter(([file, output]) => file.endsWith('.js') && Object.hasOwn(output.inputs, input))
    .map(([file]) => dirname(resolve(file)));
}

await rm('dist', { recursive: true, force: true });
const result = await build({
  ...common,
  entryPoints: await sources('src'),
  outdir: 'dist',
  outbase: 'src',
  splitting: true,
  chunkNames: `${VENDOR}/[name]-[hash]`,
});
const outputs = { ...result.metafile.outputs };
const copies = [];
for (const { module, files } of ASSETS) {
  const from = dirname(inModules(module));
  for (const dir of holders(outputs, module))
    for (const file of files) {
      await copyFile(join(from, file), join(dir, file));
      copies.push({ input: posix(join(from, file)), file: posix(join(dir, file)) });
    }
}
for (const { module, worker, as } of WORKERS) {
  for (const dir of holders(outputs, module)) {
    const built = await build({
      ...common,
      entryPoints: [inModules(worker)],
      outfile: join(dir, as),
    });
    Object.assign(outputs, built.metafile.outputs);
  }
}
for (const { file, to } of WASM) {
  await mkdir(dirname(join(DIST, to)), { recursive: true });
  await copyFile(inModules(file), join(DIST, to));
  copies.push({ input: posix(inModules(file)), file: posix(join(DIST, to)) });
}
const checked = await bundled({
  root: process.cwd(),
  held: closure(outputs, copies),
  preamble: `${manifest.name} bundles these packages into dist/${VENDOR}/ and its modules.`,
});
if (checked.problems.length)
  throw new Error(`the bundled packages fail their checks:\n  ${checked.problems.join('\n  ')}`);
await writeFile(join(DIST, 'THIRD-PARTY-NOTICES.txt'), checked.notices);
await writeFile(join(DIST, VENDOR, 'inventory.json'), checked.inventory);
await mkdir('dist/oauth', { recursive: true });
await copyFile('src/oauth/mcp-callback.html', 'dist/oauth/mcp-callback.html');
