import type { Context } from '@earendil-works/chord/context';
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv, FileError, FileInfo } from '@earendil-works/pi-durable/env';
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { systemTimer } from '../clock.ts';
import { type EnvDeps, LINKED, realPath, SPECIAL } from './env.ts';
import { globbed } from './glob.ts';
import { resolved, within } from './paths.ts';
import { placeIn } from './pin.ts';

export const DREAM_FILES = 'slicc.dream-files';

export const LIMITS = {
  entries: 500,
  matches: 100,
  depth: 20,
  fileBytes: 2_000_000,
  bytes: 20_000_000,
  output: 48_000,
  context: 10,
  line: 500,
  ms: 15_000,
};
export type Limits = typeof LIMITS;

const WIDE = 8;
const SNIFFED = 8000;
const LEAD = 100;
const SKIPPED = new Set(['.git', 'node_modules']);
const UNLISTED =
  "SLICC doesn't let this dream list folders outside its bundle, so give the path of a file.";
const utf8 = new TextDecoder();
const sizeOf = (text: string) => new TextEncoder().encode(text).length;
const megabytes = (bytes: number) => `${bytes / 1_000_000} MB`;

const said = (text: string, isError = false) => ({
  output: [{ type: 'text' as const, text }],
  ...(isError ? { isError } : {}),
});

const unlisted = (error: FileError) =>
  (error.cause as { code?: string } | undefined)?.code === 'EPERM';

type Place = { env: ExecutionEnv; path: string };

async function placed(
  deps: EnvDeps,
  api: Pick<ToolExecutionApi, 'conversationId' | 'env'>,
  path: string | undefined,
  context: Context
): Promise<Place> {
  const input = await deps.input(api.conversationId, context);
  if (input?.kind !== 'kb' || !api.env)
    throw new Error('Only a knowledge-base dream can use this tool.');
  const place = placeIn(input);
  const target = resolved(path || '.', place.root, place.home);
  const own = within(target, place.root) || within(target, place.home);
  const env = own ? api.env : await deps.reads(api.conversationId, place.root, context);
  if (!env) throw new Error("This SLICC can't read the cone's files for a dream.");
  const real = await realPath(env, target, context);
  if (!real.ok) throw new Error(real.error.message);
  return { env, path: real.value };
}

class Look {
  readonly notes = new Set<string>();
  readonly lines: string[] = [];
  readonly limits: Limits;
  readonly context: Context;
  stopped = false;
  #size = 0;

  constructor(limits: Limits, context: Context) {
    this.limits = limits;
    this.context = context;
  }

  get over(): boolean {
    return this.stopped || this.context.abortSignal?.aborted === true;
  }

  get full(): boolean {
    return this.#size > this.limits.output;
  }

  stop(note: string): void {
    if (!this.stopped) this.notes.add(note);
    this.stopped = true;
  }

  add(line: string): void {
    if (this.full) return;
    this.#size += sizeOf(line) + 1;
    if (!this.full) this.lines.push(line);
    else {
      this.stopped = true;
      this.notes.add('The rest is left out, because the result would be too long.');
    }
  }

  async run(work: Promise<void>): Promise<void> {
    const { promise: late, resolve } = Promise.withResolvers<void>();
    const cancel = systemTimer(() => {
      this.stop(`Stopped after ${this.limits.ms / 1000} seconds, before it was done.`);
      resolve();
    }, this.limits.ms);
    await Promise.race([work, late]).finally(cancel);
  }

  told(none: string) {
    const notes = [...this.notes].map((note) => `[${note}]`);
    return said([...(this.lines.length ? this.lines : [none]), ...notes].join('\n'));
  }
}

async function* entriesOf({ env, path }: Place, look: Look): AsyncGenerator<FileInfo[]> {
  const opened = await env.openDirReader(path, look.context);
  if (!opened.ok) throw opened.error;
  for (let done = false; !done && !look.over; ) {
    const next = await opened.value.next(look.limits.entries, look.context);
    if (!next.ok) throw next.error;
    done = next.value.done;
    yield next.value.entries;
  }
}

const byName = (a: FileInfo, b: FileInfo) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase());

const MARKS: Partial<Record<FileInfo['kind'], string>> = { directory: '/', symlink: '@' };

