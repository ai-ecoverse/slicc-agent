import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { Agents, AgentsState } from '../agents.ts';
import type { InheritedTaint } from '../guests/guard.ts';
import { GuestsDoc } from '../guests/seats.ts';
import { taintTag, UNKNOWN } from '../guests/tags.ts';
import type { KernelFs } from '../kernel/client.ts';
import type { ProcessGroups } from '../kernel/groups.ts';
import { CLEAN_TAG } from '../kernel/sightings.ts';
import type { Licks } from '../licks/licks.ts';
import { endedBetween, SLACK_MS } from './around.ts';
import { digestOf, type Looked, looker, type Part, shaOf } from './digest.ts';
import { type FileRecord, type FileTrust, FileTrustDoc, type Mark, type Mounted } from './doc.ts';
import { judging, lastSeen } from './judge.ts';
import { presenceLog, started } from './presence.ts';
import { guarded, type SkillTrust, skillTrust } from './skills.ts';
import { teller } from './tell.ts';

export const TEXT_KEPT = 64 * 1024;
export const WROTE_KEPT = 300;
export const AGAIN_MS = SLACK_MS + 100;
export const NAMES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
const FOLDERS = [
  '/.pi/agent/skills/',
  '/.agents/skills/',
  '/.agents/plugins/',
  '/.pi/agent-memory/',
  '/.pi/agent/GELATIERE.md',
  '/.slicc/watches/',
  '/.slicc/webhooks/',
  '/.slicc/crontab',
];

const watched = (path: string): boolean =>
  guarded(path) &&
  (NAMES.includes(path.slice(path.lastIndexOf('/') + 1)) ||
    FOLDERS.some((folder) => path.includes(folder)));

export interface Trust extends SkillTrust {
  file(path: string, bytes: Uint8Array, context: Context): Promise<Mark | null>;
  marks(path: string, context: Context): Promise<InheritedTaint[]>;
  writing(
    path: string,
    bytes: Uint8Array,
    tag: string | undefined,
    write: () => Promise<void>
  ): Promise<void>;
  close(): void;
}

export function coneAt(state: Readonly<AgentsState>, path: string): string {
  const user = path.split('/')[2] ?? '';
  if (state.cones[user]) return user;
  return state.scoops[`scoop:${user.replace(/^scoop-/, '')}`]?.cone ?? state.active;
}

const encoder = new TextEncoder();

const linesOf = (bytes: Uint8Array): Set<string> =>
  new Set(
    new TextDecoder()
      .decode(bytes)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  );

function recordAt(doc: Readonly<FileTrust>, path: string): { key: string; rel: string } {
  const key = Object.keys(doc.files).find((folder) => path.startsWith(`${folder}/`));
  return key ? { key, rel: path.slice(key.length + 1) } : { key: path, rel: '' };
}

function queue() {
  let line: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = line.then(work, work);
    line = next.catch(() => undefined);
    return next;
  };
}

type State = { digest: string; modified: number };

const stateOf = async ({ parts }: Looked): Promise<State> => ({
  digest: await digestOf(parts),
  modified: Math.max(0, ...parts.map((part) => part.modified)),
});

function accepted(
  { parts, loose }: Looked,
  digest: string,
  text: string | undefined,
  at: number,
  mounted: Mounted
): FileRecord {
  return {
    digest,
    at,
    parts: Object.fromEntries(parts.map(({ rel, sha }) => [rel, sha])),
    ...(text !== undefined && text.length <= TEXT_KEPT ? { text } : {}),
    ...(loose ? { mounted } : {}),
  };
}

const lastChange = ({ parts, links }: Looked): number =>
  Math.max(links, ...parts.map((part) => part.changed ?? part.modified));

function decided(kept: FileRecord | undefined, state: State): Mark | null | undefined {
  if (!kept?.mark) return kept?.digest === state.digest ? null : undefined;
  const { mark } = kept;
  return mark.digest === state.digest && mark.modified === state.modified ? mark : undefined;
}

export interface TrustOptions {
  harness: Pick<Harness, 'snapshot' | 'commit'>;
  fs: Pick<KernelFs, 'lstat' | 'stat' | 'readFile' | 'readdir' | 'realpath'>;
  groups: Pick<ProcessGroups, 'around' | 'look'>;
  licks: Pick<Licks, 'deliver'>;
  agents: Pick<Agents, 'state'>;
  now?: () => number;
}

