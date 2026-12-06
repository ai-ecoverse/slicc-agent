import type { Context } from '@earendil-works/chord/context';
import { dirname, resolve } from '../kernel/paths.ts';
import type { RoleFiles } from '../roles/roles.ts';

const HOST_KEY = '__sliccPiExtensionHost';
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const TYPESCRIPT = /\.m?ts$/;
const JAVASCRIPT = /\.m?[jt]s$/;
const COMMONJS = /\brequire\s*\(|\bmodule\.exports\b|\bexports\.[A-Za-z_$]/;
const TOOL = /registerTool\s*\(\s*\{[\s\S]*?\bname\s*:\s*(['"`])([^'"`\n]+)\1/g;
const EVENT = /\.on\s*\(\s*(['"`])([a-z_]+)\1/g;
const API =
  /\.(registerCommand|registerProvider|registerShortcut|registerFlag|registerMessageRenderer|exec|sendMessage|sendUserMessage|appendEntry|setActiveTools)\s*\(/g;

type Namespace = Record<string, unknown>;

const codingAgent: Namespace = {
  isToolCallEventType: (name: string, event: { toolName?: unknown }) => event.toolName === name,
};

async function piAi(): Promise<Namespace> {
  const [ai, { Type }] = await Promise.all([import('@earendil-works/pi-ai'), import('typebox')]);
  return {
    ...ai,
    Type,
    StringEnum: (values: readonly string[], options: Namespace = {}) =>
      Type.Unsafe({ ...options, type: 'string', enum: [...values] }),
  };
}

const typebox = () => import('typebox') as Promise<Namespace>;
const compile = () => import('typebox/compile') as Promise<Namespace>;
const value = () => import('typebox/value') as Promise<Namespace>;

export const HOST_MODULES: Readonly<Record<string, () => Promise<Namespace>>> = {
  '@earendil-works/pi-ai': piAi,
  '@earendil-works/pi-coding-agent': async () => codingAgent,
  typebox,
  'typebox/compile': compile,
  'typebox/value': value,
  '@sinclair/typebox': typebox,
  '@sinclair/typebox/compile': compile,
  '@sinclair/typebox/value': value,
};

export class LoadError extends Error {}

export type Link = { start: number; end: number; quoted: boolean } & (
  | { path: string }
  | { host: string }
);

export interface Module {
  path: string;
  text: string;
  code: string;
  links: Link[];
}

export interface Registers {
  tools: string[];
  events: string[];
  apis: string[];
}

export interface Prepared {
  name: string;
  version: string;
  dir: string;
  entries: string[];
  modules: Map<string, Module>;
  integrity: string;
  registers: Registers;
}

export interface Source {
  name: string;
  version: string;
  dir: string;
  manifest: string;
  entries: string[];
}

export function candidates(path: string): string[] {
  return [
    path,
    ...(path.endsWith('.js') ? [`${path.slice(0, -3)}.ts`] : []),
    ...['.ts', '.js', '.mjs', '/index.ts', '/index.js'].map((suffix) => `${path}${suffix}`),
  ];
}

export async function located(files: RoleFiles, path: string, context: Context) {
  for (const candidate of candidates(path)) {
    const read = await files.readTextFile(candidate, context);
    if (read.ok) return { path: candidate, text: read.value };
  }
  return undefined;
}

function lineAt(text: string, at: number): number {
  return text.slice(0, at).split('\n').length;
}

async function stripped(path: string, text: string): Promise<string> {
  if (!TYPESCRIPT.test(path)) return text;
  const { stripTypes, transform } = await import('syntaxase-wasm');
  const code = stripTypes(text);
  const full = transform(text);
  if (full === code) return code;
  let at = 0;
  while (code[at] === full[at]) at++;
  const line = lineAt(code, at);
  throw new LoadError(
    `${path}:${line} uses TypeScript that type stripping can't erase (an enum, a namespace, a parameter property or import =): ${text.split('\n')[line - 1]?.trim()}`
  );
}

async function lexed(path: string, code: string) {
  const { init, parse } = await import('es-module-lexer');
  await init();
  const [imports, , , modular] = parse(code);
  if (!modular && COMMONJS.test(code))
    throw new LoadError(`${path} is CommonJS, and SLICC loads only ES modules`);
  return imports.filter((found) => found.type !== 'import-meta');
}

function found<T>(pattern: RegExp, codes: readonly string[], group: number): T[] {
  const all = codes.flatMap((code) => [...code.matchAll(pattern)].map((match) => match[group]));
  return [...new Set(all)].sort() as T[];
}

export function registersOf(codes: readonly string[]): Registers {
  return {
    tools: found(TOOL, codes, 2),
    events: found(EVENT, codes, 2),
    apis: found(API, codes, 1),
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function integrityOf(
  source: Pick<Source, 'name' | 'version' | 'dir' | 'manifest'>,
  texts: ReadonlyMap<string, string>
): Promise<string> {
  const files: [string, string][] = [[`${source.dir}/package.json`, await sha256(source.manifest)]];
  for (const [path, text] of texts) files.push([path, await sha256(text)]);
  files.sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify({ name: source.name, version: source.version, files }));
}

export async function prepare(files: RoleFiles, source: Source, context: Context) {
  const modules = new Map<string, Module>();
  const visiting = new Set<string>();
  const load = async (path: string, from: string): Promise<string> => {
    const read = await located(files, path, context);
    if (!read) throw new LoadError(`${from} imports ${path}, which doesn't exist`);
    if (modules.has(read.path)) return read.path;
    if (visiting.has(read.path))
      throw new LoadError(`${read.path} is part of an import cycle, which SLICC can't load`);
    if (!JAVASCRIPT.test(read.path))
      throw new LoadError(`${read.path} isn't a .js, .mjs, .ts or .mts module`);
    visiting.add(read.path);
    const code = await stripped(read.path, read.text);
    const links: Link[] = [];
    for (const item of await lexed(read.path, code)) {
      const specifier = item.specifier;
      const quoted = item.type === 'dynamic';
      if (specifier === undefined)
        throw new LoadError(`${read.path} imports a module it computes at run time`);
      const at = { start: item.start, end: item.end, quoted };
      if (specifier.startsWith('./') || specifier.startsWith('../'))
        links.push({ ...at, path: await load(resolve(dirname(read.path), specifier), read.path) });
      else if (Object.hasOwn(HOST_MODULES, specifier)) links.push({ ...at, host: specifier });
      else
        throw new LoadError(
          `${read.path} imports ${specifier}, which SLICC doesn't provide to extensions`
        );
    }
    visiting.delete(read.path);
    modules.set(read.path, { path: read.path, text: read.text, code, links });
    return read.path;
  };
  const entries: string[] = [];
  for (const entry of source.entries) entries.push(await load(entry, entry));
  const texts = new Map([...modules].map(([path, module]) => [path, module.text]));
  return {
    name: source.name,
    version: source.version,
    dir: source.dir,
    entries,
    modules,
    integrity: await integrityOf(source, texts),
    registers: registersOf([...modules.values()].map((module) => module.code)),
  } satisfies Prepared;
}

function moduleUrl(text: string): string {
  return `data:text/javascript,${encodeURIComponent(text).replaceAll("'", '%27')}`;
}

function hostUrl(name: string, host: Namespace): string {
  const names = Object.keys(host).filter((key) => key !== 'default' && IDENTIFIER.test(key));
  const at = `globalThis[${JSON.stringify(HOST_KEY)}][${JSON.stringify(name)}]`;
  return moduleUrl(
    `const m = ${at};\nexport const { ${names.join(', ')} } = m;\nexport default 'default' in m ? m.default : m;\n`
  );
}

export async function importPrepared(prepared: Prepared): Promise<unknown[]> {
  const shared = ((globalThis as Record<string, unknown>)[HOST_KEY] ??= {}) as Namespace;
  const urls = new Map<string, string>();
  const host = async (name: string) => {
    shared[name] ??= await (HOST_MODULES[name] as () => Promise<Namespace>)();
    return hostUrl(name, shared[name] as Namespace);
  };
  const url = async (path: string): Promise<string> => {
    const known = urls.get(path);
    if (known) return known;
    const module = prepared.modules.get(path) as Module;
    let code = module.code;
    for (const link of [...module.links].sort((a, b) => b.start - a.start)) {
      const target = 'path' in link ? await url(link.path) : await host(link.host);
      code =
        code.slice(0, link.start) +
        (link.quoted ? JSON.stringify(target) : target) +
        code.slice(link.end);
    }
    const made = moduleUrl(code);
    urls.set(path, made);
    return made;
  };
  const exports: unknown[] = [];
  for (const entry of prepared.entries)
    exports.push(((await import(await url(entry))) as { default?: unknown }).default);
  return exports;
}
