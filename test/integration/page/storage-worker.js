import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import init from '@sqlite.org/sqlite-wasm';
import { answerText, openAgent, openOpfsSqliteStorage } from '../../../src/index.ts';
import { cutOff } from './cut-off.js';
import { forgetRunningTasks, indexGoneRow } from './stale-index.js';

const params = new URL(self.location.href).searchParams;
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const forgotten = [];
faux.setResponses(
  params.getAll('answer').map((answer) => () => {
    if (params.get('stale') === 'running') forgotten.push(forgetRunningTasks(database));
    return fauxAssistantMessage(answer);
  })
);
const model = { provider: 'faux', modelId: 'faux-1' };
const saving = params.has('cut') ? cutOff(params.get('cut'), params.get('how')) : undefined;
let database;

const load = async () => {
  const sqlite3 = await init();
  const install = sqlite3.installOpfsSAHPoolVfs;
  sqlite3.installOpfsSAHPoolVfs = async (options) => {
    const pool = await install(options);
    const Opened = pool.OpfsSAHPoolDb;
    pool.OpfsSAHPoolDb = function (file) {
      database = new Opened(file);
      return database;
    };
    return pool;
  };
  return sqlite3;
};

async function session(directory, prompt) {
  const storage = await openOpfsSqliteStorage({
    directory,
    load,
    ...(params.has('agent') ? { agent: params.get('agent') } : {}),
  });
  const agent = await openAgent({ models, model, storage });
  const answer = prompt ? await agent.prompt(prompt) : null;
  for (let n = 0; n < Number(params.get('cones') ?? 0); n++) {
    await agent.agents.createCone(`many-${n}`, BACKGROUND_CONTEXT);
    self.postMessage({ made: n + 1 });
  }
  const cones = Object.values(agent.agents.state().cones).map((cone) => cone.name);
  const page = await agent.root.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  const entries = [...page.items].reverse();
  const kinds = entries.map((entry) => entry.kind);
  const said = entries.map((entry) => answerText(entry.model?.[0]?.content)).filter(Boolean);
  const integrity = database.selectValues('PRAGMA integrity_check');
  if (params.get('stale') === 'gone') indexGoneRow(database);
  if (params.has('hold')) {
    self.postMessage({ holding: true });
    return new Promise(() => {});
  }
  if (params.get('cut') === 'page') {
    saving();
    return agent.prompt('Cut off.').then(
      () => ({ said, saved: true }),
      () => ({ said, saved: false })
    );
  }
  await agent.close();
  return { answer, kinds, cones, said, integrity, forgotten };
}

async function run() {
  const first = await session(params.get('directory'), params.get('prompt'));
  if (!params.has('second')) return first;
  return { first, second: await session(params.get('second'), null) };
}

const held = async () =>
  (await navigator.locks.query()).held
    .map(({ name }) => name)
    .filter((name) => name.endsWith(`:${params.get('directory')}`));

run().then(
  (result) => self.postMessage(result),
  async (error) =>
    self.postMessage({
      error: String(error?.stack ?? error),
      message: error?.message,
      held: await held(),
    })
);
