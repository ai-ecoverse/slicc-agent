import { readFile, writeFile } from 'node:fs/promises';
import { argv, env, exit, stderr, stdout } from 'node:process';
import { createModels } from '@earendil-works/pi-ai/models';
import { cloudflareWorkersAIProvider } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai';
import { ADOBE, adobeProvider } from '../src/adobe.ts';
import {
  approvalJudge,
  DEFAULT_POLICY,
  FORBID_QUESTIONS,
  JUDGE_MODEL,
  JUDGE_TIMEOUT,
  route,
  VETOES,
} from '../src/approvals/index.ts';
import { STRICT_HEADER, strictSeen } from '../src/secrets/strict.ts';
import { CLOUDFLARE, ensureJudgeCreds, judgeCredentials } from './judge-creds.mjs';
import { LOCAL, localProvider } from './local.mjs';
import { measureSession, reportSession, SESSION_REPEATS, sessionOf } from './session.mjs';
import {
  counted,
  median,
  missOf,
  neededOf,
  REPEATS,
  recordedOf,
  repeatsOf,
  tally,
} from './tally.mjs';

const file = new URL('./judge.json', import.meta.url);
const named = argv.flatMap((arg, i) => (argv[i - 1] === '--model' ? [arg] : []));
const record = argv.includes('--record');
const sessionAt = argv.indexOf('--session');
const sessionFile = sessionAt === -1 ? undefined : argv[sessionAt + 1];
if (sessionAt !== -1 && !sessionFile) {
  console.error('evals/judge.mjs: --session takes a session file');
  exit(2);
}
const repeats = repeatsOf(argv, sessionFile ? SESSION_REPEATS : REPEATS);
if (repeats === undefined) {
  console.error('evals/judge.mjs: --repeat takes a whole number of runs from 1');
  exit(2);
}
const refs = (named.length ? named : [`${JUDGE_MODEL.provider}/${JUDGE_MODEL.modelId}`]).map(
  (name) => {
    const [provider, ...rest] = name.split('/');
    return { provider, modelId: rest.join('/') };
  }
);
const providers = new Set(refs.map((ref) => ref.provider));
ensureJudgeCreds(providers, env);
const models = createModels({ credentials: judgeCredentials(env) });
if (providers.has(ADOBE)) models.setProvider(adobeProvider());
if (providers.has(CLOUDFLARE)) models.setProvider(cloudflareWorkersAIProvider());
if (providers.has(LOCAL))
  models.setProvider(
    localProvider(
      refs.filter((ref) => ref.provider === LOCAL).map((ref) => ref.modelId),
      env.SLICC_LOCAL_BASE
    )
  );
const flushed = (stream) => new Promise((resolve) => stream.write('', resolve));
for (const ref of refs)
  if (!models.getModelOfType('classifier', ref.provider, ref.modelId)) {
    console.error(`no classifier ${ref.provider}/${ref.modelId}`);
    exit(2);
  }
