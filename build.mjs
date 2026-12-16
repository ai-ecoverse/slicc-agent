import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { build } from 'esbuild';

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

function holders(outputs, module) {
  const input = relative(process.cwd(), inModules(module)).split(sep).join('/');
  return Object.entries(outputs)
    .filter(([file, output]) => file.endsWith('.js') && Object.hasOwn(output.inputs, input))
    .map(([file]) => dirname(resolve(file)));
}

function packageOf(input) {
  const parts = input.split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return null;
  const size = parts[at + 1].startsWith('@') ? 2 : 1;
  return parts.slice(0, at + 1 + size).join('/');
}

const LICENSES = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;

async function notices(inputs) {
  const dirs = [...new Set(inputs.map(packageOf).filter(Boolean))].sort();
  const parts = [];
  for (const dir of dirs) {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const texts = [];
    for (const name of (await readdir(dir)).filter((one) => LICENSES.test(one)).sort())
      texts.push((await readFile(join(dir, name), 'utf8')).trim());
    if (!pkg.license && !texts.length) throw new Error(`${pkg.name} names no license`);
    parts.push(
      [`${pkg.name}@${pkg.version} (${pkg.license ?? 'see below'})`, ...texts].join('\n\n')
    );
  }
  return {
    names: dirs.length,
    text: `${manifest.name} bundles these packages into dist/${VENDOR}/ and its modules.\n\n${parts.join(`\n\n${'-'.repeat(72)}\n\n`)}\n`,
  };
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
for (const { module, files } of ASSETS) {
  const from = dirname(inModules(module));
  for (const dir of holders(outputs, module))
    for (const file of files) await copyFile(join(from, file), join(dir, file));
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
}
const inputs = Object.values(outputs).flatMap((output) => Object.keys(output.inputs));
const bundled = await notices([...inputs, ...WASM.map(({ file }) => `node_modules/${file}`)]);
await writeFile(join(DIST, 'THIRD-PARTY-NOTICES.txt'), bundled.text);
await mkdir('dist/oauth', { recursive: true });
await copyFile('src/oauth/mcp-callback.html', 'dist/oauth/mcp-callback.html');
