import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMain } from './main.mjs';

const PI_AI = '@earendil-works/pi-ai';

export function check(preferred, catalog, version) {
  return Object.entries(preferred).flatMap(([provider, id]) =>
    catalog(provider).some((model) => model.id === id)
      ? []
      : [
          `${provider}: the preferred model ${id} isn't in the catalog of ${PI_AI} ${version}; in src/preferred.ts, use pi-coding-agent's current default for ${provider}, or the closest model the catalog lists`,
        ]
  );
}

export async function run(root) {
  const url = (path) => pathToFileURL(join(root, path)).href;
  const { PREFERRED_MODELS } = await import(url('src/preferred.ts'));
  const { getBuiltinModels } = await import(url(`node_modules/${PI_AI}/dist/providers/all.js`));
  const { version } = JSON.parse(
    readFileSync(join(root, 'node_modules', PI_AI, 'package.json'), 'utf8')
  );
  const count = Object.keys(PREFERRED_MODELS).length;
  return { count, version, problems: check(PREFERRED_MODELS, getBuiltinModels, version) };
}

export function report({ count, version, problems }, out = console) {
  for (const problem of problems) out.error(`check-models: ${problem}`);
  if (problems.length) {
    out.log(`check-models: FAIL ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
    return 1;
  }
  out.log(`check-models: PASS ${count} preferred models in the catalog of ${PI_AI} ${version}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = report(await run(process.cwd()));
