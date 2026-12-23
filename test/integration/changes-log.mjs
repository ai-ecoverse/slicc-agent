const say = (what, ...values) =>
  `console.warn('DBGX ${what}', Date.now(), JSON.stringify([${values.join(', ')}]));`;
const short =
  '(x) => [x.path, x.status, x.kind, x.before, x.after, x.revision?.slice(0, 8) ?? null]';

const EDITS = {
  'index.ts': [
    [
      '      if (!repo || !item || item.revision !== row.revision) {\n',
      `      if (!repo || !item || item.revision !== row.revision) {\n        ${say('stale', "!repo ? 'no repo' : !current ? 'status failed' : !item ? 'row gone' : 'revision different'", `(current ?? []).map(${short})`, `(${short})(row)`)}\n`,
    ],
    [
      '      const row = panel.resolve(handle);\n',
      `      ${say('click', 'handle', 'panel.view.value.changes.map((x) => [x.path, x.handle])')}\n      const row = panel.resolve(handle);\n`,
    ],
    [
      '    panel.load({ unavailable: live.length ? null : NO_REPO, changes });',
      `    ${say('scan', 'live', `changes.map(${short})`)}\n    panel.load({ unavailable: live.length ? null : NO_REPO, changes });`,
    ],
    ['      if (!found) {\n', `      if (!found) {\n        ${say('no status', 'repo')}\n`],
    [
      '        if (!paths || rediscovers(paths, known)) repos = null;\n',
      `        if (!paths || rediscovers(paths, known)) {\n          ${say('rediscover', 'change')}\n          repos = null;\n        }\n`,
    ],
    [
      '    repos ??= await discover(options, places, context);\n',
      `    if (!repos) {\n      repos = await discover(options, places, context);\n      ${say('discovered', 'repos')}\n    }\n`,
    ],
  ],
  'git.ts': [
    [
      '  const ran = await env.exec(\n',
      '  const began = Date.now();\n  const ran = await env.exec(\n',
    ],
    [
      '  return ran.ok\n    ? { code',
      `  if (!ran.ok || ran.value.exitCode) ${say('failed', 'Date.now() - began', 'command', 'ran.ok ? ran.value : ran.error.message', 'err')}\n  return ran.ok\n    ? { code`,
    ],
  ],
  'panel.ts': [
    [
      '    if (!raw?.revision) throw new Error(STALE);\n',
      `    if (!raw?.revision) {\n      ${say('unknown handle', 'handle', "raw ? 'unreadable' : 'not in the panel'", '[...this.#actions.values()].map((x) => x.path)')}\n      throw new Error(STALE);\n    }\n`,
    ],
    [
      '        if (!page) this.#signature = ',
      `        if (!page) ${say('masked')}\n        if (!page) this.#signature = `,
    ],
  ],
};

export function logged(path, source) {
  let out = source;
  for (const [from, to] of EDITS[path.slice(path.lastIndexOf('/') + 1)]) {
    if (out.split(from).length !== 2) throw new Error(`no single ${from} in ${path}`);
    out = out.replace(from, () => to);
  }
  return out;
}
