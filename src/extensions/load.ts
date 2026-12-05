import type { Context } from '@earendil-works/chord/context';
import * as piAi from '@earendil-works/pi-ai';
import { dirname, resolve } from '../kernel/paths.ts';
import type { RoleFiles } from '../roles/roles.ts';

const HOST_KEY = '__sliccPiExtensionHost';
const SPECIFIER = /((?:^|[\s}*])from\s*|\bimport\s*\(?\s*)(['"])([^'"\s]+)\2/gm;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const codingAgent = {
  isToolCallEventType: (name: string, event: { toolName?: unknown }) => event.toolName === name,
};

export const HOST_MODULES: Readonly<Record<string, Record<string, unknown>>> = {
  '@earendil-works/pi-ai': piAi,
  '@earendil-works/pi-coding-agent': codingAgent,
};

export class LoadError extends Error {}

function moduleUrl(text: string): string {
  return `data:text/javascript,${encodeURIComponent(text).replaceAll("'", '%27')}`;
}

function hostUrl(name: string, host: Record<string, unknown>, urls: Map<string, string>): string {
  const known = urls.get(name);
  if (known) return known;
  const exports = Object.keys(host).filter((key) => key !== 'default' && IDENTIFIER.test(key));
  const url = moduleUrl(
    `const m = globalThis[${JSON.stringify(HOST_KEY)}][${JSON.stringify(name)}];\n` +
      `export const { ${exports.join(', ')} } = m;\nexport default m;\n`
  );
  urls.set(name, url);
  return url;
}

async function located(files: RoleFiles, path: string, context: Context) {
  for (const candidate of [path, `${path}.js`, `${path}.mjs`, `${path}/index.js`]) {
    const read = await files.readTextFile(candidate, context);
    if (read.ok) return { path: candidate, text: read.value };
  }
  return undefined;
}

export async function loadEntry(files: RoleFiles, entry: string, context: Context) {
  (globalThis as Record<string, unknown>)[HOST_KEY] = HOST_MODULES;
  const urls = new Map<string, string>();
  const visiting = new Set<string>();
  const load = async (path: string, from: string): Promise<string> => {
    if (/\.[cm]?tsx?$/.test(path))
      throw new LoadError(`${path} is TypeScript, and SLICC loads only built JavaScript`);
    const found = await located(files, path, context);
    if (!found) throw new LoadError(`${from} imports ${path}, which doesn't exist`);
    const known = urls.get(found.path);
    if (known) return known;
    if (visiting.has(found.path))
      throw new LoadError(`${found.path} is part of an import cycle, which SLICC can't load`);
    visiting.add(found.path);
    const replaced = new Map<string, string>();
    for (const match of found.text.matchAll(SPECIFIER)) {
      const specifier = match[3] as string;
      const host = HOST_MODULES[specifier];
      if (replaced.has(specifier)) continue;
      if (specifier.startsWith('./') || specifier.startsWith('../'))
        replaced.set(specifier, await load(resolve(dirname(found.path), specifier), found.path));
      else if (host) replaced.set(specifier, hostUrl(specifier, host, urls));
      else
        throw new LoadError(
          `${found.path} imports ${specifier}, which SLICC doesn't provide to extensions`
        );
    }
    const text = found.text.replace(
      SPECIFIER,
      (_whole, lead: string, quote: string, specifier: string) =>
        `${lead}${quote}${replaced.get(specifier)}${quote}`
    );
    visiting.delete(found.path);
    const url = moduleUrl(text);
    urls.set(found.path, url);
    return url;
  };
  const url = await load(entry, entry);
  return (await import(url)) as { default?: unknown };
}
