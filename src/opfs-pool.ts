import { openSync, writeAll } from './opfs-sync.ts';

export interface PoolAccess {
  root?: () => Promise<FileSystemDirectoryHandle>;
  locks?: LockManager;
  attempts?: number;
  delayMs?: number;
}

const names = new Map<string, string>();

export function vfsName(directory: string): string {
  let name = names.get(directory);
  if (!name) {
    name = `slicc-agent-${names.size}`;
    names.set(directory, name);
  }
  return name;
}

export function holdLock(locks: LockManager, name: string): Promise<() => void> {
  return new Promise((acquired, failed) => {
    locks
      .request(name, { mode: 'exclusive' }, () => new Promise<void>((release) => acquired(release)))
      .catch(failed);
  });
}

const opfsRoot = () => navigator.storage.getDirectory();

export async function opfsDirectory(
  root: FileSystemDirectoryHandle,
  path: string
): Promise<FileSystemDirectoryHandle | undefined> {
  let dir = root;
  try {
    for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part);
  } catch {
    return undefined;
  }
  return dir;
}

export async function opfsFile(
  path: string,
  root: () => Promise<FileSystemDirectoryHandle> = opfsRoot
): Promise<File | undefined> {
  const at = path.lastIndexOf('/');
  const dir = await Promise.resolve()
    .then(root)
    .then(
      (handle) => opfsDirectory(handle, path.slice(0, at)),
      () => undefined
    );
  return dir
    ?.getFileHandle(path.slice(at + 1))
    .then((handle) => handle.getFile())
    .catch(() => undefined);
}

async function acquirable(dir: FileSystemDirectoryHandle): Promise<boolean> {
  for await (const handle of dir.values()) {
    if (handle.kind !== 'file') continue;
    try {
      (await openSync(handle as FileSystemFileHandle)).close();
    } catch {
      return false;
    }
  }
  return true;
}

const pause = (ms: number) => new Promise((resume) => setTimeout(resume, ms));

export async function settlePool(directory: string, access: PoolAccess = {}): Promise<void> {
  const root = await (access.root ?? opfsRoot)();
  const dir = await opfsDirectory(root, `${directory}/.opaque`);
  if (!dir) return;
  const attempts = access.attempts ?? 50;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await acquirable(dir)) return;
    if (attempt < attempts) await pause(access.delayMs ?? 100);
  }
  throw new Error(`SQLite pool ${directory} is still in use by another worker`);
}

export const PROFILE = 1;

const NEXT = '.next';

export interface Profile {
  durableSchema: number;
  profile: number;
  agent: string;
}

export function profilePath(directory: string): string {
  return `${directory.replace(/\/+$/, '')}-profile.json`;
}

async function profileText(dir: FileSystemDirectoryHandle, name: string): Promise<string> {
  const file = await dir.getFileHandle(name).catch((error: Error) => {
    if (error.name === 'NotFoundError') return undefined;
    throw error;
  });
  const text = file?.getFile().then((found) => found.text());
  return text?.catch(() => '') ?? '';
}

function readProfile(text: string): Partial<Profile> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<Profile>) : {};
  } catch {
    return {};
  }
}

const kept = (known: unknown, mine: number): number =>
  typeof known === 'number' && Number.isInteger(known) && known > mine ? known : mine;

interface Movable {
  move(dir: FileSystemDirectoryHandle, name: string): Promise<void>;
}

async function replaced(dir: FileSystemDirectoryHandle, name: string, text: string) {
  const next = await dir.getFileHandle(`${name}${NEXT}`, { create: true });
  const file = await openSync(next);
  try {
    file.truncate(0);
    writeAll(file, new TextEncoder().encode(text), 0);
    file.flush();
  } finally {
    file.close();
  }
  await (next as unknown as Movable).move(dir, name);
}

async function streamed(dir: FileSystemDirectoryHandle, name: string, text: string) {
  const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await writable.write(text);
  await writable.close();
}

export async function writeProfile(
  directory: string,
  durableSchema: number,
  agent: string,
  access: PoolAccess = {}
): Promise<Profile> {
  const path = profilePath(directory);
  const at = path.lastIndexOf('/');
  let dir = await (access.root ?? opfsRoot)();
  for (const part of path.slice(0, at).split('/').filter(Boolean))
    dir = await dir.getDirectoryHandle(part, { create: true });
  const name = path.slice(at + 1);
  const before = await profileText(dir, name);
  const known = readProfile(before);
  const profile = {
    durableSchema: kept(known.durableSchema, durableSchema),
    profile: kept(known.profile, PROFILE),
    agent,
  };
  const text = `${JSON.stringify(profile)}\n`;
  if (text !== before) await replaced(dir, name, text).catch(() => streamed(dir, name, text));
  await dir.removeEntry(`${name}${NEXT}`).catch(() => undefined);
  return profile;
}
