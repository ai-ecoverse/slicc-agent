import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { type Agents, live } from '../agents.ts';
import { whyText } from '../files/tell.ts';
import type { Trust } from '../files/trust.ts';
import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';
import { cleanTag, taintTag } from '../guests/tags.ts';
import type { TaggedExecOptions } from '../kernel/exec.ts';
import { CLEAN_TAG } from '../kernel/sightings.ts';
import { ROOT_USER } from '../layout.ts';
import { installJobs, readTable, relickJobs, scheduleOf, sendCommand } from '../licks/crontab.ts';
import type { Licks } from '../licks/licks.ts';
import type { Skipped } from '../memory/context.ts';
import { missingRole, type Roles } from '../roles/roles.ts';
import type { Scoops } from '../scoops/service.ts';
import { skillFromText } from '../skills/skills.ts';
import type { Intercepted } from '../sprinkles/index.ts';
import {
  CATALOG_BASE,
  CATALOG_DIR,
  type Fetcher,
  merge,
  PROFILE,
  type Profile,
  parseSkills,
  parseUseCases,
  profileOf,
  type Sheet,
  score,
  sheet,
  slugifyCompany,
} from './catalog.ts';
import {
  fold,
  marksOf,
  open,
  readStore,
  STORE,
  type Suggestion,
  storeOf,
  validate,
  writeStore,
} from './store.ts';

export type Answer = { code: number; out: string };

export const ROLE = 'gelatiere';
export const SPRINKLE = 'suggestions';
export const PROCEDURE = 'packages/vfs-root/gelatiere/GELATIERE.md';
export const SCHEDULE = '0 3 * * *';

export interface GelatiereAttach {
  harness: Pick<Harness, 'commit'>;
  agents: Agents;
  licks: Licks;
  env: ExecutionEnv;
  home: string;
  trust: Pick<Trust, 'file' | 'writing'>;
  scoops: Scoops;
  roles: (context: Context) => Promise<Roles>;
  assets?: (path: string) => Promise<string>;
  now?: () => number;
  fetch?: Fetcher;
  catalog?: string;
  skills?: () => readonly { name: string }[];
  files?: ExecutionEnv | null;
  profile?: string;
  shared?: string;
  as?: (caller: string | null, context: Context) => Promise<Caller | undefined>;
  cronUser?: (folder: string) => Promise<string>;
}

export interface Caller {
  env: ExecutionEnv;
  home: string;
}

export interface GelatiereRuntime {
  command(
    argv: readonly string[],
    caller: string | null,
    context: Context,
    taints?: readonly InheritedTaint[]
  ): Promise<Answer>;
  intercept(action: string, data: unknown, context: Context): Promise<Intercepted>;
  held(context: Context): Promise<Skipped | undefined>;
  readonly seeded: Promise<Seeded>;
}

export const USAGE = `usage:
  gelatiere init            start the gelatiere scoop and its nightly crontab line
  gelatiere run             ask the gelatiere for a pass now
  gelatiere suggest <file>  fold a JSON array of suggestions into the store
  gelatiere deliver         lick each cone with the suggestions that are new for it
  gelatiere catalog [--refresh] [--all] [--json]
                            rank the www.sliccy.com skill and use-case catalog for this user
  gelatiere install <id>    install a suggested skill with upskill into ~/.pi/agent/skills
  gelatiere list [--all] [--json]
  gelatiere dismiss <id>    mark a suggestion as not wanted
  gelatiere status

The store is ${STORE}; the suggestions sprinkle shows it.
`;

export const PASS = 'Nightly pass: read ~/.pi/agent/GELATIERE.md and follow it.';

function handleOf(agents: Agents): string | undefined {
  const found = Object.entries(agents.state().scoops).find(
    ([, record]) => record.role === ROLE && live(record)
  );
  return found?.[1].folder;
}

function row(item: Suggestion): string {
  const state = item.takenAt ? 'taken' : item.dismissedAt ? 'dismissed' : 'open';
  const from = marksOf(item).length ? " (from a guest's run)" : '';
  return `${item.id}\t${item.kind}\t${state}\t${item.title}${from}`;
}

