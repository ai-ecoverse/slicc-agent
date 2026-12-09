import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv, FileKind } from '@earendil-works/pi-durable/env';
import type { Diagnostic } from '../skills/skills.ts';

export const PLUGINS_DIR = '/usr/share/agent-plugins';
export const VENDOR_MANIFESTS = ['.claude-plugin', '.grok-plugin', '.cursor-plugin'];

const VERSIONS = ['1.0.0', '1.1.0'];
const SCHEMA = (version: string, file: string) =>
  `https://agent-plugins.org/schemas/${version}/${file}.schema.json`;
const STRINGS: Record<string, readonly string[]> = {
  '1.0.0': ['version', 'description', 'homepage', 'repository', 'license'],
  '1.1.0': [
    'version',
    'description',
    'homepage',
    'repository',
    'license',
    'displayName',
    'privacyPolicyUrl',
    'termsOfServiceUrl',
  ],
};
const AUTHOR = ['name', 'email', 'url'];
const NAME = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;

export type PluginFiles = Pick<
  ExecutionEnv,
  'readTextFile' | 'listDir' | 'canonicalPath' | 'fileInfo'
>;

export interface PluginPlace {
  dir: string;
  files: PluginFiles;
}

export interface PluginHomes {
  homes(): readonly string[];
  envOf(home: string): Promise<PluginFiles | undefined>;
}

export interface Plugin {
  name: string;
  version?: string;
  spec?: string;
  dir: string;
  root: string;
  place: string;
  files: PluginFiles;
}

export interface FoundPlugins {
  plugins: Plugin[];
  problems: Diagnostic[];
}

export type Located =
  | { outside: true; real: string }
  | { outside: false; real: string; kind: FileKind };

export function pluginsOf(home: string): string {
  return `${home}/.agents/plugins`;
}

export function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

export async function locate(
  files: PluginFiles,
  root: string,
  path: string,
  context: Context
): Promise<Located | undefined> {
  const real = await files.canonicalPath(path, context);
  if (!real.ok) return undefined;
  if (!inside(root, real.value)) return { outside: true, real: real.value };
  const info = await files.fileInfo(real.value, context);
  return info.ok ? { outside: false, real: real.value, kind: info.value.kind } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validPluginName(name: unknown): name is string {
  return (
    typeof name === 'string' && NAME.test(name) && !name.includes('--') && !name.includes('..')
  );
}

export function specVersion(schema: unknown, file: 'plugin' | 'mcp'): string | undefined {
  return VERSIONS.find((version) => schema === SCHEMA(version, file));
}

export type Manifest =
  | { ok: true; name: string; version?: string; spec?: string; notes: string[] }
  | { ok: false; message: string };

const rejected = (message: string): Manifest => ({ ok: false, message });

function checkExtensions(value: unknown, spec: string, notes: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    if (spec !== '1.0.0') return 'extensions must be an object';
    notes.push('extensions is not an object, so it is ignored');
    return undefined;
  }
  return Object.values(value).every(isRecord)
    ? undefined
    : 'every member of extensions must be an object';
}

function checkFields(manifest: Record<string, unknown>, spec: string): string | undefined {
  for (const field of STRINGS[spec] as readonly string[])
    if (manifest[field] !== undefined && typeof manifest[field] !== 'string')
      return `${field} must be a string`;
  const { author, keywords } = manifest;
  if (
    author !== undefined &&
    (!isRecord(author) ||
      !Object.entries(author).every(
        ([key, value]) => AUTHOR.includes(key) && typeof value === 'string'
      ))
  )
    return 'author must be an object of name, email and url strings';
  if (
    keywords !== undefined &&
    (!Array.isArray(keywords) || !keywords.every((item) => typeof item === 'string'))
  )
    return 'keywords must be a list of strings';
  return undefined;
}

