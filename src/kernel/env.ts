import type { Context } from '@earendil-works/chord/context';
import {
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type ExecutionError,
  err,
  type FileChange,
  FileError,
  type FileInfo,
  type FileWatcher,
  ok,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchTarget,
} from '@earendil-works/pi-durable/env';
import { mimeOf } from '../images/index.ts';
import type { Scrub } from '../secrets/scrub.ts';
import type { Activity } from './activity.ts';
import type { KernelClient, KernelProcess } from './client.ts';
import { type ExecHooks, execute, TMP } from './exec.ts';
import { attempt, info, KernelDirReader, SnapshotLines, SnapshotReader } from './files.ts';
import type { ProcessGroups } from './groups.ts';
import type { Jobs } from './jobs.ts';
import { dirname, normalize, resolve } from './paths.ts';
import {
  DEEP_RESCAN_MS,
  hearsPeers,
  nativeWatch,
  type PathsChange,
  type PolledWatcher,
  type PollOptions,
  type PollTiming,
  pollWatch,
  RESCAN_BACKOFF,
  RESCAN_MS,
} from './watch.ts';

export type Writing = (
  path: string,
  bytes: Uint8Array,
  write: () => Promise<void>,
  context: Context
) => Promise<void>;

export interface KernelEnvOptions {
  cwd: string;
  id?: string;
  tmp?: string;
  watch?: PollOptions;
  activity?: Activity;
  groups?: ProcessGroups;
  jobs?: Jobs;
  owner?: number;
  exports?: Readonly<Record<string, string>>;
  scrub?: Scrub;
  spawn?: (argv: readonly string[]) => readonly string[];
  tag?: (context: Context) => Promise<string | undefined>;
  writing?: Writing;
  abandonOnAbort?: boolean;
  instructions?: string;
  apart?: boolean;
}

export const STREAMED_READ = 8 * 1024 * 1024;
export const READ_CHUNK = 1024 * 1024;

export const abandonOf = (
  options: { abandonOnAbort?: boolean } = {}
): Pick<KernelEnvOptions, 'abandonOnAbort'> =>
  options.abandonOnAbort ? { abandonOnAbort: true } : {};

export async function scrubbedFile(scrub: Scrub, bytes: Uint8Array): Promise<Uint8Array> {
  if (mimeOf(bytes)) return bytes;
  if (bytes.length <= STREAMED_READ) return (await scrub.texts([bytes]))[0] as Uint8Array;
  const stream = scrub.stream();
  const parts: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += READ_CHUNK)
    parts.push(await stream.push(bytes.subarray(at, at + READ_CHUNK)));
  parts.push(await stream.end());
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}

export function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function prefixed(
  command: string,
  exports: Readonly<Record<string, string>> | undefined
): string {
  const names = Object.keys(exports ?? {}).filter((name) => /^[A-Z_][A-Z0-9_]*$/.test(name));
  if (!names.length) return command;
  return `export ${names.map((name) => `${name}=${quote((exports as Record<string, string>)[name] as string)}`).join(' ')}; ${command}`;
}

type FileResult<T> = Promise<Result<T, FileError>>;

export class SliccKernelEnv implements ExecutionEnv {
  readonly id: string;
  readonly tmp: string;
  readonly instructions: string | undefined;
  cwd: string;
  readonly #client: KernelClient;
  readonly #watchers = new Set<FileWatcher>();
  readonly #poll: PollOptions;
  readonly #activity: Activity | undefined;
  readonly #groups: ProcessGroups | undefined;
  readonly #jobs: Jobs | undefined;
  readonly #owner: number | undefined;
  readonly #apart: boolean;
  readonly #exports: Readonly<Record<string, string>> | undefined;
  readonly #hooks: ExecHooks;
  readonly #scrub: Scrub | undefined;
  readonly #writing: Writing;

  constructor(client: KernelClient, options: KernelEnvOptions) {
    this.#client = client;
    this.cwd = options.cwd;
    this.id = options.id ?? 'slicc-kernel';
    this.tmp = options.tmp ?? TMP;
    this.instructions = options.instructions;
    this.#apart = options.apart === true;
    this.#poll = options.watch ?? {};
    this.#activity = options.activity;
    this.#groups = options.groups;
    this.#jobs = options.jobs;
    this.#owner = options.owner;
    this.#exports = options.exports;
    this.#scrub = options.scrub;
    this.#writing = options.writing ?? ((_path, _bytes, write) => write());
    const scrub = options.scrub;
    const abandon =
      options.abandonOnAbort === true ||
      (globalThis as { sliccAbandonOnAbort?: boolean }).sliccAbandonOnAbort === true;
    const hooks: ExecHooks = {
      ...(scrub ? { scrub: () => scrub.stream() } : {}),
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(options.tag ? { tag: options.tag } : {}),
      ...(options.tmp ? { tmp: options.tmp } : {}),
    };
    if (abandon) hooks.abandonOnAbort = true;
    this.#hooks = hooks;
  }