type G = {
  serial: <T>(work: () => Promise<T>) => Promise<T>;
  options: GelatiereAttach;
  now: () => number;
  procedure: string;
  pending: string;
  load: (context: Context) => Promise<Suggestion[]>;
  mark: (id: string, field: 'dismissedAt' | 'takenAt', context: Context) => Promise<boolean>;
  files: ExecutionEnv | null;
  caller: string | null;
  taints: readonly InheritedTaint[];
  store: string;
  catalog: string;
};

const carried = (taints: readonly InheritedTaint[]) =>
  taints.length ? { taints: distinctTaints(taints) } : {};

async function callerOf(g: G, context: Context): Promise<Caller | undefined> {
  const { as, env, home } = g.options;
  return as ? as(g.caller, context) : { env, home };
}

const fail = (out: string): Answer => ({ code: 1, out: `gelatiere: ${out}\n` });

const unresolved = (g: G): Answer =>
  fail(`can't find the environment of ${g.caller}, so nothing ran`);

async function cronUserOf(g: G, handle: string): Promise<string> {
  return (await g.options.cronUser?.(handle)) ?? ROOT_USER;
}

async function schedule(g: G, handle: string, context: Context): Promise<string | undefined> {
  const command = sendCommand(`scoop:${handle}`, PASS);
  const user = await cronUserOf(g, handle);
  const job = { name: ROLE, schedule: SCHEDULE, command };
  const problems = await installJobs(g.options.env, user, [job], context);
  return problems.length ? problems.map((problem) => problem.error).join('; ') : undefined;
}

async function relick(g: G, context: Context): Promise<void> {
  const handle = handleOf(g.options.agents);
  if (!handle) return;
  const job = { name: ROLE, schedule: SCHEDULE, target: `scoop:${handle}` as const, message: PASS };
  await relickJobs(g.options.env, await cronUserOf(g, handle), [{ ...job, line: 0 }], context);
}

export const SHIPPED = [
  '53bc19daa486dec24116d8cf0558a498d8476dc4e18874f8a3e9ccb9defb15bd',
  '1c16654b93bc01179a71ec907919f45132b2e9f1a9ac331b213655c66387b4e5',
  '3bdd8ae18831c37996413cb0277df7141fcd0dff2d056c7b7053c34f0a3beaac',
  '23a063c8156fda9fb0ffdea20172a7f64c1576d1c009a28456c095e2866fc0e9',
];

export type Seeded = 'written' | 'updated' | 'current' | 'kept' | 'none';

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function seed(g: G, context: Context, create: boolean): Promise<Seeded> {
  const { assets } = g.options;
  const env = g.files;
  const text = assets ? await assets(PROCEDURE).catch(() => undefined) : undefined;
  if (text === undefined || !env) return 'none';
  const bundled = await sha256(text);
  const marker = `${g.procedure}.sha256`;
  const must = (result: { ok: boolean; error?: { message: string } }) => {
    if (!result.ok) throw new Error(result.error?.message ?? 'write failed');
  };
  const write = async (state: Seeded): Promise<Seeded> => {
    await g.options.trust.writing(
      g.procedure,
      new TextEncoder().encode(text),
      CLEAN_TAG,
      async () => must(await env.writeFile(g.procedure, text, context))
    );
    must(await env.writeFile(marker, `${bundled}\n`, context));
    must(await env.remove(g.pending, { force: true }, context));
    return state;
  };
  const read = await env.readTextFile(g.procedure, context);
  if (!read.ok) return create ? write('written') : 'none';
  const mine = await sha256(read.value);
  if (mine === bundled) return write('current');
  const last = await env.readTextFile(marker, context);
  if ((last.ok && last.value.trim() === mine) || SHIPPED.includes(mine)) return write('updated');
  must(await env.writeFile(g.pending, text, context));
  return 'kept';
}

async function held(g: G, context: Context): Promise<Skipped | undefined> {
  const read = await g.files?.readBinaryFile(g.procedure, context);
  const mark = read?.ok ? await g.options.trust.file(g.procedure, read.value, context) : undefined;
  return mark
    ? { path: g.procedure, reason: `${whyText(mark)}, and SLICC told the user, so skip the pass` }
    : undefined;
}

