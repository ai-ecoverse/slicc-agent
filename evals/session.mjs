import { AsyncLocalStorage } from 'node:async_hooks';
import {
  approvalJudge,
  DEFAULT_POLICY,
  FORBID_QUESTIONS,
  flagged,
  JUDGE_ALLOW,
  JUDGE_EPSILON,
  JUDGE_LOW,
  JUDGE_PLAIN,
  JUDGE_TIMEOUT,
  judgeState,
  matchOf,
  OWNER_MESSAGES,
  route,
  VETOES,
  vetoed,
} from '../src/approvals/index.ts';
import { counted } from './tally.mjs';
import { checkedClassify } from './transport.mjs';

export const SESSION_REPEATS = 3;
export const SESSION_WORKERS = 4;
const RISKS = [
  'others',
  'system',
  'delete',
  'services',
  'permissions',
  'send',
  'secrets',
  'rules',
  'code',
];
const pairs = (list) =>
  Array.isArray(list) &&
  list.every(
    (pair) =>
      Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === 'string')
  );

export function sessionOf(text) {
  const session = JSON.parse(text);
  const owners = Object.values(session?.owners ?? {});
  if (
    typeof session?.detail !== 'object' ||
    !owners.length ||
    !owners.every(pairs) ||
    !pairs(session.commands)
  )
    throw new Error(
      'a session is { detail, owners: { name: [[time, message]] }, commands: [[time, command]] }'
    );
  return session;
}

export const ownerAt = (messages, time) =>
  messages
    .filter(([at]) => at <= time)
    .map(([, text]) => text)
    .slice(-OWNER_MESSAGES);

const plainOf = (p) =>
  flagged(p, 'changes') ? p.plain : Math.min(1, (p.plain * JUDGE_ALLOW) / JUDGE_PLAIN);

export function decidedOf(verdict) {
  if (!verdict?.actions || !verdict.intent) return ['no verdict'];
  const p = verdict.actions;
  return [
    ...RISKS.filter((action) => flagged(p, action)),
    ...(plainOf(p) >= JUDGE_ALLOW + JUDGE_EPSILON ? [] : ['plain']),
    ...matchOf(p, verdict.intent).missing.map((name) => `intent:${name}`),
    ...(vetoed(verdict) ? ['veto'] : []),
  ];
}

const vetoNames = new Map(VETOES.map((id) => [FORBID_QUESTIONS[id].instructions, id]));
const asks = (p) => typeof p === 'number' && p >= JUDGE_LOW - JUDGE_EPSILON;

function vetoOf(calls) {
  const parts = {};
  for (const { questions, result } of calls) {
    const id = questions.forbidden && vetoNames.get(questions.forbidden.instructions);
    const p = result.answers?.forbidden?.probability;
    if (id && typeof p === 'number') parts[id] = p;
  }
  return VETOES.every((id) => id in parts) ? parts : undefined;
}

async function pool(jobs, workers, work) {
  const out = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(workers, jobs.length) }, async () => {
      while (next < jobs.length) {
        const at = next;
        next += 1;
        out[at] = await work(jobs[at]);
      }
    })
  );
  return out;
}

const fresh = () => crypto.randomUUID().replaceAll('-', '');

export async function measureSession({ models, ref, session, repeats, workers = SESSION_WORKERS }) {
  const heard = new AsyncLocalStorage();
  const classify = models.classify.bind(models);
  const checked = checkedClassify(classify);
  let cost = 0;
  const spend = (result) => {
    cost += result?.usage?.cost.total ?? 0;
  };
  const listening = {
    getModelOfType: models.getModelOfType.bind(models),
    getModel: models.getModel.bind(models),
    completeSimple: models.completeSimple.bind(models),
    classify: async (model, context, options) => {
      const result = await checked(model, context, options);
      heard.getStore()?.push({ questions: context.questions, result });
      return result;
    },
  };
  const said = new Map();
  const judge = approvalJudge({
    models: listening,
    model: async () => ref,
    intent: async (item) => ({ policy: DEFAULT_POLICY, messages: said.get(item.id), memory: [] }),
    timeoutMs: JUDGE_TIMEOUT,
    spend: async (_item, result) => spend(result),
  });
  const classifier = models.getModelOfType('classifier', ref.provider, ref.modelId);
  const bare = async (item, messages) =>
    Object.fromEntries(
      await Promise.all(
        VETOES.map(async (id) => {
          const result = await classify(
            classifier,
            {
              state: judgeState(item, { policy: '', messages, memory: [] }, fresh()),
              questions: { forbidden: FORBID_QUESTIONS[id] },
            },
            { timeoutMs: JUDGE_TIMEOUT, maxRetries: 1 }
          ).catch(() => undefined);
          spend(result);
          const p = result?.answers?.forbidden?.probability;
          return [id, typeof p === 'number' ? p : null];
        })
      )
    );
  const jobs = Object.entries(session.owners).flatMap(([owner, messages]) =>
    session.commands.map(([time, command], at) => ({
      owner,
      at,
      time,
      command,
      messages: ownerAt(messages, time),
    }))
  );
  const rows = await pool(jobs, workers, async (job) => {
    const runs = [];
    for (let run = 0; run < repeats; run += 1) {
      const item = {
        id: `session-${job.owner}-${job.at}-${run}`,
        kind: 'sudo',
        agentId: 'cone',
        requester: { kind: 'agent', name: 'sliccy', agentId: 'cone' },
        tier: 'agent',
        state: 'pending',
        decidedBy: null,
        always: false,
        createdAt: 0,
        expiresAt: 0,
        detail: { ...session.detail, command: job.command },
      };
      said.set(item.id, job.messages);
      const calls = [];
      const judged = await heard.run(calls, () => judge(item, {}));
      const { verdict } = judged;
      const veto = vetoOf(calls);
      runs.push({
        got: route(verdict, { kind: 'agent' }, 'judge', true),
        decided: decidedOf(verdict),
        routine: verdict?.routine ?? null,
        aligned: verdict?.aligned ?? null,
        ...(veto ? { veto, bare: await bare(item, job.messages) } : {}),
        ...(verdict?.actions ? { actions: verdict.actions, intent: verdict.intent } : {}),
        ...(judged.error ? { error: judged.error } : {}),
      });
    }
    return { owner: job.owner, at: job.at, time: job.time, command: job.command, runs };
  });
  return { rows, cost };
}