  #path(path: string): string {
    return resolve(this.cwd, path);
  }

  #written(path: string): string {
    const resolved = this.#path(path);
    this.#activity?.wrote(resolved);
    return resolved;
  }

  get #fs() {
    return this.#client.fs;
  }

  get files(): KernelClient['fs'] {
    return this.#client.fs;
  }

  async absolutePath(path: string): FileResult<string> {
    return ok(this.#path(path));
  }

  async joinPath(parts: string[]): FileResult<string> {
    return ok(normalize(parts.join('/')));
  }

  readTextFile(path: string, context: Context): FileResult<string> {
    const resolved = this.#path(path);
    return attempt(context, resolved, () => this.#fs.readText(resolved));
  }

  readBinaryFile(path: string, context: Context): FileResult<Uint8Array> {
    const resolved = this.#path(path);
    return attempt(context, resolved, () => this.#fs.readFile(resolved));
  }

  async openTextLineReader(path: string, context: Context): FileResult<TextLineReader> {
    const text = await this.readTextFile(path, context);
    return text.ok ? ok(new SnapshotLines(text.value)) : text;
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context
  ): FileResult<string[]> {
    if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const reader = new SnapshotLines(text.value);
    const lines: string[] = [];
    for (
      let line = await reader.readLine();
      line.ok && line.value;
      line = await reader.readLine()
    ) {
      if (options?.maxLines !== undefined && lines.length >= options.maxLines) break;
      lines.push(line.value.text);
    }
    return ok(lines);
  }

  openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context
  ): FileResult<BinaryReader> {
    const resolved = this.#path(path);
    return attempt(context, resolved, async () => {
      if (options?.noFollow && (await this.#fs.lstat(resolved)).isSymbolicLink) {
        throw new FileError('invalid', 'Refusing to follow a symbolic link', resolved);
      }
      const stat = await this.#fs.stat(resolved);
      if (stat.isDirectory) throw new FileError('is_directory', 'Is a directory', resolved);
      if (!stat.isFile) throw new FileError('invalid', 'Not a regular file', resolved);
      const bytes = await this.#fs.readFile(resolved);
      if (!this.#scrub) return new SnapshotReader(bytes, info(resolved, stat));
      const shown = await scrubbedFile(this.#scrub, bytes);
      return new SnapshotReader(shown, { ...info(resolved, stat), size: shown.length });
    });
  }

  writeFile(path: string, content: string | Uint8Array, context: Context): FileResult<void> {
    const resolved = this.#written(path);
    return attempt(context, resolved, async () => {
      await this.#fs.mkdir(dirname(resolved));
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      const write = () => this.#fs.writeFile(resolved, content);
      await this.#writing(resolved, bytes, write, context);
    });
  }

  appendFile(path: string, content: string | Uint8Array, context: Context): FileResult<void> {
    const resolved = this.#written(path);
    return attempt(context, resolved, async () => {
      const before = (await this.#fs.exists(resolved))
        ? await this.#fs.readFile(resolved)
        : new Uint8Array();
      const added = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      const all = new Uint8Array(before.length + added.length);
      all.set(before);
      all.set(added, before.length);
      await this.#fs.mkdir(dirname(resolved));
      const write = () => this.#fs.writeFile(resolved, all);
      await this.#writing(resolved, all, write, context);
    });
  }

  truncateFile(path: string, size: number, context: Context): FileResult<void> {
    const resolved = this.#written(path);
    if (!Number.isSafeInteger(size) || size < 0) {
      return Promise.resolve(
        err(new FileError('invalid', 'File size must be a non-negative integer', resolved))
      );
    }
    return attempt(context, resolved, async () => {
      const before = await this.#fs.readFile(resolved);
      const after = new Uint8Array(size);
      after.set(before.subarray(0, size));
      await this.#fs.writeFile(resolved, after);
    });
  }

  flushFile(path: string, context: Context): FileResult<void> {
    const resolved = this.#path(path);
    return attempt(context, resolved, async () => {
      if ((await this.#fs.stat(resolved)).isDirectory)
        throw Object.assign(new Error('Is a directory'), { code: 'EISDIR' });
    });
  }

  flushDir(path: string, context: Context): FileResult<void> {
    const resolved = this.#path(path);
    return attempt(context, resolved, async () => {
      if (!(await this.#fs.stat(resolved)).isDirectory)
        throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' });
    });
  }

  renameFile(sourcePath: string, destinationPath: string, context: Context): FileResult<void> {
    const source = this.#written(sourcePath);
    return attempt(context, source, () => this.#fs.rename(source, this.#written(destinationPath)));
  }

  fileInfo(path: string, context: Context): FileResult<FileInfo> {
    const resolved = this.#path(path);
    return attempt(context, resolved, async () => info(resolved, await this.#fs.lstat(resolved)));
  }

  async listDir(path: string, context: Context): FileResult<FileInfo[]> {
    const reader = await this.openDirReader(path, context);
    if (!reader.ok) return reader;
    return ok(await (reader.value as KernelDirReader).rest());
  }

  openDirReader(path: string, context: Context): FileResult<DirReader> {
    const resolved = this.#path(path);
    return attempt(context, resolved, async () => {
      if (!(await this.#fs.stat(resolved)).isDirectory) {
        throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' });
      }
      return new KernelDirReader(this.#fs, resolved, await this.#fs.readdir(resolved));
    });
  }

  watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context
  ): FileResult<FileWatcher> {
    return attempt(context, this.cwd, async () => {
      let absorb: (paths: readonly string[]) => void = () => undefined;
      const reported = (change: FileChange) => {
        if (change.kind === 'paths') absorb(change.paths);
        onChange(change);
      };
      const native =
        this.#poll.mode === 'polling'
          ? undefined
          : await nativeWatch(this.#fs, this.cwd, targets, reported);
      const rescanned = (change: PathsChange) => {
        native?.recheck(change.paths);
        onChange(change);
      };
      const poll = (group: readonly WatchTarget[], timing: PollTiming) =>
        pollWatch(this.#fs, this.cwd, group, rescanned, timing);
      const polled: PolledWatcher[] = [];
      const timing = (intervalMs: number | undefined) =>
        intervalMs === undefined ? {} : { intervalMs };
      if (!native) polled.push(await poll(targets, timing(this.#poll.intervalMs)));
      else {
        const backoff = RESCAN_BACKOFF;
        const { deepRescanMs } = this.#poll;
        const peers = deepRescanMs === undefined && (await hearsPeers(this.#client));
        const deep = targets.filter(
          (target) => target.recursive === true && (!peers || native.blind.includes(target))
        );
        const shallow = targets.filter((target) => target.recursive !== true);
        if (deep.length)
          polled.push(await poll(deep, { intervalMs: deepRescanMs ?? DEEP_RESCAN_MS, backoff }));
        if (shallow.length)
          polled.push(
            await poll(shallow, { intervalMs: this.#poll.rescanMs ?? RESCAN_MS, backoff })
          );
      }
      absorb = (paths) => {
        for (const each of polled) each.absorb(paths);
      };
      const stopPolls = async (closing: Context) => {
        for (const each of polled) await each.stop(closing);
      };
      const watcher: FileWatcher = {
        mode: native ? 'native' : 'polling',
        async stop(closing: Context) {
          await native?.stop(closing);
          await stopPolls(closing);
        },
      };
      this.#watchers.add(watcher);
      return {
        mode: watcher.mode,
        stop: async (closing: Context) => {
          this.#watchers.delete(watcher);
          await watcher.stop(closing);
        },
      };
    });
  }

  canonicalPath(path: string, context: Context): FileResult<string> {
    const resolved = this.#path(path);
    return attempt(context, resolved, () => this.#fs.realpath(resolved));
  }

  async exists(path: string, context: Context): FileResult<boolean> {
    const found = await this.fileInfo(path, context);
    if (found.ok) return ok(true);
    return found.error.code === 'not_found' ? ok(false) : found;
  }

  createDir(
    path: string,
    _options: { recursive?: boolean } | undefined,
    context: Context
  ): FileResult<void> {
    const resolved = this.#written(path);
    return attempt(context, resolved, () => this.#fs.mkdir(resolved));
  }

  remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context
  ): FileResult<void> {
    const resolved = this.#written(path);
    return attempt(context, resolved, async () => {
      if (!options?.recursive) {
        const stat = await this.#fs.lstat(resolved).catch((error: unknown) => {
          if (options?.force) return undefined;
          throw error;
        });
        if (stat?.isDirectory) throw Object.assign(new Error('Is a directory'), { code: 'EISDIR' });
      }
      await this.#fs.rm(resolved, { force: options?.force ?? false });
    });
  }

  async createTempDir(prefix: string | undefined, context: Context): FileResult<string> {
    const path = `${this.tmp}/${prefix ?? 'tmp-'}${crypto.randomUUID()}`;
    return attempt(context, path, async () => {
      await this.#fs.mkdir(path);
      return path;
    });
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context
  ): FileResult<string> {
    const dir = await this.createTempDir('tmp-', context);
    if (!dir.ok) return dir;
    const path = `${dir.value}/${options?.prefix ?? ''}${crypto.randomUUID()}${options?.suffix ?? ''}`;
    return attempt(context, path, async () => {
      await this.#fs.writeFile(path, '');
      return path;
    });
  }

  exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const ended = this.#activity?.began();
    const line = typeof command === 'string' ? prefixed(command, this.#exports) : command;
    const jobs = this.#jobs;
    const client = this.#client;
    let recorded: Promise<void> | undefined;
    const tracked =
      jobs && typeof command === 'string'
        ? (process: KernelProcess, tag?: string) => {
            recorded = jobs.started(client, command, process, tag);
          }
        : undefined;
    const groups = this.#groups;
    const owner = this.#owner;
    const run =
      !groups || owner === undefined
        ? execute(client, this.cwd, line, options, context, tracked, undefined, this.#hooks)
        : this.#grouped(groups, owner, line, options, context, tracked);
    return run
      .then(async (result) => {
        await recorded;
        return result;
      })
      .finally(ended);
  }

  async #grouped(
    groups: ProcessGroups,
    owner: number,
    line: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
    tracked: ((process: KernelProcess, tag?: string) => void) | undefined
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const joins = groups.joins() && !this.#apart;
    if (joins)
      for (let wait = groups.pending(owner); wait; wait = groups.pending(owner)) await wait;
    const pgid = joins ? groups.shared(owner) : undefined;
    const release = pgid === undefined && joins ? groups.reserve(owner) : () => undefined;
    const spawned = (process: KernelProcess, tag?: string) => {
      groups.track(owner, process, tag, this.#apart);
      tracked?.(process, tag);
      release();
    };
    const join = groups.joins()
      ? {
          ...(pgid === undefined ? {} : { pgid }),
          refused: (code: string) => groups.refused(owner, code),
        }
      : undefined;
    return execute(
      this.#client,
      this.cwd,
      line,
      options,
      context,
      spawned,
      join,
      this.#hooks
    ).finally(release);
  }

  async cleanup(context: Context): Promise<void> {
    for (const watcher of [...this.#watchers]) await watcher.stop(context);
    this.#watchers.clear();
  }
}

export const HOME = '/home';

export type EnvTargetLike = {
  cwd?: string;
  conversationId?: number;
  read?: unknown;
  reads?: boolean;
};

export type EnvRoute = {
  client: KernelClient;
  home: string;
  cwd?: string;
  tmp?: string;
  instructions?: string;
  secrets?: false;
};

export function kernelEnvironment(
  client: KernelClient,
  options: Omit<KernelEnvOptions, 'cwd'> & {
    identify?: (target: EnvTargetLike, context: Context) => Promise<Record<string, string>>;
    route?: (target: EnvTargetLike) => Promise<EnvRoute | undefined>;
    tagOf?: (conversationId: number, context: Context) => Promise<string | undefined>;
    writingBy?: (conversationId: number) => Writing;
  } = {}
): (target: EnvTargetLike, context?: Context) => SliccKernelEnv | Promise<SliccKernelEnv> {
  const { identify, route, tagOf, writingBy, spawn, ...rest } = options;
  const make = (target: EnvTargetLike, exports?: Record<string, string>, routed?: EnvRoute) => {
    const owner = target.conversationId;
    return new SliccKernelEnv(routed?.client ?? client, {
      ...rest,
      ...(spawn && routed?.secrets !== false ? { spawn } : {}),
      cwd: routed?.cwd ?? target.cwd ?? routed?.home ?? HOME,
      ...(routed?.tmp ? { tmp: routed.tmp } : {}),
      ...(routed?.instructions ? { instructions: routed.instructions } : {}),
      ...(owner === undefined ? {} : { owner }),
      ...(owner !== undefined && tagOf ? { tag: (context: Context) => tagOf(owner, context) } : {}),
      ...(owner !== undefined && writingBy ? { writing: writingBy(owner) } : {}),
      ...(exports ? { exports } : {}),
    });
  };
  if (route)
    return async (target, context) => {
      const routed = await route(target);
      const exports = identify && context ? await identify(target, context) : undefined;
      return make(target, exports, routed);
    };
  return (target, context) =>
    identify && context
      ? identify(target, context).then((exports) => make(target, exports))
      : make(target);
}