export function specManifest(text: string): Manifest {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return rejected(`plugin.json isn't valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(manifest)) return rejected('plugin.json must hold an object');
  const spec = specVersion(manifest.$schema, 'plugin');
  if (!spec)
    return rejected(
      `$schema must name Agent Plugins ${VERSIONS.join(' or ')} (${SCHEMA('1.1.0', 'plugin')})`
    );
  if (!validPluginName(manifest.name))
    return rejected(
      'name must be 1 to 64 lowercase letters, digits, "-" and ".", start and end with a letter or digit, and have no "--" or ".."'
    );
  const notes: string[] = [];
  const known = new Set(['$schema', 'name', 'extensions', 'author', 'keywords', ...STRINGS[spec]]);
  for (const field of Object.keys(manifest))
    if (!known.has(field))
      notes.push(`${field} isn't an Agent Plugins ${spec} field, so it is ignored`);
  const wrong = checkFields(manifest, spec) ?? checkExtensions(manifest.extensions, spec, notes);
  if (wrong) return rejected(wrong);
  const version = typeof manifest.version === 'string' ? manifest.version : undefined;
  return { ok: true, name: manifest.name, spec, notes, ...(version ? { version } : {}) };
}

export function vendorManifest(text: string): Manifest {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return rejected(`isn't valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(manifest)) return rejected('must hold an object');
  if (!validPluginName(manifest.name))
    return rejected(
      'name must be 1 to 64 lowercase letters, digits, "-" and ".", start and end with a letter or digit, and have no "--" or ".."'
    );
  const version = typeof manifest.version === 'string' ? manifest.version : undefined;
  return { ok: true, name: manifest.name, notes: [], ...(version ? { version } : {}) };
}

type Read = { plugin?: Omit<Plugin, 'place' | 'files'>; problems: Diagnostic[] };

async function manifestAt(
  files: PluginFiles,
  root: string,
  dir: string,
  context: Context
): Promise<{ path: string; located: Located; vendor: boolean } | undefined> {
  const candidates = [
    { path: `${dir}/plugin.json`, vendor: false },
    ...VENDOR_MANIFESTS.map((folder) => ({ path: `${dir}/${folder}/plugin.json`, vendor: true })),
  ];
  for (const candidate of candidates) {
    const located = await locate(files, root, candidate.path, context);
    if (located) return { ...candidate, located };
  }
  return undefined;
}

async function readPlugin(files: PluginFiles, dir: string, context: Context): Promise<Read> {
  const real = await files.canonicalPath(dir, context);
  if (!real.ok) return { problems: [] };
  const root = real.value;
  const found = await manifestAt(files, root, dir, context);
  if (!found) return { problems: [] };
  const fail = (message: string): Read => ({
    problems: [{ path: found.path, message: `${message}, so the plugin is skipped` }],
  });
  if (found.located.outside) return fail('the manifest resolves outside the plugin');
  if (found.located.kind !== 'file') return fail('the manifest is not a regular file');
  const read = await files.readTextFile(found.located.real, context);
  if (!read.ok) return fail(`the manifest can't be read: ${read.error.message}`);
  const manifest = (found.vendor ? vendorManifest : specManifest)(read.value);
  if (!manifest.ok) return fail(manifest.message);
  const { name, version, spec, notes } = manifest;
  return {
    plugin: {
      name,
      dir,
      root,
      ...(version === undefined ? {} : { version }),
      ...(spec === undefined ? {} : { spec }),
    },
    problems: notes.map((message) => ({ path: found.path, message })),
  };
}

export async function loadPlugins(
  places: readonly PluginPlace[],
  context: Context
): Promise<FoundPlugins> {
  const plugins: Plugin[] = [];
  const problems: Diagnostic[] = [];
  for (const place of places) {
    const listed = await place.files.listDir(place.dir, context);
    if (!listed.ok) continue;
    const entries = listed.value
      .filter((entry) => entry.kind !== 'file' && !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const read = await readPlugin(place.files, `${place.dir}/${entry.name}`, context);
      problems.push(...read.problems);
      if (!read.plugin) continue;
      const taken = plugins.find((plugin) => plugin.name === read.plugin?.name);
      if (taken) {
        problems.push({
          path: read.plugin.dir,
          message: `the plugin "${taken.name}" is already installed at ${taken.dir}, so this copy is skipped`,
        });
        continue;
      }
      plugins.push({ ...read.plugin, place: place.dir, files: place.files });
    }
  }
  return { plugins, problems };
}

export function pluginPlaces(
  env: PluginFiles,
  home: string,
  people?: PluginHomes
): () => Promise<PluginPlace[]> {
  const global = { dir: PLUGINS_DIR, files: env };
  if (!people) return async () => [{ dir: pluginsOf(home), files: env }, global];
  return async () => {
    const places: PluginPlace[] = [];
    for (const at of people.homes()) {
      const files = await people.envOf(at);
      if (files) places.push({ dir: pluginsOf(at), files });
    }
    return [...places, global];
  };
}

export async function component(
  plugin: Plugin,
  path: string,
  want: FileKind,
  context: Context
): Promise<{ real?: string; problem?: Diagnostic }> {
  const located = await locate(plugin.files, plugin.root, `${plugin.dir}/${path}`, context);
  if (!located) return {};
  const at = `${plugin.dir}/${path}`;
  if (located.outside)
    return {
      problem: { path: at, message: `${path} resolves outside the plugin, so it is skipped` },
    };
  if (located.kind !== want)
    return {
      problem: {
        path: at,
        message: `${path} is not a ${want === 'file' ? 'regular file' : 'folder'}, so it is skipped`,
      },
    };
  return { real: located.real };
}
