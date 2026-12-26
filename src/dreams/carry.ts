import type { Context } from '@earendil-works/chord/context';
import { systemTimer } from '../clock.ts';
import { each } from '../guests/compare.ts';
import type { KernelStat } from '../kernel/client.ts';
import { quote } from '../kernel/env.ts';
import type { Bundle } from './kernel.ts';
import { CommandFailed, type Files, type Shell, TimedOut } from './kernel.ts';
import { byParent } from './saved.ts';
import { batched, COPY_SECONDS, packed, parentOf, quoted, rooted } from './script.ts';

const LARGE = 1 << 20;

export type Way = { shell: Shell; ours: Files; reader: Shell; theirs: Files };

export type Fresh = { at: string; dir: string; base: string };

type Found = {
  dirs: [path: string, stat: KernelStat][];
  files: [path: string, stat: KernelStat][];
  others: [path: string, stat: KernelStat][];
  rest: string[];
};

type Who = { uid: number; gids: ReadonlySet<number> };

type Go = () => void;

export const freshIn = (at: string): Fresh => {
  const fresh = `${at}/new-${crypto.randomUUID()}`;
  return { at: fresh, dir: `${fresh}/bundle`, base: `${fresh}/base` };
};

const under = (root: string, paths: readonly string[]) =>
  quoted(paths.map((path) => `${root}${path}`));

async function listed(files: Files, live: string, go: Go): Promise<Found> {
  const found: Found = { dirs: [], files: [], others: [], rest: [] };
  let level = [''];
  while (level.length) {
    const paths: string[] = [];
    const next: string[] = [];
    await each(level, async (dir) => {
      go();
      const names = await files.readdir(`${live}${dir}`).catch((error: Error) => {
        if (!dir) throw error;
        found.rest.push(dir);
        return [];
      });
      for (const name of names) if (!name.startsWith('.')) paths.push(`${dir}/${name}`);
    });
    await each(paths, async (path) => {
      go();
      const stat = await files.lstat(`${live}${path}`).catch(() => undefined);
      if (stat?.isDirectory) {
        found.dirs.push([path, stat]);
        next.push(path);
      } else if (stat?.isFile && stat.size <= LARGE) found.files.push([path, stat]);
      else {
        found.rest.push(path);
        if (stat && !stat.isSymbolicLink) found.others.push([path, stat]);
      }
    });
    level = next;
  }
  return found;
}

const same = (a: KernelStat, b: KernelStat | undefined) =>
  b?.isFile === true && a.size === b.size && Number(a.mtime) === Number(b.mtime) && a.ino === b.ino;

async function readWhole(files: Files, path: string, seen: KernelStat) {
  const bytes = await files.readFile(path).catch(() => undefined);
  const now = bytes && (await files.lstat(path).catch(() => undefined));
  return now && same(seen, now) && bytes?.length === now.size ? bytes : undefined;
}

async function put(files: Files, path: string, bytes: Uint8Array): Promise<void> {
  await files.writeFile(path, bytes);
  if ((await files.lstat(path)).size !== bytes.length)
    throw new Error(`${path} couldn't be written whole`);
}

async function whoIs(way: Way, live: string, context: Context): Promise<Who> {
  const out = await rooted(way.reader, 'id -u; id -G', `${live} couldn't be copied`, context);
  const [uid, gids = ''] = out.split('\n');
  return { uid: Number(uid), gids: new Set(gids.split(' ').map(Number)) };
}

function writable({ uid, gid, mode = 0 }: KernelStat, who: Who): boolean {
  if (uid === who.uid) return (mode & 0o200) !== 0;
  return (mode & (gid !== undefined && who.gids.has(gid) ? 0o020 : 0o002)) !== 0;
}

type Carried = { live: string; owner: string; bundle: Bundle; readonly: boolean };

const joined = (lines: readonly string[]) => packed(lines, '\n');

