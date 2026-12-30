const HEADER = 4096;
const DATABASE = '/agent.sqlite';
const POOL_FILES = 6;
const PAGES = 6;

export function cutOff(moment, how) {
  const proto = FileSystemFileHandle.prototype;
  const create = proto.createSyncAccessHandle;
  const open = new Set();
  const seen = { saving: moment === 'start', pages: 0, headers: 0 };
  const cut = () => {
    if (how === 'close') for (const handle of open) handle.close();
    else {
      self.postMessage({ stopped: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  };
  const isDatabase = (read) => {
    const name = new Uint8Array(DATABASE.length + 1);
    read(name, { at: 0 });
    return new TextDecoder().decode(name) === `${DATABASE}\0`;
  };
  self.addEventListener('message', ({ data }) => {
    if (!data?.cutOff) return;
    cut();
    data.cutOff.postMessage(true);
  });
  proto.createSyncAccessHandle = async function (...args) {
    const handle = await create.apply(this, args);
    open.add(handle);
    const read = handle.read.bind(handle);
    const write = handle.write.bind(handle);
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