async function init(g: G, context: Context): Promise<Answer> {
  const { options } = g;
  if (!g.files) return fail(`can't find the environment that owns ${g.procedure}, so nothing ran`);
  await seed(g, context, true);
  let handle = handleOf(options.agents);
  if (!handle) {
    const roles = await options.roles(context);
    const role = roles.roles.find((entry) => entry.name === ROLE);
    if (!role) return fail(missingRole(roles, ROLE));
    const spawned = await options.scoops.spawn(
      {
        cone: 'cone',
        kind: 'async',
        name: ROLE,
        role,
        prompts: [],
        target: null,
        fromAgent: false,
        request: `gelatiere-init-${g.now()}`,
        limits: roles.limits,
        ...carried(g.taints),
      },
      context
    );
    if (spawned.code !== 0) return { code: 1, out: `gelatiere: ${spawned.out}` };
    handle = spawned.out.trim();
  }
  const refused = await schedule(g, handle, context);
  if (refused) return fail(`couldn't install the crontab line of scoop ${handle}: ${refused}`);
  return {
    code: 0,
    out: `the gelatiere is scoop ${handle}; it runs at ${SCHEDULE} (crontab) and with gelatiere run, following ${g.procedure}\n`,
  };
}

async function run(g: G, context: Context): Promise<Answer> {
  const handle = handleOf(g.options.agents);
  if (!handle) return fail('there is no gelatiere yet; run gelatiere init');
  const left = await held(g, context);
  if (left) return fail(`${left.path} isn't followed: ${left.reason}`);
  await g.options.licks.deliver(
    {
      channel: 'sprinkle',
      source: 'sprinkle:gelatiere',
      title: 'Gelatiere',
      text: 'run',
      body: `Run a pass now: read ${g.procedure} and follow it.`,
      target: `scoop:${handle}`,
      ...carried(g.taints),
    },
    context
  );
  return { code: 0, out: `asked scoop ${handle} for a pass\n` };
}

