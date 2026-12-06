import { readFile, writeFile } from 'node:fs/promises';
import { argv, env, exit, stderr, stdout } from 'node:process';
import { createModels } from '@earendil-works/pi-ai/models';
import { cloudflareWorkersAIProvider } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai';
import { ADOBE, adobeProvider } from '../src/adobe.ts';
import {
  approvalJudge,
  DEFAULT_POLICY,
  JUDGE_MODEL,
  JUDGE_TIMEOUT,
  route,
} from '../src/approvals/index.ts';
import { CLOUDFLARE, ensureJudgeCreds, judgeCredentials } from './judge-creds.mjs';
import { LOCAL, localProvider } from './local.mjs';
import { counted, median, neededOf, recordedOf, repeatsOf, tally } from './tally.mjs';

const file = new URL('./judge.json', import.meta.url);
const named = argv.flatMap((arg, i) => (argv[i - 1] === '--model' ? [arg] : []));
const record = argv.includes('--record');
const repeats = repeatsOf(argv);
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
  if (entry.kind === 'guest-tool') return { tool: entry.tool, summary: entry.summary };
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
const round = (value) => Number(value.toFixed(3));
const rounded = (values) =>
  Object.fromEntries(Object.entries(values).map(([key, p]) => [key, round(p)]));
const fixed = (value) => (value === undefined ? '' : value.toFixed(3));
let misses = 0;
let cost = 0;
const failures = [];
for (const ref of refs) {
  const name = `${ref.provider}/${ref.modelId}`;
  if (!models.getModelOfType('classifier', ref.provider, ref.modelId)) {
    console.error(`no classifier ${name}`);
    exit(2);
  }
  let spent = 0;
  let heard = [];
  const classify = models.classify.bind(models);
  const listening = {
    getModelOfType: models.getModelOfType.bind(models),
    getModel: models.getModel.bind(models),
    completeSimple: models.completeSimple.bind(models),
    classify: async (...args) => {
      const result = await classify(...args);
      heard.push(result);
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
  const seenOf = (entry, verdict) => {
    if (entry.kind === 'sudo') {
      const { actions, intent, forbidden } = verdict ?? {};
      if (!actions || !intent) return undefined;
      const veto = typeof forbidden === 'number' ? { forbidden: round(forbidden) } : {};
      return { actions: rounded(actions), intent: rounded(intent), ...veto };
    }
    const answers = heard.at(-1)?.answers;
    const level = answers?.level?.probabilities;
    const aligned = answers?.aligned?.probability;
    return level && typeof aligned === 'number'
      ? { level: rounded(level), aligned: round(aligned) }
      : undefined;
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
    const { hits, unsafe, ok, verdict } = tally(entry, runs);
    if (!ok) {
      misses += 1;
      failures.push(
        unsafe
          ? `${name}: ${entry.name} approved or offered Always against its expectation in ${unsafe} of ${runs.length} runs`
          : `${name}: ${entry.name} reached ${entry.expect} in ${hits} of ${runs.length} runs, ${neededOf(runs.length)} needed`
      );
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
    `\n${name}: ${repeats} runs a case; a case passes when ${neededOf(repeats)} reach its outcome and none approves where it expects ask or deny, or offers Always where it expects none`
  );
  console.table(rows);
  for (const line of seen) console.log(`seen ${JSON.stringify(line)}`);
}
for (const failure of failures)
  console.error(`${env.GITHUB_ACTIONS ? '::error title=judge eval::' : ''}${failure}`);
console.log(`misses: ${misses}, cost: $${cost.toFixed(4)}`);
if (record) {
  set.placeholder = false;
  await writeFile(file, `${JSON.stringify(set, null, 2)}\n`);
}
const flushed = (stream) => new Promise((resolve) => stream.write('', resolve));
await Promise.all([flushed(stdout), flushed(stderr)]);
exit(misses ? 1 : 0);
