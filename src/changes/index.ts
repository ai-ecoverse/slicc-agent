import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv, FileWatcher } from '@earendil-works/pi-durable/env';
import type { Agents } from '../agents.ts';
import { HOME } from '../kernel/env.ts';
import { textHash } from '../memory/origin.ts';
import { displayError, type Floor, STALE } from '../secrets/projection.ts';
import type { MutableState } from '../state.ts';
import {
  BATCH_BYTES,
  type ChangesView,
  failure,
  joined,
  MAX_FILES,
  MAX_TEXT,
  NO_GIT,
  NO_REPO,
  needsFilter,
  type Pending,
  parseBatch,
  parseCheck,
  parseStatus,
  relative,
  SCAN_DEPTH,
  SCAN_ENTRIES,
  STATUS,
  type Stored,
  scanned,
  shown,
  textOf,
  within,
} from './git.ts';
import { ChangePanel, type Working } from './panel.ts';
import { filteredIn, type Repo, type Repos, reposOf, type Users } from './repo.ts';

export interface ChangesRuntime {
  readonly view: MutableState<ChangesView>;
  open(context: Context): Promise<void>;
  accept(path: string, context: Context): Promise<void>;
  revert(path: string, context: Context): Promise<void>;
  refresh(context: Context): Promise<void>;
  close(context: Context): Promise<void>;
}

export const CHANGES_MS = 500;

export interface ChangesOptions {
  env: ExecutionEnv;
  agents: Agents;
  users?: Users | undefined;
  reloadMs: number;
  floor?: Floor;
}

const WATCHED = [HOME, '/mnt', '/scoops'];
const EXCLUDED = ['/tmp', '/var/lib/slicc'];

type Env = ChangesOptions['env'];

async function walk(env: Env, dir: string, depth: number, out: Set<string>, context: Context) {
  const listed = await env.listDir(dir, context);
  if (!listed.ok) return;
  if (listed.value.some((entry) => entry.name === '.git')) {
    out.add(dir);
    return;
  }
  if (depth >= SCAN_DEPTH) return;
  const dirs = listed.value
    .filter((entry) => entry.kind === 'directory' && scanned(entry.name))
    .slice(0, SCAN_ENTRIES);
  for (const entry of dirs) await walk(env, entry.path, depth + 1, out, context);
}

async function cwds(agents: Agents, context: Context): Promise<string[]> {
  const state = agents.state();
  const ids = [
    state.active,
    ...Object.keys(state.cones).filter((id) => id !== state.active),
    ...Object.entries(state.scoops)
      .filter(([, scoop]) => !scoop.gone && !scoop.dropped && !scoop.frozen)
      .map(([id]) => id),
  ];
  const out: string[] = [];
  for (const id of ids) {
    const conversation = await agents.conversation(id, context);
    if (conversation) out.push((await conversation.agent(context)).cwd ?? HOME);
  }
  return out;
}

async function discover(options: ChangesOptions, repos: Repos, context: Context) {
  const { env } = options;
  const found: string[] = [];
  for (const cwd of await cwds(options.agents, context)) {
    const at = await repos.at(cwd, context);
    const top = await at?.git(['rev-parse', '--show-toplevel'], context);
    if (top?.code === 0 && top.out.trim()) found.push(top.out.trim());
  }
  const walked = new Set<string>();
  await walk(env, HOME, 0, walked, context);
  const mounts = await env.listDir('/mnt', context);
  if (mounts.ok)
    for (const mount of mounts.value)
      if (mount.kind === 'directory') await walk(env, mount.path, 0, walked, context);
  const ordered = [...found, ...[...walked].sort()];
  return [...new Set(ordered)].filter(
    (root) => !EXCLUDED.some((excluded) => within(root, excluded))
  );
}

async function shownOne(repo: Repo, path: string, context: Context) {
  const ran = await repo.git(['show', `:0:${path}`], context);
  return ran.code === 0 ? shown(ran.out) : null;
}

function chunked(items: readonly Stored[]): Stored[][] {
  const out: Stored[][] = [];
  let bytes = Infinity;
  for (const item of items) {
    if (bytes + item.size > BATCH_BYTES) {
      out.push([]);
      bytes = 0;
    }
    out.at(-1)?.push(item);
    bytes += item.size;
  }
  return out;
}