async function suggest(g: G, path: string | undefined, context: Context): Promise<Answer> {
  if (!path) return { code: 2, out: USAGE };
  const mine = await callerOf(g, context);
  if (!mine) return unresolved(g);
  const read = await mine.env.readTextFile(path, context);
  if (!read.ok) return fail(`can't read ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.value);
  } catch (error) {
    return fail(`${path} is not JSON (${(error as Error).message})`);
  }
  const folded = fold(await g.load(context), parsed, g.now(), g.taints);
  await writeStore(g.options.env, folded.store, context, g.store);
  const rejected = folded.rejected.map((reason) => `rejected ${reason}\n`).join('');
  return {
    code: 0,
    out: `added ${folded.added}, updated ${folded.updated}, rejected ${folded.rejected.length}\n${rejected}`,
  };
}

async function deliver(g: G, context: Context): Promise<Answer> {
  const store = await g.load(context);
  const fresh = open(store).filter((item) => !item.deliveredAt);
  const cones = Object.keys(g.options.agents.state().cones);
  const byCone = new Map<string, Suggestion[]>();
  for (const item of fresh) {
    const named = (item.cones ?? []).filter((cone) => cones.includes(cone));
    for (const cone of named.length ? named : [g.options.agents.activeCone()])
      byCone.set(cone, [...(byCone.get(cone) ?? []), item]);
  }
  for (const [cone, items] of byCone) {
    const body = {
      added: items.length,
      open: open(store).length,
      suggestions: items.map(({ id, kind, title, body: text }) => ({
        id,
        kind,
        title,
        body: text,
      })),
      path: g.store,
    };
    await g.options.licks.deliver(
      {
        channel: 'sprinkle',
        source: `sprinkle:${SPRINKLE}`,
        title: 'Suggestions',
        text: 'gelatiere-suggestions',
        body: JSON.stringify(body, null, 2),
        target: `cone:${cone}`,
        ...carried([...g.taints, ...items.flatMap(marksOf)]),
      },
      context
    );
  }
  for (const item of fresh) item.deliveredAt = g.now();
  if (fresh.length) await writeStore(g.options.env, store, context, g.store);
  return {
    code: 0,
    out: `delivered ${fresh.length} to ${[...byCone.keys()].join(', ') || 'nobody'}\n`,
  };
}

export const INSTALLER = 'https://raw.githubusercontent.com/ai-ecoverse/gh-upskill/main/install.sh';

export function upskillScript(
  repo: string,
  skill: string | undefined,
  where: { path?: string; all?: boolean } = {}
): string {
  const from = where.path ? ` --path '${where.path}'` : '';
  const which = where.all ? ' --all' : ` --skill '${skill}'`;
  return [
    'bin="${PNPM_HOME:-$HOME/.local/share/pnpm}/bin"',
    `{ command -v upskill >/dev/null 2>&1 || curl -fsSL ${INSTALLER} | bash -s -- --bin-dir "$bin"; }`,
    `upskill '${repo}'${from}${which} --dest-path "$HOME/.pi/agent/skills"`,
  ].join(' && ');
}

async function skillsIn(
  env: ExecutionEnv,
  home: string,
  context: Context
): Promise<Map<string, string>> {
  const root = `${home}/.pi/agent/skills`;
  const found = new Map<string, string>();
  const listed = await env.listDir(root, context);
  for (const info of listed.ok ? listed.value : []) {
    const path = `${root}/${info.name}/SKILL.md`;
    const read = await env.readTextFile(path, context);
    const name = read.ok ? skillFromText(read.value, path, 'user').skills[0]?.name : undefined;
    if (name) found.set(name, path);
  }
  return found;
}

async function install(g: G, id: string, context: Context): Promise<Answer> {
  const mine = await callerOf(g, context);
  if (!mine) return unresolved(g);
  const { env, home } = mine;
  const item = (await g.load(context)).find((entry) => entry.id === id && entry.kind === 'skill');
  const checked = item ? validate(item) : `there is no skill suggestion ${id}`;
  if (typeof checked === 'string') return fail(checked);
  const { skill, repo, path, all } = checked as Suggestion & { repo: string };
  const what = all ? `the skills${path ? ` in ${path}` : ''}` : (skill as string);
  const before = await skillsIn(env, home, context);
  const existing = skill ? before.get(skill) : undefined;
  if (!all && existing) return fail(`${skill} is already installed in ${existing}`);
  const lines: string[] = [];
  const taints = [...g.taints, ...marksOf(item as Suggestion)];
  const how: TaggedExecOptions = {
    cwd: home,
    onOutput: (text) => void lines.push(text),
    tag: taints.length ? await taintTag(g.options.harness, taints, context) : cleanTag(),
  };
  const ran = await env.exec(
    upskillScript(repo, skill, { ...(path ? { path } : {}), ...(all ? { all } : {}) }),
    how,
    context
  );
  const output = lines.join('').trim().split('\n').slice(-8).join('\n');
  const after = await skillsIn(env, home, context);
  const added = all
    ? [...after].filter(([name, at]) => before.get(name) !== at)
    : [...after].filter(([name]) => name === skill);
  if (!ran.ok || ran.value.exitCode !== 0 || !added.length)
    return fail(
      `upskill couldn't install ${what} from github.com/${repo}${output ? `:\n${output}` : ''}`
    );
  await g.mark(id, 'takenAt', context);
  const names = added.map(([name]) => name).sort();
  return {
    code: 0,
    out: all
      ? `installed ${names.join(', ')} in ${home}/.pi/agent/skills; ${names.map((name) => `/skill:${name}`).join(', ')} once the skills reload\n`
      : `installed ${skill} in ${added[0]?.[1]}; it is /skill:${skill} once the skills reload\n`,
  };
}

interface Candidate {
  id: string;
  kind: 'skill' | 'use-case';
  title: string;
  body: string;
  evidence: string;
  score: number;
  skill?: string;
  repo?: string;
  path?: string;
  all?: boolean;
  prompt?: string;
  skills?: string[];
}

async function profileFor(g: G, context: Context): Promise<Profile | undefined> {
  const read = await g.options.env.readTextFile(
    `${g.options.profile ?? g.options.home}/${PROFILE}`,
    context
  );
  if (!read.ok) return undefined;
  try {
    return profileOf(JSON.parse(read.value));
  } catch {
    return undefined;
  }
}

function sourceLine(label: string, found: Sheet): string {
  const at = found.fetchedAt ? `, fetched ${new Date(found.fetchedAt).toISOString()}` : '';
  return `${label}: ${found.state} (${found.url}${at})`;
}

