import { serveHostfsPort } from '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js';

const PING_MS = 15_000;
const fail = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });
const namesOf = (path) => path.split('/').filter(Boolean);
const MODES = { directory: 0o40755, file: 0o100644, symlink: 0o120777 };

const FOLDS = {
  exact: (name) => name,
  case: (name) => name.toUpperCase().toLowerCase(),
  'case and form': (name) => name.normalize('NFD').toUpperCase().toLowerCase().normalize('NFD'),
};

function folder(keyOf) {
  const kept = new Map();
  return {
    get: (name) => kept.get(keyOf(name))?.entry,
    has: (name) => kept.has(keyOf(name)),
    set: (name, entry) =>
      void kept.set(keyOf(name), { name: kept.get(keyOf(name))?.name ?? name, entry }),
    delete: (name) => kept.delete(keyOf(name)),
    list: () => [...kept.values()],
    get size() {
      return kept.size;
    },
  };
}

export function memoryFolder({ names = 'exact', rights = false, from = 1000 } = {}) {
  const entriesOf = () => folder(FOLDS[names]);
  let made = from;
  const node = (kind, more = {}) => ({ kind, ino: ++made, mtime: Date.now(), ...more });
  const root = node('directory', { entries: entriesOf() });
  const handles = new Map();
  const at = (names, path) => {
    let found = root;
    for (const name of names) {
      if (found.kind !== 'directory') throw fail('ENOTDIR', path);
      found = found.entries.get(name);
      if (!found) throw fail('ENOENT', path);
    }
    return found;
  };
  const find = (path) => at(namesOf(path), path);
  const spot = (path) => {
    const names = namesOf(path);
    const name = names.pop();
    return { name, entries: at(names, path).entries };
  };
  const add = (path, entry) => {
    const { name, entries } = spot(path);
    if (entries.has(name)) throw fail('EEXIST', path);
    entries.set(name, entry);
    return entry;
  };
  const attrOf = ({ kind, ino, mtime, mode, bytes, target }) => ({
    kind,
    ino,
    mtime,
    mode: mode ?? MODES[kind],
    size: bytes?.length ?? target?.length ?? 0,
    ...(kind === 'directory' ? { directoryKey: `d${ino}` } : {}),
  });
  const ops = {
    stat: ({ path }) => attrOf(find(path)),
    list: ({ path }) => ({
      entries: find(path)
        .entries.list()
        .map(({ name, entry }) => ({ name, attr: attrOf(entry) })),
    }),
    mkdir: ({ path, parent }) => {
      if (parent !== undefined && `d${at(namesOf(path).slice(0, -1), path).ino}` !== parent)
        throw fail('ESTALE', path);
      add(path, node('directory', { entries: entriesOf() }));
    },
    symlink: ({ target, path }) => void add(path, node('symlink', { target })),
    readlink({ path }) {
      const { kind, target } = find(path);
      if (kind !== 'symlink') throw fail('EINVAL', path);
      return { target };
    },
    unlink({ path }) {
      const { name, entries } = spot(path);
      if (!entries.delete(name)) throw fail('ENOENT', path);
    },
    rmdir({ path }) {
      if (find(path).entries.size) throw fail('ENOTEMPTY', path);
      ops.unlink({ path });
    },
    rename({ from, to }) {
      const moved = find(from);
      ops.unlink({ path: from });
      const { name, entries } = spot(to);
      entries.set(name, moved);
    },
    setattr({ path, mode, mtime }) {
      Object.assign(
        find(path),
        mode === undefined
          ? {}
          : { mode: rights ? (MODES[find(path).kind] & ~0o777) | (mode & 0o777) : mode },
        mtime ? { mtime } : {}
      );
    },
    open({ path, write, create, truncate, exclusive, mode = 0o666 }) {
      const { name, entries } = spot(path);
      const known = entries.get(name);
      if (known && exclusive) throw fail('EEXIST', path);
      if (!known && !create) throw fail('ENOENT', path);
      const file =
        known ??
        add(
          path,
          node('file', {
            bytes: new Uint8Array(),
            ...(rights ? { mode: 0o100000 | (mode & 0o755) } : {}),
          })
        );
      if (file.kind !== 'file') throw fail('EISDIR', path);
      if (write && truncate) file.bytes = new Uint8Array();
      handles.set(++made, file);
      return { fh: made, attr: attrOf(file), created: !known };
    },
    release: ({ fh }) => void handles.delete(fh),
    statfs: () => ({ bsize: 4096, blocks: 1 << 20, bfree: 1 << 20 }),
  };
  const written = [];
  const capabilities = { checkedMkdir: true, ...(rights ? { chmod: true } : {}) };
  let away = false;
  const held = new Map();
  const links = new Set();
  const connect = async () => {
    if (away) throw fail('ENOTCONN', 'the linked computer');
    const { port1, port2 } = new MessageChannel();
    const stop = serveHostfsPort(port2, {
      capabilities,
      token: 'memory',
      maxIo: 1 << 20,
      async call(op, body = {}) {
        if (!ops[op]) throw fail('ENOSYS', op);
        const waiting = op === 'open' && held.get(namesOf(body.path).at(-1));
        if (waiting) {
          waiting.reached.resolve();
          await waiting.going.promise;
        }
        return ops[op](body) ?? {};
      },
      read: async (fh, offset, size) => handles.get(fh).bytes.slice(offset, offset + size),
      async write(fh, offset, bytes) {
        if (connect.full) throw fail('ENOSPC', 'the linked computer');
        const file = handles.get(fh);
        if (rights) written.push((file.mode & 0o777).toString(8));
        const all = new Uint8Array(Math.max(file.bytes.length, offset + bytes.length));
        all.set(file.bytes);
        all.set(bytes, offset);
        Object.assign(file, { bytes: all, mtime: Date.now() });
      },
      watch: (signal, onEvent, onOpen) =>
        new Promise((resolve) => {
          const alive = setInterval(() => onEvent({ ping: 1 }), PING_MS);
          const end = () => {
            clearInterval(alive);
            links.delete(stop);
            resolve();
          };
          signal.addEventListener('abort', end, { once: true });
          links.add(stop);
          onOpen();
        }),
    });
    return { port: port1, token: 'memory', capabilities };
  };
  return Object.assign(connect, {
    written,
    rightsOf: (path) => (find(path).mode & 0o777).toString(8),
    leave() {
      away = true;
      for (const stop of [...links]) stop();
    },
    comeBack() {
      away = false;
    },
    hold(name) {
      const waiting = { reached: Promise.withResolvers(), going: Promise.withResolvers() };
      held.set(name, waiting);
      return {
        reached: waiting.reached.promise,
        go() {
          held.delete(name);
          waiting.going.resolve();
        },
      };
    },
  });
}