async function befores(
  repo: Repo,
  pending: readonly Pending[],
  context: Context
): Promise<Map<string, string | null>> {
  const paths = pending.filter((item) => item.status !== 'added').map((item) => item.path);
  const out = new Map<string, string | null>();
  if (!paths.length) return out;
  const listing = paths.some((path) => path.includes('\n'))
    ? null
    : await repo.fed(
        '%s\\n',
        paths.map((path) => `:0:${path}`),
        'cat-file --batch-check',
        context
      );
  const checked = listing?.code === 0 ? parseCheck(listing.out, paths) : null;
  if (!checked) {
    for (const path of paths) out.set(path, await shownOne(repo, path, context));
    return out;
  }
  for (const path of paths) out.set(path, null);
  const small = checked.filter((item) => item.size <= MAX_TEXT);
  for (const chunk of chunked(small)) {
    const batch = await repo.fed(
      '%s\\n',
      chunk.map((item) => item.oid),
      'cat-file --batch',
      context
    );
    const parsed =
      batch.code === 0 && !batch.out.includes('\uFFFD')
        ? parseBatch(new TextEncoder().encode(batch.out), chunk.length)
        : null;
    for (const [i, item] of chunk.entries()) {
      const bytes = parsed?.[i];
      out.set(
        item.path,
        parsed ? (bytes ? textOf(bytes) : null) : await shownOne(repo, item.path, context)
      );
    }
  }
  return out;
}

async function sideOf(
  repo: Repo,
  pending: Pending,
  before: string | null,
  filter: string | undefined,
  context: Context
) {
  const path = joined(repo.path, pending.path);
  const read = pending.status === 'deleted' ? null : await repo.env.readBinaryFile(path, context);
  const after = read?.ok ? textOf(read.value) : null;
  const conflict = pending.kind === 'conflict';
  const index =
    before === null && pending.status !== 'added' && !conflict
      ? await repo.git(['rev-parse', '--verify', `:0:${pending.path}`], context)
      : null;
  const work =
    read?.ok && after === null
      ? Array.from(
          new Uint8Array(
            await crypto.subtle.digest('SHA-256', read.value as Uint8Array<ArrayBuffer>)
          )
        )
      : after;
  const revision =
    !conflict && ((read && !read.ok) || (index && index.code !== 0))
      ? null
      : await textHash(
          JSON.stringify([
            pending,
            index?.out ?? before,
            work,
            ...(filter === undefined ? [] : [filter]),
          ])
        );
  const opaque =
    filter !== undefined ||
    (pending.status !== 'added' && before === null) ||
    (pending.status !== 'deleted' && after === null);
  return { path, revision, before: opaque ? null : before, after: opaque ? null : after };
}

type Row = Working & { filter?: string };