function problem(error: unknown): Error {
  const { code, message } = error as FileError;
  if (code === 'not_supported') return new Error(LINKED);
  return new Error(unlisted(error as FileError) ? UNLISTED : message);
}

async function collect(place: Place, look: Look, all: FileInfo[]): Promise<void> {
  try {
    for await (const some of entriesOf(place, look)) all.push(...some);
  } catch (error) {
    throw problem(error);
  }
}

function show(all: FileInfo[], look: Look): void {
  const shown = all.sort(byName).slice(0, look.limits.entries);
  if (shown.length < all.length)
    look.notes.add(`Only the first ${shown.length} of ${all.length} entries are shown.`);
  for (const { name, kind } of shown) look.add(`${name}${MARKS[kind] ?? ''}`);
}

export type Wanted = { pattern: string; glob?: string; ignoreCase?: boolean; context?: number };

class Search {
  #matches = 0;
  #bytes = 0;
  readonly #place: Place;
  readonly #wanted: Wanted;
  readonly #look: Look;

  constructor(place: Place, wanted: Wanted, look: Look) {
    this.#place = place;
    this.#wanted = wanted;
    this.#look = look;
  }

  async run(): Promise<void> {
    const { env, path } = this.#place;
    const top = await env.fileInfo(path, this.#look.context);
    if (!top.ok) throw problem(top.error);
    if (top.value.kind === 'directory') return this.#folder(path, 0);
    const lines = await this.#file(top.value);
    this.#show(top.value.name, lines);
  }

  async #here(path: string): Promise<boolean> {
    const real = await this.#place.env.canonicalPath(path, this.#look.context);
    if (!real.ok) this.#missed(real.error);
    return real.ok && real.value === path;
  }

