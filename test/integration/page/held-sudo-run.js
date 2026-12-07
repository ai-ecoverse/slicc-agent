const channel = new BroadcastChannel('held-sudo-run');
const queued = new Map();
const told = new WeakSet();
const holders = new Map();
const tags = new WeakMap();
channel.addEventListener('message', ({ data }) => {
  if (data !== 'go') return;
  for (const [port, calls] of [...queued]) {
    queued.delete(port);
    for (const call of calls) call();
  }
});
const hold = (port, call) => {
  const calls = queued.get(port) ?? [];
  calls.push(call);
  queued.set(port, calls);
};
const listen = MessagePort.prototype.addEventListener;
MessagePort.prototype.addEventListener = function (type, listener, ...rest) {
  if ((type !== 'message' && type !== 'close') || typeof listener !== 'function')
    return listen.call(this, type, listener, ...rest);
  return listen.call(
    this,
    type,
    function (event) {
      const run = () => listener.call(this, event);
      if (type === 'message' && typeof event.data?.hello?.lock === 'string')
        holders.set(event.data.hello.lock, this);
      if (type === 'message' && event.data?.op === 'sudo-run') {
        if (!told.has(event)) channel.postMessage({ held: event.data.options?.tag });
        told.add(event);
        tags.set(this, event.data.options?.tag);
        return hold(this, run);
      }
      if (queued.has(this)) return hold(this, run);
      return run();
    },
    ...rest
  );
};
const request = LockManager.prototype.request;
LockManager.prototype.request = function (name, ...rest) {
  const callback = rest.pop();
  const port = holders.get(name);
  if (!port || typeof callback !== 'function') return request.call(this, name, ...rest, callback);
  return request.call(this, name, ...rest, (lock) => {
    if (!queued.has(port)) return callback(lock);
    channel.postMessage({ gone: tags.get(port) });
    return new Promise((resolve) => hold(port, () => resolve(Promise.try(callback, lock))));
  });
};
