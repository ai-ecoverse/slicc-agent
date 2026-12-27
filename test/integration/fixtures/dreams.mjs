import { createHash } from 'node:crypto';

export const QUIET = { memory: { extract: false }, compaction: { idleMinutes: 0 } };

export const tool = (name, args) => ({ tool: { name, args } });

export const keyOf = (root) => createHash('sha256').update(root).digest('hex').slice(0, 10);

export const folderSettings = (commands, bundle = '/mnt/kb/wiki') =>
  [
    'mkdir -p /etc/slicc/agent /mnt/kb',
    `printf '%s' '${JSON.stringify({
      ...QUIET,
      dream: { idleMinutes: 0, memory: false, bundles: [bundle], allow: { commands } },
    })}' > /etc/slicc/agent/settings.json`,
  ].join(' && ');

export const helpers = () => {
  const dir = async (parts, create) => {
    let handle = await navigator.storage.getDirectory();
    for (const part of parts) handle = await handle.getDirectoryHandle(part, { create });
    return handle;
  };
  window.write = async (path, text) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    const writable = await (
      await (await dir(parts, true)).getFileHandle(name, { create: true })
    ).createWritable();
    await writable.write(text);
    await writable.close();
  };
  window.read = async (path) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    try {
      return await (await (await dir(parts, false)).getFileHandle(name))
        .getFile()
        .then((file) => file.text());
    } catch {
      return null;
    }
  };
  window.codes = {};
  window.asked = [];
  const asking = (call, name) => {
    if (!name?.startsWith('dream')) return;
    const code = window.codes[`${call} ${name}`];
    window.asked.push(`${call} ${name} ${code ?? 'ok'}`);
    const more = window.varying ? ` (${window.asked.length}, ${crypto.randomUUID()})` : '';
    if (code) throw Object.assign(new Error(`${call} was refused${more}`), { code });
  };
  window.boot = async (steps, users, prepare, extra = []) => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel(window.packages, {
      ...(users ? { users } : {}),
      ...(window.approve ? { approve: window.approve } : {}),
      ...window.folder,
    });
    window.kernel = kernel;
    window.sh = (command, user) =>
      kernel.run(
        ['bash', '-c', command],
        user ? { user, tag: JSON.stringify({ kind: 'user', where: 'terminal:1' }) } : {}
      );
    if (prepare) await window.sh(prepare);
    await window.beforeStart?.();
    const params = new URLSearchParams([
      ...steps.map((step) => ['step', JSON.stringify(step)]),
      ...extra,
    ]);
    window.connected = [];
    window.owner = await startTracked({
      worker: () => {
        window.worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
        return window.worker;
      },
      kernel: users
        ? {
            connect: async ({ user, agentId } = {}) => {
              window.connected.push([user, agentId]);
              asking('connect', agentId);
              const port = await kernel.connect(user ? { user, tag: agentId } : undefined);
              return window.guard?.(port, agentId) ?? port;
            },
            users: {
              mode: kernel.users.mode,
              add: async (spec) => {
                asking('add', spec.name);
                return kernel.users.add(spec);
              },
              remove: (...args) => kernel.users.remove(...args),
              list: () => kernel.users.list(),
            },
            groups: kernel.groups,
          }
        : { connect: () => kernel.connect() },
    });
    window.connection = await window.owner.connect();
    window.model = createAgentModel(window.connection, { storage: localStorage });
    window.agent = window.model.agent;
    await window.agent.ready();
  };
  window.requests = () =>
    new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => resolve(data.map((text) => JSON.parse(text)));
      window.worker.postMessage({ requests: channel.port2 }, [channel.port2]);
    });
  window.dreamRows = async () => (await window.sh('memory dreams')).stdout;
  const untimed = (rows) => rows.replace(/\tstart \d[^\t\n]*$/gm, '');
  window.dreams = async () => untimed(await window.dreamRows());
  const STATE = [
    'memory dreams',
    'shopt -s globstar nullglob',
    'cd /var/lib/slicc/agent/dreams 2>/dev/null || exit 0',
    'set -- **',
    'echo "$# paths"',
    'stat -c "%n %U %a" -- */* 2>/dev/null',
    'for lock in *.pid; do read -r pid < "$lock" && echo "$lock $pid"; done',
  ].join('\n');
  const moving = (what, reached, idle = false) => {
    let seen;
    return when(
      [every(200)],
      async () => {
        const state = untimed((await window.sh(STATE)).stdout);
        if (await reached(state)) return true;
        if (!idle && !/^(running|queued)\t/m.test(state)) throw new Error(`no ${what}:\n${state}`);
        if (state !== seen) stage(`${what}\n${state}`);
        seen = state;
        return false;
      },
      what
    );
  };
  window.dreamt = (pattern, { idle } = {}) =>
    moving(pattern, (state) => new RegExp(pattern, 'm').test(state), idle);
  window.atWork = (command, shown, what) =>
    moving(what, async () => (await window.sh(command)).stdout === shown);
  window.closeGate = (name) => window.sh(`mkfifo -m 666 /tmp/${name}`);
  window.openGate = (name) =>
    window.sh(`exec 3<>/tmp/${name}; rm /tmp/${name}; : > /tmp/${name}; exec 3>&-`);
  window.dreamResults = async () => {
    const rounds = [];
    for (const { messages } of await window.requests()) {
      if (!JSON.stringify(messages).includes('you were asked to dream')) continue;
      const results = messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => message.content.map((part) => part.text ?? '').join(''));
      if (!results.length) rounds.push([]);
      rounds[rounds.length - 1] = results;
    }
    return rounds;
  };
  window.licks = () =>
    window.agent
      .messages()
      .filter((message) => message.role === 'lick')
      .map(({ title }) => title);
};

export const folders = () => {
  window.bootFolder = async (given) => {
    const picked = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', {
      create: true,
    });
    window.pending = [];
    window.linked ??= (connect) => connect;
    window.folder = {
      requestDirectory: async () => picked,
      onMountPending: (medium) => window.pending.push(medium),
      ...(given.host
        ? {
            hostfs: window.linked(
              (await import('/hostfs-memory.js')).memoryFolder({ names: given.names })
            ),
          }
        : {}),
    };
    await window.boot(given.steps, 'enforce', given.prepare, given.extra);
    await when(
      [every(200)],
      async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0,
      'the cone user'
    );
    await window.kernel.users.add({ name: 'other' });
    await window.mountFolder(given);
  };
  window.mountFolder = async (given) => {
    const [uid, gid] = (await window.sh('id -u cone; id -g cone')).stdout.trim().split('\n');
    await window.kernel.mount({
      type: given.host ? 'hostfs' : 'fsa',
      source: given.host ? 'device/kb' : (given.source ?? 'none'),
      target: '/mnt/kb',
      options: { uid, gid, ...(given.host ? {} : { umask: given.umask ?? '077' }) },
    });
  };
};