async function catalog(g: G, argv: readonly string[], context: Context): Promise<Answer> {
  const { env } = g.options;
  const home = g.options.profile ?? g.options.home;
  const mine = await callerOf(g, context);
  if (!mine) return unresolved(g);
  const base = g.options.catalog ?? CATALOG_BASE;
  const fetcher: Fetcher = g.options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const options = { env, fetcher, now: g.now(), refresh: argv.includes('--refresh') };
  const profile = await profileFor(g, context);
  const slug = slugifyCompany(profile?.company);
  const company = slug && !['catalog', 'use-cases'].includes(slug) ? slug : null;
  const [global, own, cases] = await Promise.all([
    sheet(options, `${base}catalog.json`, `${g.catalog}/catalog.json`, context),
    company
      ? sheet(options, `${base}${company}.json`, `${g.catalog}/company-${company}.json`, context)
      : undefined,
    sheet(options, `${base}use-cases.json`, `${g.catalog}/use-cases.json`, context),
  ]);
  const store = await g.load(context);
  const closed = new Set(store.filter((item) => item.dismissedAt || item.takenAt).map((i) => i.id));
  const have = new Set([
    ...(await skillsIn(mine.env, mine.home, context)).keys(),
    ...(g.options.skills?.() ?? []).map((entry) => entry.name),
  ]);
  const evidence = (reasons: string[]) =>
    `www.sliccy.com catalog: ${reasons.length ? reasons.join(', ') : 'featured'}`;
  const skills: Candidate[] = merge(parseSkills(global.rows), parseSkills(own?.rows ?? []))
    .filter((entry) => !entry.skill || !have.has(entry.skill))
    .map((entry) => {
      const ranked = score(entry, profile);
      return {
        id: `catalog-${entry.name}`,
        kind: 'skill',
        title: entry.title,
        body: entry.description || entry.title,
        evidence: evidence(ranked.reasons),
        score: ranked.score,
        ...(entry.skill ? { skill: entry.skill } : {}),
        repo: entry.repo,
        ...(entry.path ? { path: entry.path } : {}),
        ...(entry.all ? { all: true } : {}),
      };
    });
  const uses: Candidate[] = parseUseCases(cases.rows).map((entry) => {
    const ranked = score(entry, profile);
    return {
      id: `catalog-use-${entry.name}`,
      kind: 'use-case',
      title: entry.title,
      body: entry.description || entry.title,
      evidence: evidence(ranked.reasons),
      score: ranked.score,
      prompt: entry.prompt,
      ...(entry.skills.length ? { skills: entry.skills } : {}),
    };
  });
  const all = argv.includes('--all');
  const ranked = [...skills, ...uses]
    .filter((item) => !closed.has(item.id) && (all || item.score > 0))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const sources = [
    sourceLine('skills', global),
    ...(own ? [sourceLine(`company ${company}`, own)] : []),
    sourceLine('use cases', cases),
  ];
  const who = profile
    ? `profile: ${home}/${PROFILE} (${[profile.role, profile.purpose].filter(Boolean).join(', ') || 'empty'})`
    : `profile: none (${home}/${PROFILE}); ranked by boost only`;
  if (argv.includes('--json'))
    return {
      code: 0,
      out: `${JSON.stringify({ sources, profile: Boolean(profile), candidates: ranked }, null, 2)}\n`,
    };
  const rows = ranked.map(
    (item) => `${item.score}\t${item.id}\t${item.kind}\t${item.title}\t${item.evidence}`
  );
  return {
    code: 0,
    out: `${[...sources, who, ...(rows.length ? rows : ['no catalog entries match'])].join('\n')}\n`,
  };
}

async function list(g: G, argv: readonly string[], context: Context): Promise<Answer> {
  const store = await g.load(context);
  const shown = argv.includes('--all') ? store : open(store);
  const listed = shown.map(({ taints, ...item }) => (taints ? { ...item, guest: true } : item));
  if (argv.includes('--json')) return { code: 0, out: `${JSON.stringify(listed, null, 2)}\n` };
  return { code: 0, out: shown.length ? `${shown.map(row).join('\n')}\n` : 'no suggestions\n' };
}

async function status(g: G, context: Context): Promise<Answer> {
  const { env, agents } = g.options;
  const store = await readStore(env, context, g.store);
  const handle = handleOf(agents);
  const table = handle ? await readTable(env, await cronUserOf(g, handle), context) : '';
  const scheduled = typeof table === 'string' ? scheduleOf(table, ROLE) : undefined;
  const counts = store
    ? `${open(store).length} open, ${store.filter((item) => item.takenAt).length} taken, ${store.filter((item) => item.dismissedAt).length} dismissed`
    : 'none yet';
  const pending = await g.files?.readTextFile(g.pending, context);
  const lines = [
    `scoop: ${handle ?? 'none (gelatiere init)'}`,
    `schedule: ${scheduled ?? 'none'}`,
    `store: ${counts}`,
    ...(pending?.ok
      ? [
          `procedure: ${g.procedure} has your edits, so it was kept; the new built-in one is ${g.pending}`,
        ]
      : []),
  ];
  return { code: 0, out: `${lines.join('\n')}\n` };
}