async function statusOf(repo: Repo | null, context: Context, path?: string): Promise<Row[] | null> {
  const args = path ? [...STATUS, '--', `:(literal)${path}`] : STATUS;
  const ran = await repo?.git(args, context);
  if (!repo || ran?.code !== 0) return null;
  const pending = parseStatus(ran.out).slice(0, MAX_FILES);
  const filtered = await filteredIn(
    repo,
    pending.map((item) => item.path),
    context
  );
  if (!filtered) return null;
  const plain = pending.filter((item) => !filtered.has(item.path));
  const before = await befores(repo, plain, context);
  const out: Row[] = [];
  for (const item of pending) {
    const filter = filtered.get(item.path);
    const side = await sideOf(repo, item, before.get(item.path) ?? null, filter, context);
    const row = { ...side, repo: repo.path, status: item.status, kind: item.kind };
    out.push(filter === undefined ? row : { ...row, filter });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const STATE = ['index', 'HEAD', 'refs'];

function noise(path: string, repos: readonly string[]): boolean {
  return repos.some((repo) => {
    const git = joined(repo, '.git');
    return (
      within(path, git) &&
      path !== git &&
      !STATE.includes(relative(path, git).split('/')[0] as string)
    );
  });
}

function rediscovers(paths: readonly string[], repos: readonly string[]): boolean {
  return paths.some((path) => {
    const parts = path.split('/');
    const git = parts.indexOf('.git');
    if (git > 0) return !repos.includes(parts.slice(0, git).join('/') || '/');
    if (parts.some((part) => part && !scanned(part))) return false;
    return !repos.some((repo) => within(path, repo));
  });
}

export function attachChanges(options: ChangesOptions): ChangesRuntime {
  const { env } = options;
  const panel = new ChangePanel(options.floor);
  const places = reposOf(env, options.users);
  let repos: string[] = [];
  let moved = true;
  let opened: Promise<void> | null = null;
  let watcher: FileWatcher | undefined;
  let stop = () => undefined as void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = lock.then(work, work);
    lock = next.catch(() => undefined);
    return next;
  };
  const hasGit = (context: Context) =>
    places.hasGit(Object.keys(options.agents.state().cones), context);
  const missing = () => {
    repos = [];
    moved = true;
    panel.load({ unavailable: NO_GIT, changes: [] });
  };
  const scan = async (context: Context) => {
    if ((moved || !repos.length) && !(await hasGit(context))) return missing();
    if (moved) {
      moved = false;
      repos = await discover(options, places, context).catch((error: unknown) => {
        moved = true;
        throw error;
      });
    }
    const changes: Working[] = [];
    const live: string[] = [];
    let checked = false;
    for (const repo of repos) {
      const found = await statusOf(await places.open(repo, context), context);
      if (!found) {
        if (!checked && !(await hasGit(context))) return missing();
        checked = true;
        const still = await env.exists(joined(repo, '.git'), context);
        if (!still.ok || !still.value) continue;
      }
      live.push(repo);
      changes.push(...(found ?? []));
    }
    repos = live;
    panel.load({ unavailable: live.length ? null : NO_REPO, changes });
  };
  const refresh = (context: Context) => serial(() => scan(context));
  let running = false;
  let again = false;
  const kick = async (context: Context) => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      await refresh(context).catch(() => undefined);
    } while (again);
    running = false;
  };
  const later = (context: Context) => {
    clearTimeout(timer);
    timer = setTimeout(() => void kick(context), options.reloadMs);
  };
  const change = (
    handle: string,
    context: Context,
    act: (found: Row, repo: Repo) => Promise<void>
  ) =>
    serial(async () => {
      const row = panel.resolve(handle);
      const repo = await places.open(row.repo, context);
      const current = await statusOf(repo, context, relative(row.path, row.repo));
      const item = current?.find((entry) => entry.path === row.path);
      if (!repo || !item || item.revision !== row.revision) {
        await scan(context);
        throw new Error(STALE);
      }
      if (item.kind === 'conflict')
        throw new Error(`${item.path} has a merge conflict; resolve it with git first.`);
      panel.resolve(handle);
      await act(item, repo);
      await scan(context);
    }).catch(async (error: unknown) => {
      throw await displayError(error);
    });
  const watch = async (context: Context) => {
    stop = options.agents.onChange(() => {
      moved = true;
      later(context);
    });
    const watched = await env.watch(
      WATCHED.map((path) => ({ path, recursive: true, exclude: { names: ['node_modules'] } })),
      (change) => {
        const paths = 'paths' in change ? change.paths.filter((path) => !noise(path, repos)) : null;
        if (paths?.length === 0) return;
        if (!paths || rediscovers(paths, repos)) moved = true;
        later(context);
      },
      context
    );
    watcher = watched.ok ? watched.value : undefined;
  };
  let watching: Promise<void> | undefined;
  const start = async (context: Context) => {
    watching ??= watch(context);
    await watching;
    await refresh(context);
  };
  return {
    view: panel.view,
    open(context) {
      opened ??= start(context).catch(async (error: unknown) => {
        opened = null;
        throw await displayError(error);
      });
      return opened;
    },
    accept: (path, context) =>
      change(path, context, async (found, repo) => {
        const rel = relative(found.path, found.repo);
        if (found.filter !== undefined && found.status !== 'deleted')
          throw new Error(needsFilter(found.path, found.filter));
        const ran = await repo.git(['add', '-A', '--', `:(literal)${rel}`], context);
        if (ran.code !== 0) throw failure(ran, `git add ${rel}`);
      }),
    revert: (path, context) =>
      change(path, context, async (found, repo) => {
        const rel = relative(found.path, found.repo);
        if (found.kind === 'untracked') {
          const removed = await repo.env.remove(found.path, { force: true }, context);
          if (!removed.ok) throw removed.error;
        } else {
          if (found.filter !== undefined) throw new Error(needsFilter(found.path, found.filter));
          const ran = await repo.git(['restore', '--', `:(literal)${rel}`], context);
          if (ran.code !== 0) throw failure(ran, `git restore ${rel}`);
        }
      }),
    refresh,
    async close(context) {
      clearTimeout(timer);
      stop();
      panel.close();
      await watcher?.stop(context);
    },
  };
}
