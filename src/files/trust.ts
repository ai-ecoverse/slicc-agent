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
import { digestOf, type Looked, looker, type Part, shaOf } from './digest.ts';
import { type FileRecord, type FileTrust, FileTrustDoc, type Mark } from './doc.ts';
import { judging } from './judge.ts';
import { presenceLog, started } from './presence.ts';
import { guarded, type SkillTrust, skillTrust } from './skills.ts';
import { teller } from './tell.ts';

export const TEXT_KEPT = 64 * 1024;
export const WROTE_KEPT = 300;
export const NAMES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
const FOLDERS = [
  '/.pi/agent/skills/',
  '/.agents/skills/',
  '/.agents/plugins/',
  '/.pi/agent-memory/',
  '/.pi/agent/GELATIERE.md',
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
  const off = groups.around((present, from) => {
    void serial(() => presence.changed(present, from)).catch(() => undefined);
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

  const seenSince = async (
    doc: Readonly<FileTrust>,
    { parts, links }: Looked,
    cone: string,
    using: Context
  ): Promise<boolean> => {
    const changed = Math.max(links, ...parts.map((part) => part.changed ?? part.modified));
    if (changed >= (doc.since as number)) return false;
    const seats = Object.values((await harness.snapshot(GuestsDoc, using))?.seats ?? {});
    return seats.some((seat) => seat.agentId === cone && seat.createdAt <= changed);
  };

  const { later, stop } = teller(licks, agents);

  const decide = async (
    path: string,
    looked: Looked,
    text: string | undefined,
    using: Context
  ): Promise<Mark | null> => {
    const digest = await digestOf(looked.parts);
    const modified = Math.max(0, ...looked.parts.map((part) => part.modified));
    const decided = (kept: FileRecord | undefined): Mark | null | undefined => {
      if (!kept?.mark) return kept?.digest === digest ? null : undefined;
      return kept.mark.digest === digest && kept.mark.modified === modified ? kept.mark : undefined;
    };
    const known = decided((await read(using)).files[path]);
    if (known !== undefined) return known;
    await lookAround();
    return serial(async () => {
      const cone = coneAt(agents.state(), path);
      const doc = await read(using);
      const kept = doc.files[path];
      const settled = decided(kept);
      if (settled !== undefined) return settled;
      const verdict = await judge(doc, looked, kept, using);
      if (!verdict) {
        if (!kept && (await seenSince(doc, looked, cone, using))) {
          later({ path, mark: null, cone, taints: [UNKNOWN] });
        }
        const parts = Object.fromEntries(looked.parts.map(({ rel, sha }) => [rel, sha]));
        const small = text !== undefined && text.length <= TEXT_KEPT;
        await commit((next) => {
          next.files[path] = { digest, at: now(), parts, ...(small ? { text } : {}) };
        });
        return null;
      }
      const names = await namesOf(verdict.taints, using);
      const mark: Mark = { digest, why: verdict.why, names, modified };
      await commit((next) => {
        const before = next.files[path] ?? { digest: '', at: now(), parts: {} };
        next.files[path] = { ...before, mark };
      });
      later({ path, mark, cone, taints: verdict.taints });
      return mark;
    });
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
      stop();
    },
  };
}
