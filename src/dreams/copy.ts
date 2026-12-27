import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { carried, type Fresh, freshIn } from './carry.ts';
import { type Bundle, run, type Shell, TimedOut } from './kernel.ts';
import { COPIES } from './saved.ts';
import { COPY_SECONDS, claim, parentOf, rooted } from './script.ts';
import { LARGE_DAYS } from './settings.ts';
import type { Watch } from './watch.ts';

export const MOUNTED = new Set(['fsa', 'hostfs']);
const WITHOUT_FILES = new Set(['nomedium', 'pending', 'failed']);

export type From = { live: string; source: string; owner: string };

type Places = { dir: string; base: string; ready: string };

export type Copy = Omit<From, 'owner'> & { owner?: string } & Places;

export type Mount = { type: string; source: string; empty: boolean; readonly: boolean };

export function mountsIn(mounts: string): (Mount & { point: string })[] {
  return mounts.split('\n').flatMap((line) => {
    const [source = '', raw = '', type, options = ''] = line.split(' ');
    if (!type) return [];
    const point = raw.replace(/\\([0-7]{3})/g, (_match, code: string) =>
      String.fromCharCode(Number.parseInt(code, 8))
    );
    return [
      {
        point,
        type,
        source,
        empty: options.split(',').some((one) => WITHOUT_FILES.has(one)),
        readonly: options.split(',').includes('ro'),
      },
    ];
  });
}

export function mountOf(path: string, mounts: string): Mount | null {
  let found: { point: string; mount: Mount } | undefined;
  for (const { point, ...mount } of mountsIn(mounts)) {
    const inside = path === point || path.startsWith(point === '/' ? '/' : `${point}/`);
    if (inside && point.length >= (found?.point.length ?? 0)) found = { point, mount };
  }
  return found && MOUNTED.has(found.mount.type) ? found.mount : null;
}

export async function mounted(shell: Shell, root: string, context: Context): Promise<Mount | null> {
  const read = await run(shell, 'cat /proc/mounts', context);
  if (read.code !== 0) throw new Error(`the mounts can't be read: ${read.err.trim()}`);
  return mountOf(root, read.out);
}

export function placesOf(key: string): Places {
  const at = `${COPIES}/${key}`;
  return { dir: `${at}/bundle`, base: `${at}/base`, ready: `${at}/ready` };
}

export const copyOf = (bundle: Bundle, from: From): From & Places => ({
  ...from,
  ...placesOf(bundle.key),
});

export const lockOf = (copy: Pick<Copy, 'dir'>) => `${parentOf(copy.dir)}.pid`;

export const resultAt = (copy: Pick<Copy, 'dir'>) => `${parentOf(copy.dir)}.result`;

export const waitedFor = (lock: string) => [
  `lock=${quote(lock)}`,
  'for ((tries = 0; ; tries++)); do',
  '  [ "$tries" -lt 900 ] || { echo "an earlier dream is still at it" >&2; exit 1; }',
  '  [ -e "$lock" ] || break',
  '  if other=$(cat -- "$lock" 2>/dev/null); then',
  '    [ -n "$other" ] && [ "$other" != $$ ] && [ -r "/proc/$other/cmdline" ] || break',
  '    ! line=$(tr "\\0" " " < "/proc/$other/cmdline" 2>/dev/null) || [[ "$line" == *"$lock"* ]] || break',
  '  fi',
  '  sleep 0.1',
  'done',
];

const waited = (copy: Pick<Copy, 'dir'>) => waitedFor(lockOf(copy));

const dropped = (copy: Pick<Copy, 'dir' | 'ready'>) =>
  `rm -f -- ${quote(copy.ready)} && rm -rf -- ${quote(parentOf(copy.dir))}`;

const AT_ONCE = 500;

