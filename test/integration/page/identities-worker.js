import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  defineDocFamily,
  defineExtension,
  defineTask,
} from '@earendil-works/pi-durable';
import init from '@sqlite.org/sqlite-wasm';
import { answerText, openAgent, openOpfsSqliteStorage } from '../../../src/index.ts';

const params = new URL(self.location.href).searchParams;
const mode = params.get('mode');
const directory = params.get('directory');
const context = BACKGROUND_CONTEXT;
const LONE = String.fromCharCode(0xd800);
const LOW = String.fromCharCode(0xdc00);
const NUL = String.fromCharCode(0);
const FFFD = '\uFFFD';
const TASK = `SEEDED-VALUE-6${NUL}`;

const Seeded = defineDocFamily({
  kind: 'slicc.seeded',
  version: 1,
  scope: 'session',
  family: true,
  initial: () => ({ value: '' }),
});

const seededTask = defineTask({
  name: TASK,
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: (_task, runtime, using) =>
      runtime.commit(
        () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }),
        using
      ),
  },
});

function registry() {
  const made = createRegistry();
  made.install(defineExtension({ name: 'seeded-tasks', tasks: [seededTask] }));
  return made;
}

function models(answers) {
  const faux = fauxProvider();
  const made = createModels();
  made.setProvider(faux.provider);
  faux.setResponses(answers.map((answer) => fauxAssistantMessage([fauxText(answer)])));
  return made;
}

const model = { provider: 'faux', modelId: 'faux-1' };
const entry = { kind: 'slicc.seeded', data: {} };
const write = (cone, requestId) => cone.submit({ type: 'write', requestId, entry }, context);

async function seed() {
  const storage = await openOpfsSqliteStorage({ directory });
  const agent = await openAgent({ models: models([]), model, storage, registry: registry() });
  const cone = agent.cone();
  const ids = [];
  for (const requestId of [
    `SEEDED-VALUE-1${LONE}`,
    `SEEDED-VALUE-2${NUL}`,
    `SEEDED-VALUE-3${FFFD}`,
    `SEEDED-VALUE-3${LOW}`,
  ])
    ids.push(Number((await write(cone, requestId)).id));
  await agent.harness.commit(async (tx) => {
    (await tx.doc(Seeded, `SEEDED-VALUE-4${LONE}`, null)).value = 'SEEDED-VALUE-5';
  }, context);
  const task = await agent.harness.commit(
    (tx) =>
      tx.createTask(seededTask, null, {
        ownership: { kind: 'conversation' },
        conversationId: cone.id,
        background: true,
      }),
    context
  );
  await agent.harness.waitForTask(task, context);
  await agent.close();
  return { ids };
}

const shown = (value) => JSON.stringify(value);

async function reopen() {
  const ids = JSON.parse(params.get('ids'));
  const storage = await openOpfsSqliteStorage({ directory });
  const agent = await openAgent({
    models: models(['SEEDED-VALUE-7']),
    model,
    storage,
    registry: registry(),
  });
  const cone = agent.cone();
  const requests = [];
  for (const id of ids)
    requests.push(
      shown((await (await agent.harness.submission(id, context)).status(context)).requestId)
    );
  const again = Number((await write(cone, `SEEDED-VALUE-1${FFFD}`)).id);
  const fresh = Number((await write(cone, `SEEDED-VALUE-8${FFFD}`)).id);
  const doc = await agent.harness.snapshot(Seeded, `SEEDED-VALUE-4${FFFD}`, context);
  const asked = await cone.submit({ type: 'input', content: 'Still there?' }, context);
  const settled = await asked.wait(context);
  const page = await cone.entries({}, 50, undefined, context);
  const answer = [...page.items]
    .reverse()
    .filter((item) => item.kind === 'pi.assistant')
    .map((item) => answerText(item.model?.[0]?.content))
    .at(-1);
  await agent.close();
  return { requests, again, fresh, doc, settled: settled.status, answer };
}

const V3 = (column) => {
  const unescaped = `replace(${column}, '\\\\', '')`;
  return `(${unescaped} GLOB '*\\ud[89a-f]*' OR ${unescaped} GLOB '*\\u0000*')`;
};

async function read() {
  const sqlite3 = await init();
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'identities-read', directory });
  const db = new pool.OpfsSAHPoolDb('/agent.sqlite');
  try {
    const refused = db.selectValue(
      `SELECT (SELECT count(*) FROM tasks WHERE ${V3('kind')})
        + (SELECT count(*) FROM submissions WHERE request_id IS NOT NULL AND ${V3('request_id')})
        + (SELECT count(*) FROM documents WHERE ${V3('kind')} OR ${V3('key_value')})`
    );
    const pairs = [
      ['tasks', 'kind', 'kind'],
      ['submissions', 'request_id', 'requestId'],
      ['documents', 'key_value', 'key'],
    ].flatMap(([table, column, field]) =>
      db
        .selectArrays(
          `SELECT ${column}, record FROM ${table} WHERE ${column} LIKE '"SEEDED%' ORDER BY id`
        )
        .map(([stored, record]) => [stored, shown(JSON.parse(record)[field])])
    );
    return { refused, pairs };
  } finally {
    db.close();
    pool.pauseVfs();
  }
}

const modes = { seed, reopen, read };

modes[mode]().then(
  (result) => self.postMessage(result),
  (error) => self.postMessage({ error: String(error?.stack ?? error) })
);
