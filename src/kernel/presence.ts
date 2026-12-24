import type { KernelClient } from './client.ts';

export type Presence = { uid: number | null; tags: string[]; strange: boolean };

export type Around = (present: readonly Presence[], from: number) => void;

export type Uids = ReadonlySet<number | null>;

export type Accounts = ReadonlyMap<string, { uid: number; home: string }>;

export type Held = Map<string, Set<number | null>>;

export const ANYONE: Uids = new Set([null]);

const CRON_TAGS = '/var/spool/cron/tags';
const TAGGED = /slicc-taint:[0-9a-f-]+/g;

type Files = Pick<KernelClient, 'fs'>;

export async function accountsOf({ fs }: Files): Promise<Accounts | null> {
  const text = await fs.readText('/etc/passwd').catch(() => null);
  if (text === null) return null;
  const rows = text.split('\n').map((line) => line.split(':'));
  return new Map(
    rows
      .filter((row) => row.length > 5)
      .map(([name, , uid, , , home]) => [
        name as string,
        { uid: Number(uid), home: home as string },
      ])
  );
}

export function merged(into: Held, tag: string, uid: number | null) {
  into.set(tag, (into.get(tag) ?? new Set()).add(uid));
}

export async function cronHeld({ fs }: Files, accounts: Accounts | null): Promise<Held | null> {
  const held: Held = new Map();
  let text: string;
  try {
    text = await fs.readText(CRON_TAGS);
  } catch (error) {
    return (error as { code?: unknown }).code === 'ENOENT' ? held : null;
  }
  let tables: [string, unknown][] = [['', text]];
  try {
    tables = Object.entries(JSON.parse(text));
  } catch {}
  for (const [user, jobs] of tables)
    for (const tag of JSON.stringify(jobs).match(TAGGED) ?? [])
      merged(held, tag, accounts?.get(user)?.uid ?? null);
  return held;
}

const GUEST = /^guest-[0-9a-f]{10}$/;

export const agentUids = (accounts: Accounts | null): Set<number> =>
  new Set(
    [...(accounts ?? [])]
      .filter(([name, { home }]) => home.startsWith('/home/') || GUEST.test(name))
      .map(([, { uid }]) => uid)
  );

export function agentsOnly(uids: readonly number[], accounts: Accounts | null): Set<number> {
  const agents = agentUids(accounts);
  return new Set(uids.filter((uid) => uid === 0 || !accounts || agents.has(uid)));
}

export function presentAt(tags: ReadonlyMap<string, Uids>, odd: ReadonlySet<number>): Presence[] {
  const byUid = new Map<number | null, Presence>();
  const at = (uid: number | null) => {
    const found = byUid.get(uid) ?? { uid, tags: [], strange: false };
    byUid.set(uid, found);
    return found;
  };
  for (const tag of [...tags.keys()].sort())
    for (const uid of tags.get(tag) as Uids) at(uid).tags.push(tag);
  for (const uid of odd) at(uid).strange = true;
  return [...byUid.values()].sort((a, b) => (a.uid ?? -1) - (b.uid ?? -1));
}
