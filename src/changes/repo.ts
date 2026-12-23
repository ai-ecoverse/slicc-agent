import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { cleanTag } from '../guests/tags.ts';
import { HOME } from '../kernel/env.ts';
import { type Layout, ROOT_USER } from '../layout.ts';
import { type How, quote, type Ran, run } from './git.ts';

type Settings = readonly (readonly [string, string])[];

type Place = { env: ExecutionEnv; how(settings: Settings): How };

export type Users = Pick<Layout, 'users' | 'homeOf' | 'envFor'>;

export interface Repo {
  readonly path: string;
  readonly env: ExecutionEnv;
  readonly filters: ReadonlySet<string>;
  git(args: readonly string[], context: Context): Promise<Ran>;
  fed(
    format: '%s\\n' | '%s\\0',
    words: readonly string[],
    args: string,
    context: Context
  ): Promise<Ran>;
}

export interface Repos {
  at(path: string, context: Context): Promise<Repo | null>;
  open(path: string, context: Context): Promise<Repo | null>;
  hasGit(cones: readonly string[], context: Context): Promise<boolean>;
}

const ROOT = '/';
const NONE: ReadonlySet<string> = new Set();
export const PATH = '/usr/local/bin:/usr/bin:/bin';
const OWN_BIN = '.local/share/pnpm/bin';
const ALWAYS: Settings = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['submodule.recurse', 'false'],
];
const NAMED = /^(filter|hook)\.([\s\S]*)\.[^.]+$/;

function configured(settings: Settings): Record<string, string> {
  return Object.fromEntries([
    ['GIT_CONFIG_COUNT', String(settings.length)],
    ...settings.flatMap(([key, value], at) => [
      [`GIT_CONFIG_KEY_${at}`, key],
      [`GIT_CONFIG_VALUE_${at}`, value],
    ]),
  ]);
}

function namesIn(keys: string, kind: 'filter' | 'hook'): Set<string> {
  const found = keys.split('\0').map((key) => NAMED.exec(key));
  return new Set(found.flatMap((match) => (match?.[1] === kind ? [match[2] as string] : [])));
}

const filterOff = (name: string): Settings => [
  [`filter.${name}.clean`, ''],
  [`filter.${name}.smudge`, ''],
  [`filter.${name}.process`, ''],
  [`filter.${name}.required`, 'false'],
];

const hookOff = (name: string) => [`hook.${name}.enabled`, 'false'] as const;

function repoAt(env: ExecutionEnv, path: string, how?: How, filters = NONE): Repo {
  return {
    path,
    env,
    filters,
    git: (args, context) => run(env, ['git', '-C', path, ...args], ROOT, context, how),
    fed: (format, words, args, context) =>
      run(
        env,
        `printf '${format}' ${words.map(quote).join(' ')} | git -C ${quote(path)} ${args}`,
        ROOT,
        context,
        how
      ),
  };
}

export function reposOf(env: ExecutionEnv, users: Users | undefined): Repos {
  const placed = (own: ExecutionEnv, path?: string): Place => ({
    env: own,
    how: (settings) => ({
      env: {
        ...configured([...ALWAYS, ...settings]),
        GIT_NO_LAZY_FETCH: '1',
        GIT_PAGER: 'cat',
        ...(path ? { PATH: path } : {}),
      },
      tag: cleanTag(),
    }),
  });
  const as = async (user: string, context: Context): Promise<Place | null> => {
    if (user === ROOT_USER) return placed(env);
    const own = await users?.envFor(user, context).catch(() => undefined);
    return own ? placed(own, `${PATH}:${users?.homeOf(user)}/${OWN_BIN}`) : null;
  };
  const place = async (path: string, context: Context) => {
    const owner = await run(env, ['stat', '-L', '-c', '%U', '--', path], ROOT, context);
    return owner.code === 0 ? as(owner.out.trim(), context) : null;
  };
  return {
    async at(path, context) {
      if (!users?.users) return repoAt(env, path);
      const own = await place(path, context);
      return own && repoAt(own.env, path, own.how([]));
    },
    async open(path, context) {
      if (!users?.users) return repoAt(env, path);
      const own = await place(path, context);
      if (!own) return null;
      const keys = await repoAt(own.env, path, own.how([])).git(
        ['config', '--list', '--name-only', '-z'],
        context
      );
      if (keys.code !== 0) return null;
      const filters = namesIn(keys.out, 'filter');
      const hooks = [...namesIn(keys.out, 'hook')].map(hookOff);
      return repoAt(
        own.env,
        path,
        own.how([...[...filters].flatMap(filterOff), ...hooks]),
        filters
      );
    },
    async hasGit(cones, context) {
      const found = async (own: ExecutionEnv, how?: How) =>
        (await run(own, 'command -v git', HOME, context, how)).code === 0;
      if (await found(env)) return true;
      for (const cone of users?.users ? cones : []) {
        const own = await as(cone, context);
        if (own && (await found(own.env, own.how([])))) return true;
      }
      return false;
    },
  };
}

export async function filteredIn(
  repo: Repo,
  paths: readonly string[],
  context: Context
): Promise<Map<string, string> | null> {
  const found = new Map<string, string>();
  if (!repo.filters.size || !paths.length) return found;
  for (const from of ['', '--cached ']) {
    const ran = await repo.fed('%s\\0', paths, `check-attr ${from}-z --stdin filter`, context);
    if (ran.code !== 0) return null;
    const fields = ran.out.split('\0');
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const [path, , name] = fields.slice(at, at + 3) as [string, string, string];
      if (repo.filters.has(name)) found.set(path, name);
    }
  }
  return found;
}
