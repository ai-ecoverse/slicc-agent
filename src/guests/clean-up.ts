import type { Context } from '@earendil-works/chord/context';
import type { KernelClient } from '../kernel/client.ts';
import { quote } from '../kernel/env.ts';
import type { KernelUser } from '../kernel/users.ts';
import { accountNamed } from './account.ts';

export const ROUNDS = 400;
export const ROUND_MS = 25;

type Leaving = Pick<KernelUser, 'name' | 'uid'>;

export type Program = Awaited<ReturnType<NonNullable<KernelClient['ps']>>>[number];

export async function stopPrograms(
  root: Pick<KernelClient, 'ps' | 'kill'>,
  which: (row: Program) => boolean,
  rounds = ROUNDS
): Promise<Program[]> {
  const stopped = new Map<number, Program>();
  for (let round = 0; round < rounds; round++) {
    const table = await root.ps?.();
    const left = table?.filter((row) => row.state !== 'Z' && which(row));
    if (left?.length === 0) return [...stopped.values()];
    for (const row of left ?? []) if (!stopped.has(row.pid)) stopped.set(row.pid, row);
    await Promise.all(
      (left ?? []).map(({ pid }) => root.kill?.(pid, 'SIGKILL').catch(() => undefined))
    );
    await new Promise((resolve) => setTimeout(resolve, ROUND_MS));
  }
  throw new Error("a guest's programs keep running");
}

export const ownedBy = (users: readonly Leaving[]) => {
  const uids = new Set(users.map(({ uid }) => uid));
  return ({ uid }: Program): boolean => uid !== undefined && uids.has(uid);
};

export function leftoverScript(users: readonly Leaving[]): string {
  return [
    'shopt -s dotglob nullglob',
    `declare -A gone=(${users.map(({ uid }) => `[${uid}]=1`).join(' ')})`,
    'for dir in /tmp /var/tmp /dev/shm; do',
    '  paths=("$dir"/*)',
    '  [ ${#paths[@]} -gt 0 ] || continue',
    '  while IFS= read -r -d "" found; do',
    '    [ -n "${gone[${found%% *}]}" ] && rm -rf -- "${found#* }"',
    '  done < <(stat --printf \'%u %n\\0\' -- "${paths[@]}" 2>/dev/null)',
    'done',
    ...users.flatMap(({ name }) => [
      `crontab -r -u ${quote(name)} 2>/dev/null`,
      `rm -rf -- ${quote(`${accountNamed(name).home}/tmp`)}`,
    ]),
    'exit 0',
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
  await stopPrograms(root.client, ownedBy(users));
  await root.run(leftoverScript(users), context);
}
