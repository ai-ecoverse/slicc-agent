import type { Context } from '@earendil-works/chord/context';

import {
  type JsonObject,
  type ToolExecutionApi,
  type ToolRegistration,
  type Wrap,
  wrapTool,
} from '@earendil-works/pi-durable';
import {
  type ExecutionEnv,
  ExecutionError,
  err,
  FileError,
  type FileErrorCode,
  type Result,
} from '@earendil-works/pi-durable/env';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { mountOf } from '../dreams/copy.ts';
import { ancestors } from '../dreams/kernel.ts';
import { within } from '../dreams/paths.ts';
import { openedAt } from '../files/opens.ts';
import type { KernelFs, KernelStat } from '../kernel/client.ts';
import { resolve } from '../kernel/paths.ts';
import type { KernelUser } from '../kernel/users.ts';

export const LINKED = "Files in a linked folder can't be read in a guest's run yet.";
export const MISSING = 'There is no such file, or it can’t be read.';
const CHANGED = 'The path leads somewhere else now, so it was not read.';
const OPEN = 'Others can change a folder on the way to it, so it was not read.';
export const CLOSED =
  "It can't be opened for a guest: the path has changed, others can change a folder on it, or the agent can't read it either.";
const NOT_FILE = 'It is a folder or a special file, and only regular files can be read.';

export type Asked = { path: string; real: string | null };

type Fs = Pick<KernelFs, 'realpath' | 'lstat'>;

export const placed = (path: unknown, home: string): string => resolve(home, String(path));

export const isLinked = (path: string, mounts: string): boolean => mountOf(path, mounts) !== null;

export const isOwners = (path: string, home: string): boolean =>
  within(path, '/home') && !within(path, home);

export const realOf = (fs: Fs, path: string): Promise<string | null> =>
  fs.realpath(path).catch(() => null);

type Guest = Pick<KernelUser, 'uid' | 'gid' | 'groups'>;

export function changeable(guests: readonly Guest[]) {
  const uids = new Set(guests.map(({ uid }) => uid));
  const gids = new Set(guests.flatMap(({ gid, groups }) => [gid, ...groups]));
  return ({ uid = 0, gid = 0, mode = 0 }: Pick<KernelStat, 'uid' | 'gid' | 'mode'>): boolean =>
    uids.has(uid) || Boolean(mode & 0o002) || (Boolean(mode & 0o020) && gids.has(gid));
}

export async function problemOf(
  fs: Fs,
  path: string,
  { mounts, guests }: { mounts: string; guests: readonly Guest[] }
): Promise<string | null> {
  if ((await realOf(fs, path)) !== path) return CHANGED;
  if (isLinked(path, mounts)) return LINKED;
  const loose = changeable(guests);
  for (const folder of ancestors(path)) {
    const stat = await fs.lstat(folder);
    const { isDirectory, uid, gid, mode } = stat;
    if (!isDirectory || uid === undefined || gid === undefined || mode === undefined)
      return CHANGED;
    if (loose(stat)) return OPEN;
  }
  return (await fs.lstat(path)).isFile ? null : NOT_FILE;
}

type Method = (...args: unknown[]) => unknown;

const NEUTRAL = new Set(['absolutePath', 'joinPath', 'cleanup']);

function guarded(
  env: ExecutionEnv,
  refusal: (path: unknown) => string | undefined,
  exec: string,
  answered: (answer: unknown) => unknown = (answer) => answer
): ExecutionEnv {
  return new Proxy(env, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      const own = (value as Method).bind(target);
      if (NEUTRAL.has(String(key))) return own;
      if (key === 'exec') return async () => err(new ExecutionError('spawn_error', exec));
      return (...args: unknown[]) => {
        const why = refusal(args[0]);
        if (why === undefined) return answered(own(...args));
        return Promise.resolve(err(new FileError('permission_denied', why)));
      };
    },
  });
}

export const refusing = (env: ExecutionEnv, why: string): ExecutionEnv =>
  guarded(env, () => why, why);

const SAID: Partial<Record<FileErrorCode, string>> = {
  permission_denied: CLOSED,
  not_supported: LINKED,
};

async function clearly(answer: unknown): Promise<unknown> {
  const result = (await answer) as Result<unknown, FileError>;
  const said = result.ok ? undefined : SAID[result.error.code];
  return result.ok || !said ? result : err(new FileError(result.error.code, said));
}

export const onlyFile = (env: ExecutionEnv, path: string): ExecutionEnv =>
  guarded(env, (asked) => (asked === path ? undefined : CHANGED), CHANGED, clearly);

export type FileMemo = Asked & { seat: string } & JsonObject;

export const GUEST_FILE_MEMO = 'slicc.guest-file';

const refused = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

export function guestReads(accounts: () => Promise<{ file: OpenFile } | undefined>): Wrap {
  const read = (CodingTools.tools as readonly ToolRegistration[]).find(
    ({ name }) => name === 'read'
  ) as ToolRegistration;
  return wrapTool(read, (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const file = await api.memo<FileMemo>(GUEST_FILE_MEMO, context);
      if (!file) return inner.execute(args, api, context);
      const opened = await (await accounts())?.file(file, context);
      if (!opened || 'why' in opened) return refused(opened?.why ?? MISSING);
      const using = Object.create(api, { env: { value: opened.env } }) as ToolExecutionApi;
      const result = await inner.execute(
        { ...(args as object), path: opened.path },
        using,
        context
      );
      return file.path === (args as { path?: unknown }).path ? result : openedAt(result, file.path);
    },
  }));
}

export type OpenFile = (
  file: FileMemo,
  context: Context
) => Promise<{ env: ExecutionEnv; path: string } | { why: string }>;
