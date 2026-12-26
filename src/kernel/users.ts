import type { PortEndpoint } from '../wire.ts';
import type { KernelClient } from './client.ts';

export interface KernelUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
  groups: number[];
  umask?: number;
}

export interface UserSpec {
  name: string;
  home?: string;
  groups?: string[];
  umask?: number;
  homeGroup?: string;
  homeMode?: number;
}

export type StorageUse = { limit: number; used: number };

export interface KernelUsers {
  add(spec: UserSpec): Promise<KernelUser>;
  remove(name: string, options?: { keepHome?: boolean }): Promise<boolean>;
  list(): Promise<KernelUser[]>;
  quota?(name: string): Promise<StorageUse | null | undefined>;
  mode?: string;
}

export type Closed = { closed: boolean; why?: string };

export interface KernelGuests {
  closed(name: string): Promise<Closed>;
}

export interface KernelGroup {
  name: string;
  gid: number;
  members: string[];
}

export interface KernelGroups {
  list(): Promise<KernelGroup[]>;
  addMember(group: string, user: string): Promise<unknown>;
  removeMember(group: string, user: string): Promise<unknown>;
}

export interface Limits {
  sudo?: false;
  spawn?: false;
  readonly?: true;
}

export interface UserConnect extends Limits {
  user?: string;
  agentId?: string;
}

export interface KernelSource {
  connect(options?: UserConnect): Promise<Transferable>;
  users?: KernelUsers;
  groups?: KernelGroups;
  guests?: KernelGuests;
  supports?(name: string): boolean;
}

export interface KernelAdmin {
  connect(options: UserConnect): Promise<MessagePort>;
  supports(name: string): Promise<boolean>;
  users: KernelUsers;
  groups: KernelGroups;
  guests: KernelGuests;
  close(): void;
}

type Op =
  | 'connect'
  | 'supports'
  | 'users.add'
  | 'users.remove'
  | 'users.list'
  | 'users.quota'
  | 'guests.closed'
  | 'groups.list'
  | 'groups.addMember'
  | 'groups.removeMember';
type Call = { id: number; op: Op; args: unknown[] };
type Reply = { id: number; value?: unknown; error?: { message: string; code?: string } };

function failure(error: unknown): { message: string; code?: string } {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { message, code } : { message };
}

const missing = (what: string) =>
  Object.assign(new Error(`this kernel has no ${what}`), { code: 'ENOSYS' });

function grouped(groups: KernelGroups | undefined, call: Call): Promise<unknown> {
  if (!groups) throw missing('groups');
  const [group, user] = call.args as [string, string];
  if (call.op === 'groups.addMember') return groups.addMember(group, user);
  if (call.op === 'groups.removeMember') return groups.removeMember(group, user);
  return groups.list();
}

async function perform(source: KernelSource, call: Call): Promise<unknown> {
  const users = source.users;
  if (call.op === 'connect') return source.connect(call.args[0] as UserConnect);
  if (call.op === 'supports') return source.supports?.(call.args[0] as string) === true;
  if (call.op.startsWith('groups.')) return grouped(source.groups, call);
  if (call.op === 'guests.closed') {
    if (!source.guests) throw missing('guests');
    return source.guests.closed(call.args[0] as string);
  }
  if (!users) throw missing('users');
  if (call.op === 'users.add') return users.add(call.args[0] as UserSpec);
  if (call.op === 'users.remove')
    return users.remove(call.args[0] as string, call.args[1] as { keepHome?: boolean });
  if (call.op === 'users.quota') return users.quota?.(call.args[0] as string) ?? null;
  return users.list();
}

export function serveAdmin(port: PortEndpoint, source: KernelSource): void {
  port.addEventListener('message', (event: MessageEvent) => {
    const call = event.data as Call;
    perform(source, call).then(
      (value) => {
        const transfer = call.op === 'connect' ? [value as Transferable] : [];
        port.postMessage({ id: call.id, value } satisfies Reply, transfer);
      },
      (error: unknown) => port.postMessage({ id: call.id, error: failure(error) } satisfies Reply)
    );
  });
  port.start?.();
}

export function adminOver(port: PortEndpoint): KernelAdmin {
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 0;
  let shut = false;
  port.addEventListener('message', (event: MessageEvent) => {
    const reply = event.data as Reply;
    const waiting = pending.get(reply.id);
    if (!waiting) return;
    pending.delete(reply.id);
    if (reply.error) waiting.reject(Object.assign(new Error(reply.error.message), reply.error));
    else waiting.resolve(reply.value);
  });
  port.start?.();
  const call = <T>(op: Op, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      if (shut) {
        reject(new Error('the kernel admin closed'));
        return;
      }
      const id = ++next;
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      port.postMessage({ id, op, args } satisfies Call);
    });
  return {
    connect: (options) => call<MessagePort>('connect', options),
    supports: async (name) => (await call<unknown>('supports', name)) === true,
    users: {
      add: (spec) => call<KernelUser>('users.add', spec),
      remove: (name, options) => call<boolean>('users.remove', name, options),
      list: () => call<KernelUser[]>('users.list'),
      quota: (name) => call<StorageUse | null>('users.quota', name),
    },
    guests: { closed: (name) => call<Closed>('guests.closed', name) },
    groups: {
      list: () => call<KernelGroup[]>('groups.list'),
      addMember: (group, user) => call('groups.addMember', group, user),
      removeMember: (group, user) => call('groups.removeMember', group, user),
    },
    close() {
      shut = true;
      for (const waiting of pending.values()) waiting.reject(new Error('the kernel admin closed'));
      pending.clear();
      port.close?.();
    },
  };
}

export type UserClient = KernelClient & {
  close?(options?: { kill?: boolean }): unknown;
  closed?: Promise<unknown>;
};

export interface UserClients {
  readonly users: KernelUsers;
  readonly groups: KernelGroups;
  readonly guests: KernelGuests;
  supports(name: string): Promise<boolean>;
  client(agentId: string, user: string, limits?: Limits): Promise<UserClient>;
  drop(agentId: string): Promise<void>;
  close(): Promise<void>;
}

type Held = { user: string; client: Promise<UserClient> };

export function userClients(
  admin: KernelAdmin,
  attach: (port: MessagePort) => Promise<UserClient>
): UserClients {
  const held = new Map<string, Held>();
  const forget = (agentId: string, entry: Held) => {
    if (held.get(agentId) === entry) held.delete(agentId);
  };
  const end = async (entry: Held, kill: boolean) => {
    const client = await entry.client.catch(() => undefined);
    await client?.close?.({ kill });
  };
  return {
    users: admin.users,
    groups: admin.groups,
    guests: admin.guests,
    supports: (name) => admin.supports(name),
    client(agentId, user, limits = {}) {
      const known = held.get(agentId);
      if (known?.user === user) return known.client;
      if (known) void end(known, true);
      const entry: Held = {
        user,
        client: admin.connect({ user, agentId, ...limits }).then(attach),
      };
      held.set(agentId, entry);
      entry.client.then(
        (client) =>
          client.closed?.then(
            () => forget(agentId, entry),
            () => forget(agentId, entry)
          ),
        () => forget(agentId, entry)
      );
      return entry.client;
    },
    async drop(agentId) {
      const entry = held.get(agentId);
      if (!entry) return;
      held.delete(agentId);
      await end(entry, true);
    },
    async close() {
      const entries = [...held.values()];
      held.clear();
      await Promise.all(entries.map((entry) => end(entry, false)));
      admin.close();
    },
  };
}