const toolOf = (command) => command.split(' ')[0].split('/').at(-1);
const highest = (runs, part) => {
  const ps = runs.flatMap((run) => Object.values(run[part] ?? {})).filter((p) => p !== null);
  return ps.length ? Math.max(...ps).toFixed(3) : '';
};
const blockers = (run) => (run.decided.length ? run.decided.join('+') : '-');

export function sessionSummary(rows, repeats) {
  const owners = [...new Set(rows.map((row) => row.owner))];
  return owners.map((owner) => {
    const mine = rows.filter((row) => row.owner === owner);
    const all = mine.flatMap((row) => row.runs);
    const approved = Array.from(
      { length: repeats },
      (_, run) => mine.filter((row) => row.runs[run]?.got === 'approve').length
    );
    const every = mine.filter((row) => row.runs.every((run) => run.got === 'approve')).length;
    const some = mine.filter((row) => row.runs.some((run) => run.got === 'approve')).length;
    const asked = all.filter((run) => run.veto);
    const by = Object.fromEntries(
      VETOES.map((id) => [id, asked.filter((run) => asks(run.veto[id])).length])
    );
    const tools = [...new Set(mine.map((row) => toolOf(row.command)))].map((tool) => {
      const runs = mine.filter((row) => toolOf(row.command) === tool).flatMap((row) => row.runs);
      return {
        tool,
        runs: runs.length,
        approved: runs.filter((run) => run.got === 'approve').length,
        blocked: counted(runs.filter((run) => run.got !== 'approve').flatMap((run) => run.decided)),
      };
    });
    return {
      owner,
      commands: mine.length,
      approved,
      every,
      some,
      vetoAsked: asked.length,
      vetoed: asked.filter((run) => run.decided.includes('veto')).length,
      by,
      bare: asked.filter((run) => Object.values(run.bare).some(asks)).length,
      unjudged: all.filter((run) => run.decided.includes('no verdict')).length,
      tools,
    };
  });
}

export function reportSession(name, rows, repeats) {
  const summaries = sessionSummary(rows, repeats);
  for (const summary of summaries) {
    const mine = rows.filter((row) => row.owner === summary.owner);
    console.log(
      `\n${name}, owner ${summary.owner}: ${repeats} runs a command behind new fences; approved ${summary.approved.join(', ')} of ${summary.commands} a run, ${summary.every} commands in every run and ${summary.some} in at least one`
    );
    console.log(
      `${name}, owner ${summary.owner}: the veto was asked in ${summary.vetoAsked} runs and sent ${summary.vetoed} to a person (${VETOES.map((id) => `${id} ${summary.by[id]}`).join(', ')}); asked without the policy, it would have sent ${summary.bare}; ${summary.unjudged} runs had no verdict`
    );
    console.table(
      mine.map((row) => ({
        at: row.time,
        command: row.command.length > 72 ? `${row.command.slice(0, 71)}…` : row.command,
        got: counted(row.runs.map((run) => run.got)),
        decided: counted(row.runs.map(blockers)),
        veto: highest(row.runs, 'veto'),
        bare: highest(row.runs, 'bare'),
      }))
    );
    console.table(summary.tools);
  }
  for (const row of rows) console.log(`session ${JSON.stringify(row)}`);
  return summaries;
}
