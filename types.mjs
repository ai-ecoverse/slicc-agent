import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Extractor, ExtractorConfig } from '@microsoft/api-extractor';

const root = process.cwd();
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

function rolled(entry) {
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder: root,
      mainEntryPointFilePath: resolve(root, 'build/types', entry),
      bundledPackages: bundled,
      compiler: {
        overrideTsconfig: {
          compilerOptions: {
            target: 'es2024',
            module: 'esnext',
            moduleResolution: 'bundler',
            lib: ['es2024', 'dom', 'dom.iterable', 'webworker.importscripts'],
            types: [],
            strict: true,
            skipLibCheck: true,
          },
          files: [resolve(root, 'build/types', entry)],
        },
      },
      apiReport: { enabled: false },
      docModel: { enabled: false },
      tsdocMetadata: { enabled: false },
      dtsRollup: { enabled: true, untrimmedFilePath: resolve(root, 'dist/types', entry) },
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
  if (!result.succeeded)
    throw new Error(`${entry}: ${errors.join('\n') || 'api-extractor failed'}`);
}

async function opaque(entry) {
  const file = resolve(root, 'dist/types', entry);
  const text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
  const left = [];
  const out = text.replace(IMPORT, (line, specifier) => {
    if (peer(specifier)) return line;
    if (Object.hasOwn(OPAQUE, specifier)) return `${OPAQUE[specifier]}\n`;
    left.push(specifier);
    return line;
  });
  if (left.length) throw new Error(`${entry} still imports ${[...new Set(left)].join(', ')}`);
  await writeFile(file, out);
}

await rm('dist/types', { recursive: true, force: true });
for (const entry of ENTRIES) {
  await mkdir(dirname(resolve(root, 'dist/types', entry)), { recursive: true });
  rolled(entry);
  await opaque(entry);
}
