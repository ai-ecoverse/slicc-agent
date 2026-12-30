const HEADER = 4096;
const DATABASE = '/agent.sqlite';
const JOURNAL = `${DATABASE}-journal`;
const SAVES = 2;
const POOL_FILES = 6;
const PAGES = 6;

export function cutOff(moment, how) {
  const proto = FileSystemFileHandle.prototype;
  const create = proto.createSyncAccessHandle;
  const open = new Set();
  const seen = { saving: moment === 'start', pages: 0, headers: 0, saves: 0 };
  const cut = () => {
    if (how === 'close') for (const handle of open) handle.close();
    else {
      self.postMessage({ stopped: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  };
  const isFile = (read, path) => {
    const name = new Uint8Array(path.length + 1);
    read(name, { at: 0 });
    return new TextDecoder().decode(name) === `${path}\0`;
  };
  const isDatabase = (read) => isFile(read, DATABASE);
  let asked;
  const cutAsked = () => {
    cut();
    asked.postMessage(true);
    asked = undefined;
  };
  self.addEventListener('message', ({ data }) => {
    if (!data?.cutOff) return;
    asked = data.cutOff;
    seen.saves = 0;
    if (moment === 'asked') cutAsked();
  });
  proto.createSyncAccessHandle = async function (...args) {
    const handle = await create.apply(this, args);
    open.add(handle);
    const read = handle.read.bind(handle);
    const write = handle.write.bind(handle);
    const flush = handle.flush.bind(handle);
    handle.flush = () => {
      flush();
      if (!asked || handle.getSize() !== HEADER || !isFile(read, JOURNAL)) return;
      seen.saves += 1;
      if (seen.saves === SAVES) cutAsked();
    };
    handle.read = (data, options) => {
      if (options.at === 0) {
        seen.headers += 1;
        if (moment === 'header' && seen.headers === POOL_FILES) cut();
        if (moment === 'short' && isDatabase(read)) return 0;
      }
      return read(data, options);
    };
    handle.write = (data, options) => {
      if (options.at === 0) {
        if (moment === 'making') cut();
      } else if (options.at >= HEADER && seen.saving && isDatabase(read)) {
        seen.pages += 1;
        if ((moment === 'page' || moment === 'start') && seen.pages === PAGES) cut();
      }
      return write(data, options);
    };
    return handle;
  };
  return () => {
    seen.saving = true;
  };
}