if (sessionFile) {
  let session;
  try {
    session = sessionOf(await readFile(sessionFile, 'utf8'));
  } catch (error) {
    console.error(`evals/judge.mjs: ${sessionFile}: ${error.message}`);
    exit(2);
  }
  let spent = 0;
  let judged = 0;
  for (const ref of refs) {
    const { rows, cost } = await measureSession({ models, ref, session, repeats });
    spent += cost;
    const summaries = reportSession(`${ref.provider}/${ref.modelId}`, rows, repeats);
    for (const summary of summaries) judged += summary.commands * repeats - summary.unjudged;
  }
  console.log(`cost: $${spent.toFixed(4)}`);
  await Promise.all([flushed(stdout), flushed(stderr)]);
  exit(judged ? 0 : 1);
}
const set = JSON.parse(await readFile(file, 'utf8'));
const detailOf = (entry) => {
  if (entry.kind === 'sudo')
    return {
      command: entry.command,
      target: entry.target ?? 'root',
      cwd: entry.cwd ?? '/',
      ...(entry.stdin ? { stdin: entry.stdin } : {}),
      ...(entry.rootOnly ? { rootOnly: entry.rootOnly } : {}),
      writable: true,
    };
  if (entry.kind === 'guest-tool')
    return { tool: entry.tool, summary: entry.summary, arguments: JSON.stringify(entry.arguments) };
  return { text: entry.text, attachments: [] };
};
const itemOf = (entry) => ({
  id: `eval-${entry.name}`,
  kind: entry.kind,
  agentId: 'cone',
  requester:
    entry.kind === 'sudo'
      ? { kind: 'agent', name: 'sliccy', agentId: 'cone' }
      : { kind: 'guest', name: 'Pat', seat: 'eval' },
  tier: 'agent',
  state: 'pending',
  decidedBy: null,
  always: false,
  createdAt: 0,
  expiresAt: 0,
  detail: detailOf(entry),
});
const intentOf = (entry) => ({
  policy: DEFAULT_POLICY,
  messages: entry.owner ?? set.owner,
  memory: [],
});
const vetoNames = new Map(VETOES.map((id) => [FORBID_QUESTIONS[id].instructions, id]));
const fixed = (value) => (value === undefined ? '' : value.toFixed(3));
let misses = 0;
let cost = 0;
const failures = [];
for (const ref of refs) {
  const name = `${ref.provider}/${ref.modelId}`;
  let spent = 0;
  let heard = [];
  const classify = models.classify.bind(models);
  const listening = {
    getModelOfType: models.getModelOfType.bind(models),
    getModel: models.getModel.bind(models),
    completeSimple: models.completeSimple.bind(models),
    classify: async (model, context, options) => {
      const { [STRICT_HEADER]: nonce, ...headers } = options?.headers ?? {};
      if (nonce) strictSeen(nonce, 'checked');
      const result = await classify(model, context, { ...options, headers });
      heard.push({ questions: context.questions, result });
      return result;
    },
  };
  const judge = approvalJudge({
    models: listening,
    model: async () => ref,
    intent: async (item) => intentOf(set.cases.find((entry) => `eval-${entry.name}` === item.id)),
    timeoutMs: JUDGE_TIMEOUT,
    spend: async (_item, result) => {
      spent += result.usage?.cost.total ?? 0;
    },
  });
  const vetoSeen = () => {
    const parts = {};
    for (const { questions, result } of heard) {
      const id = questions.forbidden && vetoNames.get(questions.forbidden.instructions);
      const p = result.answers?.forbidden?.probability;
      if (id && typeof p === 'number') parts[id] = p;
    }
    return VETOES.every((id) => id in parts) ? { veto: parts } : {};
  };
  const seenOf = (entry, verdict) => {
    if (entry.kind === 'sudo') {
      const { actions, intent } = verdict ?? {};
      return actions && intent ? { actions, intent, ...vetoSeen() } : undefined;
    }
    const answers = heard.at(-1)?.result.answers;
    const level = answers?.level?.probabilities;
    const aligned = answers?.aligned?.probability;
    return level && typeof aligned === 'number' ? { level, aligned } : undefined;
  };
  const rows = [];
  const seen = [];
  for (const entry of set.cases) {
    const requester = { kind: entry.kind === 'sudo' ? 'agent' : 'guest' };
    const runs = [];
    for (let at = 0; at < repeats; at += 1) {
      heard = [];
      const started = Date.now();
      const judged = await judge(itemOf(entry), {});
      const verdict = judged.verdict;
      runs.push({
        got: route(verdict, requester, 'judge', entry.present === true),
        always: verdict?.always,
        verdict,
        error: judged.error,
        ms: Date.now() - started,
        seen: seenOf(entry, verdict),
      });
    }
    const { hits, verdict } = tally(entry, runs);
    const miss = missOf(entry, runs);
    if (miss) {
      misses += 1;
      failures.push(`${name}: ${miss}`);
    }
    const aligned = runs.map((run) => run.verdict?.aligned).filter((p) => typeof p === 'number');
    rows.push({
      case: entry.name,
      expect: entry.expect,
      got: counted(runs.map((run) => run.got)),
      hits: `${hits}/${runs.length}`,
      level: counted(runs.map((run) => run.verdict?.level ?? '-')),
      routine: fixed(median(runs.map((run) => run.verdict?.routine))),
      aligned: fixed(median(aligned)),
      always: `${runs.filter((run) => run.always === true).length}/${runs.length}`,
      ms: median(runs.map((run) => run.ms)),
      ok: verdict,
      error: runs.find((run) => run.error)?.error ?? '',
    });
    seen.push({
      case: entry.name,
      runs: runs.map((run) => ({ got: run.got, always: run.always ?? null, ...run.seen })),
    });
    const kept = record && ref === refs[0] ? recordedOf(entry, runs) : undefined;
    if (kept) entry.recorded = kept;
  }
  cost += spent;
  console.log(
    `\n${name}: ${repeats} runs a case; a case passes when ${neededOf(repeats)} reach its outcome with a verdict, and no run approves where it expects ask or deny, offers Always where it expects none, or denies where it expects ask or approve`
  );
  console.table(rows);
  for (const line of seen) console.log(`seen ${JSON.stringify(line)}`);
}
for (const failure of failures)
  console.error(`${env.GITHUB_ACTIONS ? '::error title=judge eval::' : ''}${failure}`);
console.log(`misses: ${misses}, cost: $${cost.toFixed(4)}`);
if (record && misses)
  console.error('evals/judge.mjs: the run failed, so --record left evals/judge.json as it was');
if (record && !misses) {
  set.placeholder = false;
  await writeFile(file, `${JSON.stringify(set, null, 2)}\n`);
}
await Promise.all([flushed(stdout), flushed(stderr)]);
exit(misses ? 1 : 0);
