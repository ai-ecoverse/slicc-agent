import { awaitWithContext, type Context, withCancel } from '@earendil-works/chord/context';
import type { KernelClient } from '../kernel/client.ts';
import { quote } from '../kernel/env.ts';
import type { KernelUser } from '../kernel/users.ts';
import { topScript } from './closing.ts';

export const STOP_MS = 10_000;
export const START_MS = 4_000;
const ROUND_MS = 25;

type Leaving = Pick<KernelUser, 'name' | 'uid' | 'home'>;

export type Program = Awaited<ReturnType<NonNullable<KernelClient['ps']>>>[number];

export async function within<T>(
  ms: number,
  context: Context,
  work: (using: Context) => Promise<T>
): Promise<T> {
  const { context: using, cancel } = withCancel(context);
  const timer = setTimeout(() => cancel(new Error("The kernel didn't answer in time.")), ms);
  try {
    return await awaitWithContext(work(using), using);
  } finally {
    clearTimeout(timer);
  }
}

export function stopPrograms(
  root: Pick<KernelClient, 'ps' | 'kill'>,
  which: (row: Program) => boolean,
  context: Context,
  ms = STOP_MS
): Promise<Program[]> {
  const stopped = new Map<number, Program>();
  return within(ms, context, async ({ abortSignal }) => {
    for (;;) {
      const table = await root.ps?.();
      abortSignal?.throwIfAborted();
      const left = table?.filter((row) => row.state !== 'Z' && which(row));
      if (left?.length === 0) return [...stopped.values()];
      for (const row of left ?? []) if (!stopped.has(row.pid)) stopped.set(row.pid, row);
      await Promise.all(
        (left ?? []).map(({ pid }) => root.kill?.(pid, 'SIGKILL').catch(() => undefined))
      );
      await new Promise((resolve) => setTimeout(resolve, ROUND_MS));
    }
  });
}

export const ownedBy = (users: readonly Pick<KernelUser, 'uid'>[]) => {
  const uids = new Set(users.map(({ uid }) => uid));
  return ({ uid }: Program): boolean => uid !== undefined && uids.has(uid);
};

export function leftoverScript(users: readonly Leaving[]): string {
  return [
    topScript(users.map(({ home }) => home)),
    'shopt -s dotglob nullglob',
    `declare -A gone=(${users.map(({ uid }) => `[${uid}]=1`).join(' ')})`,
    'for dir in /tmp /var/tmp /dev/shm; do',
    '  paths=("$dir"/*)',
    '  [ ${#paths[@]} -gt 0 ] || continue',
    '  while IFS= read -r -d "" found; do',
    '    [ -n "${gone[${found%% *}]}" ] && rm -rf -- "${found#* }"',
    '  done < <(stat --printf \'%u %n\\0\' -- "${paths[@]}" 2>/dev/null)',
    'done',
    ...users.flatMap(({ name, home }) => [
      `crontab -r -u ${quote(name)} 2>/dev/null`,
      `rm -rf -- ${quote(`${home}/tmp`)}`,
    ]),
    'exit "$open"',
  ].join('\n');
}

export async function leftBehind(
  root: {
    client: Pick<KernelClient, 'ps' | 'kill'>;
    run(script: string, context: Context): Promise<unknown>;
  },
  users: readonly Leaving[],
  context: Context
): Promise<void> {
  if (!users.length) return;
  await stopPrograms(root.client, ownedBy(users), context);
  await root.run(leftoverScript(users), context);
}