const FILL =
  'fill() { local at half=$(($# / 2)); if cp -R -- "$@" "$base"/ 2>/dev/null || [ $# = 1 ]; then return; fi; for at in "${@/#/"$base/"}"; do if [ -d "$at" ] && [ ! -L "$at" ]; then chmod -Rf u+rwX -- "$at" || :; fi; done; rm -rf -- "${@/#/"$base/"}"; fill "${@:1:half}"; fill "${@:half+1}"; }';

function fillScript(copy: From & Places): string {
  const [live, base, at] = [copy.live, copy.base, parentOf(copy.base)].map(quote);
  const script = [
    'set -e',
    'shopt -s globstar nullglob',
    'umask 077',
    `cd -- ${live}`,
    `base=${base}`,
    FILL,
    `all=(*); for ((at = 0; at < \${#all[@]}; at += ${AT_ONCE})); do fill "\${all[@]:at:${AT_ONCE}}"; done`,
    `chmod -R u+rwX -- ${base}`,
    `for path in **/*; do [ -w "$path" ] || [ -L "$path" ] || chmod -f a-w -- ${base}/"$path" || :; done`,
    `cd -- ${base}`,
    'for path in **/.*; do rm -rf -- "$path"; done',
  ];
  return [
    `chown -- ${quote(copy.owner)} ${base} && chmod 711 ${at}`,
    `sudo -u ${quote(copy.owner)} -- bash -c ${quote(script.join('\n'))}`,
    `chmod 700 ${at} && chown -hR -- root:root ${base}`,
  ].join('\n');
}

const locked = (copy: From & Places) => [
  'set -e',
  'shopt -s dotglob nullglob',
  ...waited(copy),
  `(umask 022 && mkdir -p -- ${quote(COPIES)})`,
  claim('"$lock"'),
];

function emptied(bundle: Bundle, copy: From & Places): string[] {
  const [live, user] = [copy.live, bundle.user].map(quote);
  return [
    ...locked(copy),
    `[ "$(stat -c %G -- ${live})" != ${user} ] || chown -hR --from=:${user} -- ":$(id -gn -- ${quote(copy.owner)})" ${live}`,
    `rm -f -- ${quote(resultAt(copy))}`,
    dropped(copy),
    'umask 077',
  ];
}

function opened(bundle: Bundle, copy: Places): string[] {
  const at = quote(parentOf(copy.dir));
  return [`: > ${quote(copy.ready)}`, `chgrp -- ${quote(bundle.user)} ${at}`, `chmod 710 ${at}`];
}

const beginScript = (bundle: Bundle, copy: From & Places, fresh: Fresh): string =>
  [
    ...emptied(bundle, copy),
    `mkdir -- ${[parentOf(copy.dir), fresh.at, fresh.dir, fresh.base].map(quote).join(' ')}`,
    `chmod 711 ${quote(parentOf(copy.dir))}`,
  ].join('\n');

const endScript = (bundle: Bundle, copy: From & Places, fresh: Fresh): string =>
  [
    ...locked(copy),
    'umask 077',
    `mv -T -- ${quote(fresh.dir)} ${quote(copy.dir)}`,
    `mv -T -- ${quote(fresh.base)} ${quote(copy.base)}`,
    `rmdir -- ${quote(fresh.at)}`,
    ...opened(bundle, copy),
  ].join('\n');

export function copyScript(bundle: Bundle, copy: From & Places): string {
  const [dir, base, at] = [copy.dir, copy.base, parentOf(copy.dir)].map(quote);
  return [
    ...emptied(bundle, copy),
    `mkdir -- ${at} ${dir} ${base}`,
    fillScript(copy),
    `cp -R -- ${base}/. ${dir}/`,
    `chmod -R g+rX,g-w,o-rwx -- ${dir}`,
    `chown -hR -- ${quote(`${bundle.user}:${bundle.user}`)} ${dir}`,
    ...opened(bundle, copy),
  ].join('\n');
}

