import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { Extractor, ExtractorConfig } from '@microsoft/api-extractor';

const root = process.cwd();
const built = resolve(root, 'build/types');
const out = resolve(root, 'dist/types');
const SHARED = 'shared.d.ts';
const BARREL = resolve(built, '__public.d.ts');
const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const peers = Object.keys(manifest.peerDependencies ?? {});
const ENTRIES = Object.values(manifest.exports).map(({ types }) =>
  types.replace(/^\.\/dist\/types\//, '')
);
const LOCAL = ['@anthropic-ai/sdk', 'openai', 'openai/resources/responses/responses.js'];
const OPAQUE = {
  '@anthropic-ai/sdk': 'type Anthropic = unknown;',
  openai:
    'declare namespace OpenAI { namespace Chat { namespace Completions { type ChatCompletionToolChoiceOption = unknown; } } }',
  'openai/resources/responses/responses.js':
    'type ResponseCreateParamsStreaming = { tool_choice?: unknown; service_tier?: unknown };',
};
const bundled = Object.keys(manifest.devDependencies).filter(
  (name) => !peers.includes(name) && !LOCAL.includes(name)
);
const IMPORT = /^import (?:type )?[^;]*? from '([^']+)';\n/gm;
const peer = (name) => peers.some((one) => name === one || name.startsWith(`${one}/`));
const COMPILER = {
  target: 'es2024',
  module: 'esnext',
  moduleResolution: 'bundler',
  lib: ['es2024', 'dom', 'dom.iterable', 'webworker.importscripts'],
  types: [],
  strict: true,
  skipLibCheck: true,
};
const ts = createRequire(
  createRequire(import.meta.url).resolve('@microsoft/api-extractor/package.json')
)('typescript');

const specifier = (from, entry) => {
  const path = relative(dirname(from), resolve(built, entry)).replace(/\.d\.ts$/, '.js');
  return path.startsWith('.') ? path : `./${path}`;
};
const safe = (entry) => entry.replace(/\.d\.ts$/, '').replace(/\W+/g, '_');

function exportsOf() {
  const files = ENTRIES.map((entry) => resolve(built, entry));
  const program = ts.createProgram(files, {
    ...ts.convertCompilerOptionsFromJson(COMPILER, root).options,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const real = (symbol) =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  return ENTRIES.map((entry, i) => {
    const module = checker.getSymbolAtLocation(program.getSourceFile(files[i]));
    const names = new Map();
    for (const symbol of checker.getExportsOfModule(module))
      names.set(symbol.escapedName, real(symbol));
    return { entry, names };
  });
}

function plan(entries) {
  const owners = new Map();
  for (const { entry, names } of entries)
    for (const [name, symbol] of names) {
      const found = owners.get(name) ?? [];
      found.push({ entry, symbol });
      owners.set(name, found);
    }
  const barrel = [];
  const local = new Map(entries.map(({ entry }) => [entry, []]));
  for (const [name, found] of owners) {
    const distinct = [...new Set(found.map(({ symbol }) => symbol))];
    if (distinct.length === 1) {
      barrel.push({ from: found[0].entry, name, as: name });
      for (const { entry } of found) local.get(entry).push({ name, as: name });
      continue;
    }
    for (const { entry, symbol } of found) {
      const as = `${name}__${safe(entry)}_${distinct.indexOf(symbol)}`;
      if (!barrel.some((one) => one.as === as)) barrel.push({ from: entry, name, as });
      local.get(entry).push({ name: as, as: name });
    }
  }
  return { barrel, local };
}

function rolled() {
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder: root,
      mainEntryPointFilePath: BARREL,
      bundledPackages: bundled,
      compiler: { overrideTsconfig: { compilerOptions: COMPILER, files: [BARREL] } },
      apiReport: { enabled: false },
      docModel: { enabled: false },
      tsdocMetadata: { enabled: false },
      dtsRollup: { enabled: true, untrimmedFilePath: resolve(out, SHARED) },
      messages: {
        extractorMessageReporting: { default: { logLevel: 'none' } },
        tsdocMessageReporting: { default: { logLevel: 'none' } },
        compilerMessageReporting: { default: { logLevel: 'error' } },
      },
    },
    configObjectFullPath: resolve(root, 'api-extractor.json'),
    packageJsonFullPath: resolve(root, 'package.json'),
  });
  const errors = [];
  const result = Extractor.invoke(config, {
    localBuild: true,
    messageCallback: (message) => {
      if (message.logLevel === 'error') errors.push(message.text);
      message.handled = true;
    },
  });
  if (!result.succeeded) throw new Error(errors.join('\n') || 'api-extractor failed');
}

async function opaque(file) {
  const text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
  const left = [];
  const replaced = text.replace(IMPORT, (line, from) => {
    if (peer(from)) return line;
    if (Object.hasOwn(OPAQUE, from)) return `${OPAQUE[from]}\n`;
    left.push(from);
    return line;
  });
  if (left.length) throw new Error(`${SHARED} still imports ${[...new Set(left)].join(', ')}`);
  await writeFile(file, replaced);
}

const listed = (items) => items.map(({ name, as }) => (name === as ? name : `${name} as ${as}`));

const { barrel, local } = plan(exportsOf());
const grouped = Map.groupBy(barrel, ({ from }) => from);
await writeFile(
  BARREL,
  [...grouped]
    .map(
      ([entry, items]) =>
        `export { ${listed(items).join(', ')} } from '${specifier(BARREL, entry)}';`
    )
    .join('\n')
    .concat('\n')
);
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
rolled();
await opaque(resolve(out, SHARED));
for (const [entry, items] of local) {
  const file = resolve(out, entry);
  await mkdir(dirname(file), { recursive: true });
  let from = relative(dirname(file), resolve(out, SHARED)).replace(/\.d\.ts$/, '.js');
  if (!from.startsWith('.')) from = `./${from}`;
  await writeFile(
    file,
    items.length ? `export { ${listed(items).join(', ')} } from '${from}';\n` : 'export {};\n'
  );
}