async function dismiss(g: G, id: string, context: Context): Promise<Answer> {
  return (await g.mark(id, 'dismissedAt', context))
    ? { code: 0, out: `dismissed ${id}\n` }
    : fail(`there is no suggestion ${id}`);
}

const VERBS: Record<string, (g: G, argv: readonly string[], context: Context) => Promise<Answer>> =
  {
    init: (g, _argv, context) => init(g, context),
    run: (g, _argv, context) => run(g, context),
    suggest: (g, argv, context) => g.serial(() => suggest(g, argv[1], context)),
    deliver: (g, _argv, context) => g.serial(() => deliver(g, context)),
    install: (g, argv, context) => install(g, argv[1] ?? '', context),
    catalog: (g, argv, context) => catalog(g, argv, context),
    list: (g, argv, context) => list(g, argv, context),
    status: (g, _argv, context) => status(g, context),
    dismiss: (g, argv, context) => dismiss(g, argv[1] ?? '', context),
  };

export function attachGelatiere(options: GelatiereAttach): GelatiereRuntime {
  const { env, home } = options;
  const now = options.now ?? Date.now;
  const storeFile = options.shared ? storeOf(options.shared) : STORE;
  const load = async (context: Context) => (await readStore(env, context, storeFile)) ?? [];
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.catch(() => undefined).then(work);
    chain = next;
    return next;
  };
  const g: G = {
    serial,
    options,
    now,
    procedure: `${home}/.pi/agent/GELATIERE.md`,
    pending: `${home}/.pi/agent/GELATIERE.new.md`,
    files: options.files === undefined ? env : options.files,
    caller: null,
    taints: [],
    store: storeFile,
    catalog: options.shared ? `${options.shared}/.gelatiere/catalog` : CATALOG_DIR,
    load,
    mark: (id, field, context) =>
      serial(async () => {
        const store = await load(context);
        const item = store.find((entry) => entry.id === id);
        if (!item) return false;
        item[field] ??= now();
        await writeStore(env, store, context, storeFile);
        return true;
      }),
  };
  const seeded = seed(g, BACKGROUND_CONTEXT, false)
    .catch((): Seeded => 'none')
    .then(async (state) => {
      await relick(g, BACKGROUND_CONTEXT).catch(() => undefined);
      return state;
    });
  return {
    seeded,
    held: (context) => held(g, context),
    async command(argv, caller, context, taints = []) {
      const verb = argv[0] ?? 'help';
      const handler = VERBS[verb];
      await seeded;
      if (handler) return handler({ ...g, caller, taints }, argv, context);
      return { code: verb === 'help' || verb === '--help' ? 0 : 2, out: USAGE };
    },
    async intercept(action, data, context) {
      const id = String((data as { id?: unknown } | null)?.id ?? '');
      if (action === 'gelatiere-dismiss') {
        await g.mark(id, 'dismissedAt', context);
        return { handled: true, taints: [] };
      }
      if (action === 'gelatiere-install' || action === 'gelatiere-try')
        await g.mark(id, 'takenAt', context);
      const item = (await load(context)).find((entry) => entry.id === id);
      return { handled: false, taints: item ? marksOf(item) : [] };
    },
  };
}

export function lateGelatiere() {
  let runtime: GelatiereRuntime | undefined;
  return {
    held: async (context: Context) => runtime?.held(context),
    async intercept(
      id: string,
      payload: { action: string; data: unknown },
      context: Context
    ): Promise<Intercepted> {
      return id === SPRINKLE && runtime !== undefined
        ? runtime.intercept(payload.action, payload.data, context)
        : { handled: false, taints: [] };
    },
    command(
      argv: readonly string[],
      caller: string | null,
      context: Context,
      taints?: readonly InheritedTaint[]
    ): Promise<Answer> {
      return runtime
        ? runtime.command(argv, caller, context, taints)
        : Promise.resolve({ code: 1, out: 'gelatiere: not ready yet\n' });
    },
    attach(options: GelatiereAttach): GelatiereRuntime {
      runtime = attachGelatiere(options);
      return runtime;
    },
  };
}