export function sealScript(copy: Copy): string {
  const [at, dir] = [parentOf(copy.dir), copy.dir].map(quote);
  return [
    'set -e',
    ...waited(copy),
    `[ -e ${quote(copy.ready)} ] || { echo "its copy is gone" >&2; exit 1; }`,
    `chmod 700 ${at}`,
    `chown -hR -- root:root ${at}`,
    copy.owner
      ? `chmod -R u+rwX -- ${dir} && chown -hR -- ${quote(copy.owner)} ${dir} && chmod 711 ${at}`
      : '',
  ].join('\n');
}

export async function isThere(
  shell: Shell,
  { live, source }: Pick<Copy, 'live' | 'source'>,
  context: Context
): Promise<boolean> {
  const mount = await mounted(shell, live, context);
  return source ? mount !== null && !mount.empty : mount === null;
}

export async function isOpen(
  shell: Shell,
  { live, source }: Pick<Copy, 'live' | 'source'>,
  context: Context
): Promise<boolean> {
  const mount = await mounted(shell, live, context);
  return source ? mount !== null && !mount.empty && mount.source === source : mount === null;
}

const COUNT_SECONDS = 180;

const COUNT =
  'shopt -s globstar nullglob; all=(**/*) dirs=(**/); echo $((${#all[@]} - ${#dirs[@]}))';

export class TooLarge extends Error {
  readonly code = 'too large';
  readonly files: number | null;
  readonly copied: boolean;

  constructor(live: string, files: number | null, copied: boolean) {
    const [counted, fewer] =
      files === null
        ? [`Counting its files takes longer than ${COUNT_SECONDS / 60} minutes too.`, '']
        : [`It has ${files} files.`, 'when it has clearly fewer files, '];
    super(
      `copying ${live} takes longer than ${COPY_SECONDS / 60} minutes, so SLICC gave up. ${counted} If the link isn't just slow today, list a smaller folder in dream.bundles. SLICC tries this one again ${fewer}after ${LARGE_DAYS} days, or when you run memory dream`
    );
    this.files = files;
    this.copied = copied;
  }
}

export async function filesIn(
  shell: Shell,
  live: string,
  context: Context
): Promise<number | null> {
  const script = `cd -- ${quote(live)} && ${COUNT}`;
  try {
    return Number(
      await rooted(shell, script, `${live} couldn't be counted`, context, COUNT_SECONDS)
    );
  } catch (error) {
    if (error instanceof TimedOut) return null;
    throw error;
  }
}

async function copied(
  shell: Shell,
  bundle: Bundle,
  copy: From & Places,
  context: Context,
  reader: Shell | undefined,
  watch: Watch | undefined
): Promise<void> {
  const failed = `${copy.live} couldn't be copied`;
  if (!shell.files || !reader?.files) {
    watch?.step('copy');
    await rooted(shell, copyScript(bundle, copy), failed, context).finally(() => watch?.step());
    return;
  }
  const { live, owner } = copy;
  const way = { shell, ours: shell.files, reader, theirs: reader.files };
  const fresh = freshIn(parentOf(copy.dir));
  const readonly = (await mounted(shell, live, context))?.readonly === true;
  await rooted(shell, beginScript(bundle, copy, fresh), failed, context);
  await carried(way, { live, owner, bundle, readonly }, fresh, context, watch);
  await rooted(shell, endScript(bundle, copy, fresh), failed, context);
}

export async function makeCopy(
  shell: Shell,
  bundle: Bundle,
  from: From,
  context: Context,
  reader?: Shell,
  watch?: Watch
): Promise<Copy> {
  const copy = copyOf(bundle, from);
  try {
    await copied(shell, bundle, copy, context, reader, watch);
  } catch (error) {
    if (!(error instanceof TimedOut)) throw error;
    throw new TooLarge(from.live, await filesIn(shell, from.live, context), true);
  }
  return copy;
}

export async function removeCopy(
  shell: Shell,
  copy: Pick<Copy, 'dir' | 'ready'>,
  context: Context
): Promise<void> {
  const script = [...waited(copy), `${dropped(copy)}; rm -f -- ${quote(lockOf(copy))}`];
  await run(shell, script.join('\n'), context);
}
