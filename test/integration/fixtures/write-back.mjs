import { folders, helpers, tool } from './dreams.mjs';

export const KB = '/mnt/kb/wiki';

export const gate = () => {
  const CHANGES = ['mkdir', 'unlink', 'rmdir', 'rename', 'setattr'];
  const pathOf = ({ path, from, to }) => (from ? `${from} ${to}` : path);
  const asked = ({ op, name, body }) => {
    if (op === 'write') return 'write';
    if (op !== 'call') return undefined;
    const changes = CHANGES.includes(name) || (name === 'open' && (body.create || body.truncate));
    return changes ? `${name} ${pathOf(body)}` : undefined;
  };
  window.changes = [];
  window.created = [];
  window.holding = undefined;
  window.refuses = undefined;
  let release;
  window.heldAt = () => release !== undefined;
  window.letGo = () => {
    release?.();
    release = undefined;
  };
  const answered = async (data, inner) => {
    const what = asked(data);
    if (!what) return undefined;
    window.changes.push(what);
    if (data.name === 'open' && data.body.create && data.body.path.includes('/.slicc-dream'))
      window.created.push([data.body.path, data.body.owner.mode]);
    if (window.refuses?.test(what))
      return window.refusal ?? { code: 'EINVAL', message: 'the name is not allowed' };
    if (!window.holding || !new RegExp(window.holding.at).test(what)) return undefined;
    const { how } = window.holding;
    window.holding = undefined;
    await new Promise((resolve) => {
      release = resolve;
    });
    if (how === 'late') return undefined;
    if (how === 'after') inner.postMessage({ ...data, id: `after ${data.id}` });
    return { code: 'EIO', message: 'the linked computer stopped' };
  };
  window.linked = (connect) => {
    window.computer = connect;
    return async () => gated(await window.computer());
  };
  const gated = (grant) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = async ({ data }) => {
      const error = await answered(data, grant.port);
      if (error) port1.postMessage({ id: data.id, error });
      else grant.port.postMessage(data);
    };
    grant.port.onmessage = ({ data }) => {
      if (!String(data.id).startsWith('after ')) port1.postMessage(data);
    };
    grant.port.addEventListener('close', () => port1.close());
    return { ...grant, port: port2 };
  };
  window.fill = (files) => {
    const lines = Object.entries(files).map(
      ([path, text]) => `mkdir -p -- "$(dirname -- '${path}')" && printf '%s' '${text}' > '${path}'`
    );
    return window.sh(
      [`rm -rf ${window.kb} && mkdir -p ${window.kb} && cd ${window.kb}`, ...lines].join(' && '),
      'cone'
    );
  };
  const read = async (root) => {
    const script = `shopt -s globstar nullglob dotglob; cd ${root} 2>/dev/null && for path in **/*; do [ ! -f "$path" ] || printf '%s\\0%s\\0' "$path" "$(cat -- "$path")"; done`;
    const parts = (await window.sh(script)).stdout.split('\0');
    const files = {};
    for (let at = 0; at + 1 < parts.length; at += 2) files[parts[at]] = parts[at + 1];
    return files;
  };
  window.inFolder = () => read(window.kb);
  window.inSaved = async () => {
    const [dir] = (
      await window.sh('ls -d /var/lib/slicc/agent/dreams/*-saved-* | tail -n 1')
    ).stdout
      .trim()
      .split('\n');
    return dir ? read(`${dir}/files`) : {};
  };
  window.ended = () =>
    window.dreamt(`(?<![^])(?![^]*^(running|queued)\t)[^]*^\\w+\tcone\tkb `, { idle: true });
  window.dreamOnce = async (given) => {
    window.kb = given.kb;
    await window.bootFolder(given);
    await window.fill(given.files);
    window.refuses = given.refuses && new RegExp(given.refuses);
    await window.sh('memory dream', 'cone');
    await window.ended();
    const out = {
      row: await window.row(),
      folder: await window.inFolder(),
      saved: await window.inSaved(),
      listed: await window.dreams(),
    };
    await window.owner.release();
    return out;
  };
  window.row = async () =>
    (await window.dreams())
      .split('\n')
      .find((line) => /^\w+\tcone\tkb /.test(line))
      .split('\t')
      .filter((_part, at) => at === 0 || at === 4)
      .map((part) => part.replace(/\S+-saved-\d+/, 'SAVED'));
};

export const dreamOf = (command) => [tool('bash', { command }), { answer: 'Filed.' }];

export const opening =
  (chrome, ...inits) =>
  async (t, ...more) => {
    const page = await chrome.page(t);
    for (const init of [helpers, folders, gate, ...inits, ...more]) await page.init(init);
    await page.goto('/');
    return page;
  };

export const HOLDING_MV = [
  '#!/bin/bash',
  'PATH=/usr/bin',
  'case "$*" in *"$(< /tmp/hold)"*)',
  '  if [ ! -e /tmp/held ]; then echo $$ > /tmp/held; cat /tmp/gate; exit 1; fi',
  'esac',
  'exec mv "$@"',
].join('\n');

export const MIXED = {
  steps: dreamOf(
    'mv note-5.md moved.md; echo new > new.md; echo more >> old.md; rm gone.md; mv sub/Case.md sub/case.md'
  ),
  files: { 'note-5.md': 'five', 'old.md': 'old', 'gone.md': 'gone', 'sub/Case.md': 'case' },
  after: { 'moved.md': 'five', 'new.md': 'new', 'old.md': 'oldmore', 'sub/case.md': 'case' },
};

export const KEPT = 'Kept as changed in /mnt/kb/wiki during the dream:';
export const WAITS = 'So no old text was removed, and these are as before:';
export const SAVED =
  'The files as they were before are in SAVED for 30 days. The next dream files these turns again.';
