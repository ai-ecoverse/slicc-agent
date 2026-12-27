import type { Context } from '@earendil-works/chord/context';
import { systemTimer } from '../clock.ts';
import { each } from '../guests/compare.ts';
import type { KernelStat } from '../kernel/client.ts';
import { quote } from '../kernel/env.ts';
import type { Bundle } from './kernel.ts';
import { CommandFailed, type Files, type Shell, TimedOut } from './kernel.ts';
import { byParent } from './saved.ts';
import { batched, COPY_SECONDS, packed, quoted, rooted } from './script.ts';
import type { Step, Watch } from './watch.ts';

const LARGE = 1 << 20;

export type Way = { shell: Shell; ours: Files; reader: Shell; theirs: Files };

export type Fresh = { at: string; dir: string; base: string };

type Entry = [path: string, stat: KernelStat];

type Found = { dirs: Entry[]; files: Entry[]; rest: string[] };

type Who = { uid: number; gids: ReadonlySet<number> };

type Go = () => void;

export const freshIn = (at: string): Fresh => {
  const fresh = `${at}/new-${crypto.randomUUID()}`;
  return { at: fresh, dir: `${fresh}/bundle`, base: `${fresh}/base` };
};

const under = (root: string, paths: readonly string[]) =>
  quoted(paths.map((path) => `${root}${path}`));

async function listed(files: Files, live: string, go: Go): Promise<Found> {
  const found: Found = { dirs: [], files: [], rest: [] };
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
      else found.rest.push(path);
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

const pathsOf = (entries: readonly Entry[]) => entries.map(([path]) => path);

function bothScripts({ base, dir }: Fresh, command: string, entries: readonly Entry[]): string[] {
  const lines = [base, dir].flatMap((root) =>
    batched(under(root, pathsOf(entries)), (some) => `${command} -- ${some}`)
  );
  return joined(lines).map((some) => `set -e\numask 077\n${some}`);
}

function restScripts({ live, owner }: Carried, fresh: Fresh, rest: readonly string[]): string[] {
  if (!rest.length) return [];
  const [at, to, base, dir] = [fresh.at, `${fresh.at}/rest`, fresh.base, fresh.dir].map(quote);
  const copy = [
    'umask 077',
    `live=${quote(live)}`,
    `copy() { local at=$live\${1:+/$1} to=${to}/$1; shift; cd -- "$at" 2>/dev/null || return 0; while [ "$at" != "$live" ]; do [ ! -L "$at" ] || return 0; at=\${at%/*}; done; mkdir -p -- "$to"; cp -RP -- "$@" "$to"/ 2>/dev/null || for at in "$@"; do cp -RP -- "$at" "$to"/ 2>/dev/null || :; done; }`,
  ].join('\n');
  const some = byParent(rest.map((path) => path.slice(1))).flatMap(([dir, paths]) =>
    batched(
      quoted(paths.map((path) => `./${path.slice(dir ? dir.length + 1 : 0)}`)),
      (few) => `copy ${quote(dir)} ${few}`
    )
  );
  const theirs = (script: string) => `sudo -u ${quote(owner)} -- bash -c ${quote(script)}`;
  return [
    `set -e\numask 077\nmkdir -- ${to}\nchown -- ${quote(owner)} ${to}\nchmod 711 ${at}`,
    ...joined(some).map((few) => theirs(`${copy}\n${few}`)),
    [
      'set -e',
      theirs(
        [
          `cd -- ${to} || exit`,
          'shopt -s globstar nullglob',
          'chmod -R u+rwX -- .',
          'for path in **/.*; do rm -rf -- "$path"; done',
          `for path in **/*; do [ -L "$path" ] || [ -w ${quote(live)}/"$path" ] || chmod -f a-w -- "$path" || :; done`,
        ].join('\n')
      ),
      `chmod 700 ${at}`,
      `chown -hR -- root:root ${to}`,
      `cp -RP -- ${to}/. ${base}/`,
      `cp -RP -- ${to}/. ${dir}/`,
      `rm -rf -- ${to}`,
    ].join('\n'),
  ];
}

function closeScript({ user }: Bundle, fresh: Fresh): string {
  const [base, dir] = [fresh.base, fresh.dir].map(quote);
  return [
    'set -e',
    `chmod -R go= -- ${base} & other=$!`,
    `chmod -R g=rX,o= -- ${dir}`,
    `chown -hR -- ${quote(`${user}:${user}`)} ${dir}`,
    'wait "$other"',
  ].join('\n');
}

export async function carried(
  way: Way,
  job: Carried,
  fresh: Fresh,
  context: Context,
  watch?: Watch
): Promise<void> {
  const { live } = job;
  const failed = `${live} couldn't be copied`;
  const until = Date.now() + COPY_SECONDS * 1000;
  let stopped: Error | undefined;
  const go = () => {
    if (stopped) throw stopped;
    context.abortSignal?.throwIfAborted();
  };
  const step = (name: Step) => {
    go();
    watch?.step(name);
  };
  const all = async (scripts: readonly string[]) => {
    for (const script of scripts) {
      go();
      const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
      await rooted(way.shell, script, failed, context, seconds);
    }
  };
  const work = async () => {
    step('notes');
    const [found, who] = await Promise.all([
      listed(way.theirs, live, go),
      whoIs(way, live, context),
    ]);
    watch?.files(found.files.length + found.rest.length);
    await all(bothScripts(fresh, 'mkdir', found.dirs));
    const written: Entry[] = [];
    await each(found.files, async ([path, seen]) => {
      go();
      const bytes = await readWhole(way.theirs, `${live}${path}`, seen);
      go();
      if (!bytes) {
        found.rest.push(path);
        return;
      }
      for (const root of [fresh.base, fresh.dir]) await put(way.ours, `${root}${path}`, bytes);
      written.push([path, seen]);
    });
    const shut = ([, stat]: Entry) => job.readonly || !writable(stat, who);
    const runs = ([, { mode = 0 }]: Entry) => (mode & 0o100) !== 0;
    step('modes');
    await all([
      ...bothScripts(fresh, 'chmod u+x', written.filter(runs)),
      ...bothScripts(fresh, 'chmod a-w', written.filter(shut)),
    ]);
    step('notes');
    await all(restScripts(job, fresh, found.rest));
    step('modes');
    await all([
      closeScript(job.bundle, fresh),
      ...bothScripts(fresh, 'chmod a-w', found.dirs.filter(shut)),
    ]);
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
    watch?.step();
  }
}
