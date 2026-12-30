const params = new URL(self.location.href).searchParams;
const { createSyncAccessHandle, move } = FileSystemFileHandle.prototype;
const ours = (handle) => handle.name.includes('-profile.json');
const cut = () => {
  self.postMessage({ cut: true });
  for (;;);
};

FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...options) {
  const file = await createSyncAccessHandle.apply(this, options);
  if (!ours(this)) return file;
  self.postMessage({ opened: this.name });
  const write = file.write.bind(file);
  file.write = (bytes, at) => {
    if (params.get('cut') !== 'write') return write(bytes, at);
    write(bytes.subarray(0, bytes.length / 2), at);
    file.flush();
    return cut();
  };
  return file;
};

FileSystemFileHandle.prototype.move = function (...to) {
  if (ours(this) && params.get('cut') === 'move') cut();
  return move.apply(this, to);
};

const { createWritable } = FileSystemFileHandle.prototype;
FileSystemFileHandle.prototype.createWritable = function (...options) {
  if (ours(this)) self.postMessage({ streamed: this.name });
  return createWritable.apply(this, options);
};
