const packages = {
  'node_modules/@ai-ecoverse/wasm-bash/': ['package.json', 'bin/bash', 'bin/bash.wasm'],
  'node_modules/@ai-ecoverse/wasm-coreutils/': [
    'package.json',
    'bin/coreutils',
    'bin/coreutils.wasm',
  ],
};

async function walk(path) {
  let dir = await navigator.storage.getDirectory();
  for (const part of path.split('/').filter(Boolean))
    dir = await dir.getDirectoryHandle(part, { create: true });
  return dir;
}

export async function bootKernel(extra = {}, options = {}) {
  for (const [dir, names] of Object.entries({ ...packages, ...extra })) {
    for (const name of names) {
      const bytes = new Uint8Array(await (await fetch(`/${dir}${name}`)).arrayBuffer());
      const parts = `${dir}${name}`.split('/');
      const file = parts.pop();
      const handle = await (await walk(parts.join('/'))).getFileHandle(file, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
    }
  }
  const { createKernel } = await import('/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js');
  return createKernel({ root: await navigator.storage.getDirectory(), ...options });
}

const PROGRAMS = [
  '/bin',
  '/usr/bin',
  '/node_modules',
  '/opt/slicc',
  '/os/runtimes',
  '/usr/local/share/pnpm/global',
  '/usr/share/agent-plugins',
  '/usr/share/skills',
  '/usr/share/zoneinfo',
  '/var/lib/slicc/agent/prompts',
  '/var/lib/slicc/agent/skills',
  '/etc/group',
  '/etc/hostname',
  '/etc/localtime',
  '/etc/mtab',
  '/etc/os-release',
  '/etc/passwd',
  '/etc/profile',
  '/etc/profile.d/slicc-kernel.sh',
  '/etc/profile.d/slicc.sh',
  '/etc/resolv.conf',
  '/etc/ssl/certs',
];

export async function listed(kernel, { user, agentId }) {
  if (!/^guest:[0-9a-f]{10}$/.test(agentId ?? '') || !kernel.supports('connect-folders')) return {};
  const home = (await kernel.users.list()).find(({ name }) => name === user)?.home;
  return home ? { folders: [home, ...PROGRAMS] } : {};
}

export const agentSource = (kernel) => ({
  connect: async (options) => {
    if (!options?.user) return kernel.connect();
    const { agentId, ...rest } = options;
    const tag = JSON.stringify({ kind: 'agent', agentId });
    return kernel.connect({ ...rest, ...(await listed(kernel, options)), tag });
  },
  users: kernel.users,
  groups: kernel.groups,
  supports: (name) => name === 'mounts-agents-only' || kernel.supports(name),
});

const MARK = 'slicc-taint:';

export async function leftover(kernel, command, user = 'cone') {
  const { attachKernel } = await import('/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js');
  const client = await attachKernel(await kernel.connect());
  const marked = async () =>
    (await client.ps()).flatMap(({ tags }) => tags ?? []).find((tag) => tag.startsWith(MARK));
  let mark = await marked();
  for (let tries = 0; !mark && tries < 200; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    mark = await marked();
  }
  if (!mark) throw new Error("no program of a guest's run was seen");
  const agentId = `cone:${user}`;
  const { exited } = await client.spawn(['bash', '-c', command], {
    user,
    cwd: `/home/${user}`,
    env: { SLICC_AGENT: agentId },
    tag: [JSON.stringify({ kind: 'agent', agentId }), mark],
  });
  return { exited: exited.finally(() => client.close()) };
}
