import { sleep } from '../clock.ts';
import type { KernelClient } from '../kernel/client.ts';
import { tagsOf } from '../kernel/sightings.ts';

export type RunKernel = Pick<KernelClient, 'fs' | 'spawn' | 'ps' | 'kill' | 'sudoRun' | 'trace'>;

export type Exit = { status?: number; signal?: string };

export const RUN_TAG = 'sudo-run:';
export const RUNS_DIR = '.slicc/sudo-runs';
export const GRACE_MS = 1000;

export const runTag = (id: string): string => `${RUN_TAG}${id}`;

type Row = NonNullable<Awaited<ReturnType<NonNullable<RunKernel['ps']>>>>[number];

async function passwdOf(kernel: RunKernel, user: string): Promise<string[] | undefined> {
  const passwd = await kernel.fs.readText('/etc/passwd').catch(() => '');
  return passwd
    .split('\n')
    .find((entry) => entry.startsWith(`${user}:`))
    ?.split(':');
}

function homeOf(home: string | undefined, user: string): string {
  if (home) return home.replace(/\/+$/, '') || '/';
  return user === 'root' ? '/root' : `/home/${user}`;
}

export async function uidOf(kernel: RunKernel, user: string): Promise<number | undefined> {
  const uid = Number((await passwdOf(kernel, user))?.[2] ?? (user === 'root' ? 0 : NaN));
  return Number.isInteger(uid) ? uid : undefined;
}

const DEFAULT_PASSWD =
  'root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n';

const isId = (text: string | undefined) => text !== undefined && /^\d+$/.test(text);

export type Owner = { user: string; uid?: number };

async function ownerOf(kernel: RunKernel, owner: Owner) {
  const passwd = await kernel.fs.readText('/etc/passwd').catch((error: unknown) => {
    if ((error as { code?: unknown })?.code === 'ENOENT') return DEFAULT_PASSWD;
    throw error;
  });
  const row = passwd
    .split('\n')
    .map((line) => line.split(':'))
    .find(([name, , uid, gid]) => !!name && isId(uid) && isId(gid) && name === owner.user);
  const uid = Number(row?.[2]);
  return row && uid === owner.uid ? { uid, home: homeOf(row[5], owner.user) } : null;
}

export function aborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function asUser(kernel: RunKernel, argv: string[], user: number, signal?: AbortSignal) {
  const made = await kernel.spawn(argv, { user, cwd: '/' });
  return Promise.race([made.exited, aborted(signal)]);
}

export async function outputOf(kernel: RunKernel, owner: Owner, id: string, signal?: AbortSignal) {
  const found = await ownerOf(kernel, owner);
  if (!found) throw new Error(`${owner.user} is no longer the user that asked`);
  const dir = `${found.home === '/' ? '' : found.home}/${RUNS_DIR}`;
  const code = await asUser(kernel, ['mkdir', '-p', dir], found.uid, signal);
  if (code !== 0) throw new Error(`can't create ${dir} as ${owner.user}`);
  return { stdout: `${dir}/${id}.out`, stderr: `${dir}/${id}.err` };
}

export async function blockOutput(
  kernel: RunKernel,
  owner: Owner,
  { stdout, stderr }: { stdout?: string; stderr?: string },
  signal?: AbortSignal
): Promise<boolean> {
  const failure = (path = '') =>
    kernel.fs.realpath(path).then(
      () => undefined,
      (error: unknown) => (error as { code?: unknown })?.code
    );
  try {
    const found = await ownerOf(kernel, owner);
    const argv = ['ln', '-sT', '--', stdout as string, stdout as string];
    if (found) await asUser(kernel, argv, found.uid, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return (await failure(stdout)) === 'ELOOP' && (await failure(stderr)) === 'ENOENT';
}

export async function removeOutput(kernel: RunKernel, owner: Owner, paths: string[]) {
  try {
    const found = await ownerOf(kernel, owner);
    return !found || (await asUser(kernel, ['rm', '-f', '--', ...paths], found.uid)) === 0;
  } catch {
    return false;
  }
}

export async function outputSize(kernel: RunKernel, paths: string[]): Promise<number> {
  const sizes = await Promise.all(
    paths.map((path) =>
      kernel.fs
        .lstat(path)
        .then((stat) => (stat.isFile ? stat.size : 0))
        .catch(() => 0)
    )
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

export type Watcher = { waitFor(pid: number): Promise<Exit>; close(): void };

export async function watchExits(kernel: RunKernel, tag: string): Promise<Watcher> {
  const exits = new Map<number, Exit>();
  const waiting = new Map<number, (exit: Exit) => void>();
  const subscription = await kernel
    .trace?.(tag, ({ events }) => {
      for (const event of events) {
        if (event.type !== 'exit') continue;
        const exit = { status: event.status, ...(event.signal ? { signal: event.signal } : {}) };
        exits.set(event.pid, exit);
        waiting.get(event.pid)?.(exit);
      }
    })
    .catch(() => undefined);
  return {
    waitFor: (pid) =>
      new Promise((resolve) => {
        const known = exits.get(pid);
        if (known) resolve(known);
        else waiting.set(pid, resolve);
      }),
    close: () => subscription?.close(),
  };
}

export { sleep };

async function alive(kernel: RunKernel, pid: number): Promise<boolean> {
  const rows = await kernel.ps?.().catch(() => undefined);
  return !rows || rows.some((row) => row.pid === pid && row.state !== 'Z');
}

export async function gone(kernel: RunKernel, pid: number, ms: number, signal: AbortSignal) {
  while (await alive(kernel, pid)) await sleep(ms, signal);
  await sleep(GRACE_MS, signal);
  return {} as Exit;
}

export async function tagged(kernel: RunKernel, tag: string): Promise<Row[] | null> {
  const rows = await kernel.ps?.().catch(() => undefined);
  if (!rows) return null;
  return rows
    .filter((row) => row.state !== 'Z' && tagsOf(row).includes(tag))
    .sort((a, b) => a.pid - b.pid);
}

export type Signalled = 'sent' | 'none' | 'unknown';

export async function signalTree(
  kernel: RunKernel,
  tag: string,
  killMs: number
): Promise<Signalled> {
  const rows = await tagged(kernel, tag);
  if (!rows) return 'unknown';
  if (!rows.length) return 'none';
  const send = (list: Row[], signal: string) =>
    Promise.all(list.map((row) => kernel.kill?.(row.pid, signal).catch(() => undefined)));
  await send(rows, 'SIGTERM');
  setTimeout(() => {
    void tagged(kernel, tag).then((left) => (left ? send(left, 'SIGKILL') : undefined));
  }, killMs);
  return 'sent';
}

export async function adoptable(kernel: RunKernel, tag: string, target: string) {
  const uid = await uidOf(kernel, target);
  const rows = (await tagged(kernel, tag)) ?? [];
  const main = rows.find((row) => row.pid === row.pgid && row.pid === (row.sid ?? row.pid));
  if (!main) return { left: rows.map((row) => row.pid) };
  return { lead: uid !== undefined && main.uid === uid ? main : undefined, left: [] };
}