function restScripts({ live, owner }: Carried, fresh: Fresh, rest: readonly string[]): string[] {
  if (!rest.length) return [];
  const [at, to, base, dir] = [fresh.at, `${fresh.at}/rest`, fresh.base, fresh.dir].map(quote);
  const above = quote(parentOf(fresh.at));
  const copy = [
    'umask 077',
    `cd -- ${quote(live)} || exit`,
    `copy() { local at to=${to}/$1; shift; mkdir -p -- "$to"; cp -RP -- "$@" "$to"/ 2>/dev/null || for at in "$@"; do cp -RP -- "$at" "$to"/ 2>/dev/null || :; done; }`,
  ].join('\n');
  const some = byParent(rest.map((path) => path.slice(1))).flatMap(([dir, paths]) =>
    batched(quoted(paths.map((path) => `./${path}`)), (few) => `copy ${quote(dir)} ${few}`)
  );
  const theirs = (script: string) => `sudo -u ${quote(owner)} -- bash -c ${quote(script)}`;
  return [
    `set -e\nmkdir -- ${to}\nchown -- ${quote(owner)} ${to}\nchmod 711 ${at} ${above}`,
    ...joined(some).map((few) => theirs(`${copy}\n${few}`)),
    [
      'set -e',
      theirs(`chmod -R u+rwX -- ${to}`),
      `chmod 700 ${at} ${above}`,
      `chown -hR -- root:root ${to}`,
      `cd -- ${to}`,
      'shopt -s globstar nullglob',
      'for path in **/.*; do rm -rf -- "$path"; done',
      `cp -RP -- ${to}/. ${base}/`,
      `cp -RP -- ${to}/. ${dir}/`,
      `rm -rf -- ${to}`,
    ].join('\n'),
  ];
}

function modeScripts(
  { bundle, readonly }: Carried,
  { base, dir }: Fresh,
  runs: readonly string[],
  closed: readonly string[]
): string[] {
  const both = (paths: readonly string[], mode: string) =>
    [base, dir].flatMap((root) =>
      batched(under(root, paths), (some) => `chmod -f ${mode} -- ${some} || :`)
    );
  return [
    ...joined(both(runs, 'u+x')),
    [
      'set -e',
      `chmod -R u=rwX,go= -- ${quote(base)} & other=$!`,
      `chmod -R u=rwX,g=rX,o= -- ${quote(dir)}`,
      `chown -hR -- ${quote(`${bundle.user}:${bundle.user}`)} ${quote(dir)}`,
      'wait "$other"',
    ].join('\n'),
    ...joined(
      readonly
        ? [base, dir].map(
            (root) =>
              `shopt -s nullglob; set -- ${quote(root)}/*; [ $# = 0 ] || chmod -R a-w -- "$@"`
          )
        : both(closed, 'a-w')
    ),
  ];
}

export async function carried(
  way: Way,
  job: Carried,
  fresh: Fresh,
  context: Context
): Promise<void> {
  const { live } = job;
  const failed = `${live} couldn't be copied`;
  const until = Date.now() + COPY_SECONDS * 1000;
  let stopped: Error | undefined;
  const go = () => {
    if (stopped) throw stopped;
    context.abortSignal?.throwIfAborted();
  };
  const all = async (scripts: readonly string[]) => {
    for (const script of scripts) {
      go();
      const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
      await rooted(way.shell, script, failed, context, seconds);
    }
  };
  const work = async () => {
    const [found, who] = await Promise.all([
      listed(way.theirs, live, go),
      whoIs(way, live, context),
    ]);
    for (const root of [fresh.base, fresh.dir])
      for (const [path] of found.dirs) await way.ours.mkdir(`${root}${path}`);
    await each(found.files, async ([path, seen]) => {
      go();
      const bytes = await readWhole(way.theirs, `${live}${path}`, seen);
      go();
      if (!bytes) found.rest.push(path);
      else for (const root of [fresh.base, fresh.dir]) await put(way.ours, `${root}${path}`, bytes);
    });
    const runs = found.files.filter(([, { mode = 0 }]) => mode & 0o100);
    const closed = [...found.dirs, ...found.files, ...found.others].filter(
      ([, stat]) => !writable(stat, who)
    );
    await all(restScripts(job, fresh, found.rest));
    const [run, shut] = [runs, closed].map((some) => some.map(([path]) => path));
    await all(modeScripts(job, fresh, run as string[], shut as string[]));
  };
  let cancel = () => undefined as void;
  const late = new Promise<never>((_, reject) => {
    cancel = systemTimer(
      () => reject(new TimedOut(failed, 'it took too long')),
      COPY_SECONDS * 1000
    );
  });
  try {
    await Promise.race([work(), late]);
  } catch (error) {
    stopped = error as Error;
    throw error instanceof CommandFailed ? error : new CommandFailed(failed, stopped.message);
  } finally {
    cancel();
  }
}
