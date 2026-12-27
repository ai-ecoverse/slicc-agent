const params = new URL(self.location.href).searchParams;
const at = new RegExp(params.get('at'));
const after = params.get('how') === 'after';
const moves = params.get('moves') !== 'no';
const channel = new BroadcastChannel('stopped-folder');
const paths = new WeakMap();
let stopped = false;

const pathOf = (handle) => paths.get(handle) ?? (handle.name === 'picked' ? '' : undefined);
const marked = (handle, parent) => {
  const dir = pathOf(parent);
  if (dir !== undefined) paths.set(handle, dir ? `${dir}/${handle.name}` : handle.name);
  return handle;
};
const never = () => new Promise(() => {});
const change = async (what, work) => {
  if (stopped) return never();
  if (!at.test(what)) return work();
  stopped = true;
  if (after) await work();
  channel.postMessage(what);
  return never();
};

const { prototype: directory } = FileSystemDirectoryHandle;
const { prototype: file } = FileSystemFileHandle;
const { removeEntry } = directory;
const { createWritable, move } = file;

for (const name of ['getFileHandle', 'getDirectoryHandle']) {
  const get = directory[name];
  directory[name] = async function (child, options) {
    const work = async () => marked(await get.call(this, child, options), this);
    const dir = pathOf(this);
    if (dir === undefined || !options?.create) return work();
    const known = await get.call(this, child).catch(() => undefined);
    return known ? marked(known, this) : change(`create ${dir}/${child}`, work);
  };
}
for (const name of ['values', 'entries', Symbol.asyncIterator]) {
  const list = directory[name];
  directory[name] = async function* () {
    for await (const one of list.call(this)) {
      marked(Array.isArray(one) ? one[1] : one, this);
      yield one;
    }
  };
}
directory.removeEntry = function (child, options) {
  const work = () => removeEntry.call(this, child, options);
  const dir = pathOf(this);
  return dir === undefined ? work() : change(`remove ${dir}/${child}`, work);
};
file.move = async function (to, name) {
  const work = () => move.call(this, to, name);
  const path = pathOf(this);
  if (path === undefined) return work();
  if (!moves) throw new DOMException('no moves here', 'NotSupportedError');
  const done = await change(`move ${path} to ${pathOf(to)}/${name}`, work);
  marked(this, to);
  return done;
};
file.createWritable = async function (options) {
  const writable = await createWritable.call(this, options);
  const path = pathOf(this);
  if (path === undefined) return writable;
  const write = writable.write.bind(writable);
  writable.write = (chunk) => change(`write ${path}`, () => write(chunk));
  return writable;
};
