const create = FileSystemFileHandle.prototype.createWritable;
const channel = new BroadcastChannel('streams');
FileSystemFileHandle.prototype.createWritable = function (...options) {
  channel.postMessage(`agent worker: ${this.name}`);
  return create.apply(this, options);
};