  #missed(error: FileError): void {
    if (error.code === 'not_supported') this.#look.notes.add(LINKED);
    else if (error.code === 'permission_denied')
      this.#look.notes.add("Some files or folders can't be read.");
  }

  async #folder(path: string, depth: number): Promise<void> {
    const look = this.#look;
    if (look.over || SPECIAL.some((dir) => within(path, dir)) || !(await this.#here(path))) return;
    if (depth > look.limits.depth) {
      look.notes.add(`Folders more than ${look.limits.depth} levels down weren't searched.`);
      return;
    }
    const all: FileInfo[] = [];
    try {
      for await (const some of entriesOf({ ...this.#place, path }, look)) all.push(...some);
    } catch (error) {
      if (depth === 0 || unlisted(error as FileError)) throw problem(error);
      this.#missed(error as FileError);
    }
    all.sort(byName);
    const files = all.filter((entry) => entry.kind === 'file' && this.#asked(entry.path));
    for (let at = 0; at < files.length && !look.over; at += WIDE) {
      const some = files.slice(at, at + WIDE);
      const found = await Promise.all(some.map((file) => this.#file(file)));
      for (const [index, file] of some.entries())
        this.#show(this.#named(file.path), found[index] as string[]);
    }
    for (const entry of all)
      if (entry.kind === 'directory' && !SKIPPED.has(entry.name))
        await this.#folder(entry.path, depth + 1);
  }

  #named(path: string): string {
    return path.slice(this.#place.path === '/' ? 1 : this.#place.path.length + 1);
  }

  #asked(path: string): boolean {
    const { glob } = this.#wanted;
    return !glob || globbed(glob, this.#named(path));
  }

  async #file({ path, size }: FileInfo): Promise<string[]> {
    const { limits, notes } = this.#look;
    if (size > limits.fileBytes) {
      notes.add(`Files larger than ${megabytes(limits.fileBytes)} weren't searched.`);
      return [];
    }
    this.#bytes += size;
    if (this.#bytes > limits.bytes) {
      this.#look.stop(`Stopped after reading ${megabytes(limits.bytes)}, before it was done.`);
      return [];
    }
    if (!(await this.#here(path))) return [];
    const text = await this.#text(path);
    return text === undefined ? [] : text.replace(/\n$/, '').split('\n');
  }

  async #text(path: string): Promise<string | undefined> {
    const { context } = this.#look;
    const reader = await this.#place.env.openBinaryReader(path, undefined, context);
    if (!reader.ok) {
      this.#missed(reader.error);
      return undefined;
    }
    const info = await reader.value.info(context);
    const read = info.ok ? await reader.value.read(0, info.value.size, context) : info;
    await reader.value.close(context);
    if (!read.ok || read.value.subarray(0, SNIFFED).includes(0)) return undefined;
    const text = utf8.decode(read.value);
    return this.#at(text) < 0 ? undefined : text;
  }

  #at(text: string): number {
    const { pattern, ignoreCase } = this.#wanted;
    return ignoreCase ? text.toLowerCase().indexOf(pattern.toLowerCase()) : text.indexOf(pattern);
  }

  #show(name: string, lines: readonly string[]): void {
    const { limits } = this.#look;
    const around = Math.min(Math.max(0, Math.floor(this.#wanted.context ?? 0)), limits.context);
    let shown = -1;
    for (const [index, line] of lines.entries()) {
      const at = this.#at(line);
      if (at < 0) continue;
      if (this.#look.full) return;
      if (this.#matches === limits.matches) {
        this.#look.stop(`Stopped after ${limits.matches} matches, there are more.`);
        return;
      }
      this.#matches += 1;
      for (let row = Math.max(shown + 1, index - around); row <= index + around; row++) {
        const text = lines[row];
        if (text === undefined) break;
        const hit = this.#at(text);
        const mark = hit < 0 ? '-' : ':';
        if (row > index && hit >= 0) break;
        this.#look.add(`${name}${mark}${row + 1}${mark} ${this.#cut(text, Math.max(0, hit))}`);
        shown = row;
      }
    }
  }

  #cut(line: string, at: number): string {
    const { limits } = this.#look;
    const text = line.replace(/\r$/, '');
    if (text.length <= limits.line) return text;
    const start = at < limits.line - LEAD ? 0 : at - LEAD;
    const end = start + limits.line;
    return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  }
}

const PATH = 'relative to the bundle or absolute (default: the bundle)';

export function dreamFiles(deps: EnvDeps, limits: Limits = LIMITS): Extension {
  const ls = defineTool({
    name: 'ls',
    description: `List a folder, also one outside the bundle that the cone can read. Names are sorted; folders end with /, links with @. Shows at most ${limits.entries} entries.`,
    parameters: obj({ path: opt(str({ description: `The folder, ${PATH}.` })) }, { open: true }),
    replay: 'safe',
    async execute({ path }, api, context) {
      const look = new Look(limits, context);
      const all: FileInfo[] = [];
      try {
        const place = placed(deps, api, path, context);
        await look.run(place.then((at) => collect(at, look, all)));
      } catch (error) {
        return said((error as Error).message, true);
      }
      show(all, look);
      return look.told(look.stopped ? 'Nothing was listed.' : '(empty)');
    },
  });
  const grep = defineTool({
    name: 'grep',
    description: `Search files for lines that contain a text, also outside the bundle in what the cone can read. The text is plain, not a regular expression. Returns path:line: text, at most ${limits.matches} matches. Links aren't followed, and .git, node_modules and binary files are skipped.`,
    parameters: obj(
      {
        pattern: str({ description: 'The text to look for, within one line.' }),
        path: opt(str({ description: `The folder or file to search, ${PATH}.` })),
        glob: opt(
          str({
            description:
              "Only files that match, such as '*.md' for a name or 'notes/**/*.md' for a path below the folder.",
          })
        ),
        ignoreCase: opt(bool({ description: 'Ignore upper and lower case (default: false).' })),
        context: opt(
          num({ description: `Lines to show around each match, at most ${limits.context}.` })
        ),
      },
      { open: true }
    ),
    replay: 'safe',
    async execute({ path, ...wanted }, api, context) {
      if (!wanted.pattern || /[\r\n]/.test(wanted.pattern))
        return said('Give a text to look for, within one line.', true);
      const look = new Look(limits, context);
      try {
        const place = placed(deps, api, path, context);
        await look.run(place.then((at) => new Search(at, wanted, look).run()));
      } catch (error) {
        return said((error as Error).message, true);
      }
      return look.told('Nothing found. The text is looked for as it is, not as a pattern.');
    },
  });
  return defineExtension({ name: DREAM_FILES, tools: [ls, grep] });
}