export async function createTrust(options: TrustOptions, context: Context): Promise<Trust> {
  const { harness, fs, groups, licks, agents } = options;
  const now = options.now ?? Date.now;
  const look = looker(fs);
  const serial = queue();
  const read = async (using: Context) =>
    (await harness.snapshot(FileTrustDoc, using)) as Readonly<FileTrust>;
  const commit = (change: (doc: FileTrust) => void) =>
    harness.commit(async (tx) => change(await tx.doc(FileTrustDoc)), BACKGROUND_CONTEXT);
  await started(harness, now());
  const presence = presenceLog({ harness, commit, read, now });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void again().catch(() => undefined), AGAIN_MS);
  };
  const off = groups.around((present, from) => {
    void serial(() => presence.changed(present, from)).then(soon, () => undefined);
  });
  const lookAround = async () => {
    await groups.look();
    await serial(presence.caughtUp);
  };

  const { byPart, byTime, judge, namesOf } = judging(harness, now);

  const carried = async (real: string, bytes: Uint8Array): Promise<string | null | undefined> => {
    const old = await fs.readFile(real).catch(() => undefined);
    if (!old) return undefined;
    const doc = await read(BACKGROUND_CONTEXT);
    const { key, rel } = recordAt(doc, real);
    const kept = doc.files[key];
    const { parts, ...placed } = await look.file(real, old);
    const part = { ...(parts[0] as Part), rel };
    const found = await byPart(doc, part, placed, kept, BACKGROUND_CONTEXT);
    if (!found || (!found.unknown && !found.taints.length)) return undefined;
    const next = linesOf(bytes);
    const own = linesOf(encoder.encode(kept?.text ?? ''));
    if (![...linesOf(old)].some((line) => !own.has(line) && next.has(line))) return undefined;
    return found.taints.length ? taintTag(harness, found.taints, BACKGROUND_CONTEXT) : null;
  };

  const seenSince = async (doc: Readonly<FileTrust>, looked: Looked, cone: string) => {
    const changed = lastChange(looked);
    if (changed >= (doc.since as number)) return false;
    const guests = await harness.snapshot(GuestsDoc, BACKGROUND_CONTEXT);
    return Object.values(guests?.seats ?? {}).some(
      (seat) => seat.agentId === cone && seat.createdAt <= changed
    );
  };

  const { later, stop } = teller(licks, agents);

  const decide = async (
    path: string,
    looked: Looked,
    text: string | undefined,
    using: Context
  ): Promise<Mark | null> => {
    const state = await stateOf(looked);
    const known = decided((await read(using)).files[path], state);
    if (known !== undefined) return known;
    await lookAround();
    return serial(async () => {
      const cone = coneAt(agents.state(), path);
      const doc = await read(using);
      const kept = doc.files[path];
      const settled = decided(kept, state);
      if (settled !== undefined) return settled;
      const { digest, modified } = state;
      const { kind, loose } = looked;
      const verdict = await judge(doc, looked, kept, using);
      const mounted = { kind, seen: lastSeen(doc, kept) };
      if (loose) soon();
      if (!verdict) {
        if (!kept && (await seenSince(doc, looked, cone))) {
          later({ path, mark: null, cone, taints: [UNKNOWN] });
        }
        const record = accepted(looked, digest, text, now(), mounted);
        await commit((next) => {
          next.files[path] = record;
        });
        return null;
      }
      const { why, taints, held } = verdict;
      const names = await namesOf(taints, using);
      const mark: Mark = { digest, why, names, modified, ...(held ? { mounted: true } : {}) };
      await commit((next) => {
        const { mounted: _, ...before } = next.files[path] ?? { digest: '', at: now(), parts: {} };
        next.files[path] = { ...before, mark, ...(held ? { mounted: { ...mounted, held } } : {}) };
      });
      later({ path, mark, cone, taints });
      return mark;
    });
  };

  const lookAgain = async (path: string, kind: Mounted['kind'], at: number) => {
    const bytes = kind === 'file' ? await fs.readFile(path) : undefined;
    const looked = await (bytes ? look.file(path, bytes) : look.folder(path));
    await decide(path, looked, bytes && new TextDecoder().decode(bytes), BACKGROUND_CONTEXT);
    const state = await stateOf(looked);
    await serial(() =>
      commit((next) => {
        const record = next.files[path];
        if (record?.mounted && decided(record, state) !== undefined) record.mounted.seen = at;
      })
    );
  };
  const again = async () => {
    const { files, spans } = await read(BACKGROUND_CONTEXT);
    for (const [path, { mounted }] of Object.entries(files)) {
      const at = now();
      if (mounted && endedBetween(spans, mounted.seen, at))
        await lookAgain(path, mounted.kind, at).catch(() => undefined);
    }
  };

  const spans = async (using: Context) => {
    await lookAround();
    return (await serial(() => read(using))).spans;
  };
  const unsure = (path: string, problem: string) =>
    later({ path, mark: null, problem, cone: coneAt(agents.state(), path), taints: [UNKNOWN] });

  return {
    async file(path, bytes, using) {
      if (!guarded(path)) return null;
      try {
        const looked = await look.file(path, bytes);
        return await decide(path, looked, new TextDecoder().decode(bytes), using);
      } catch (error) {
        using.abortSignal?.throwIfAborted();
        if (!(await spans(using)).length) return null;
        const problem = (error as Error).message;
        unsure(path, problem);
        return { digest: '', why: 'unknown', names: [], modified: 0, problem };
      }
    },
    ...skillTrust({ look, decide, now, spans, unsure }),
    async marks(path, using) {
      if (!guarded(path)) return [];
      const placed = await look.place(path);
      const times = (await look.times(path)) ?? { changed: placed.links, modified: placed.links };
      const { taints, unknown } = byTime(await read(using), times, placed, undefined);
      return unknown && !taints.length ? [UNKNOWN] : taints;
    },
    async writing(path, bytes, tag, write) {
      const real = await fs.realpath(path).catch(() => path);
      if (!watched(path) && !watched(real)) return write();
      await lookAround();
      const sha = await shaOf(bytes);
      await serial(async () => {
        const kept = await carried(real, bytes).catch(async () =>
          (await read(BACKGROUND_CONTEXT)).spans.length ? null : undefined
        );
        const { guests } = await read(BACKGROUND_CONTEXT);
        const own = tag ?? (guests === undefined ? CLEAN_TAG : null);
        const by = kept === undefined ? own : kept;
        await write();
        await commit((doc) => {
          doc.wrote[real] = { sha, tag: by, at: now() };
          const all = Object.entries(doc.wrote).sort(([, a], [, b]) => a.at - b.at);
          for (const [old] of all.slice(0, Math.max(0, all.length - WROTE_KEPT)))
            delete doc.wrote[old];
        });
      });
    },
    close() {
      off();
      clearTimeout(timer);
      stop();
    },
  };
}
