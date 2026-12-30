import { toolResults } from '@ai-ecoverse/pi-durable-extras/tool-results';
import { attachKernel } from '@ai-ecoverse/slicc-kernel';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Provider } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  createRegistry,
  type Harness,
  type ModelRef,
  type Registry,
  type Storage,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import {
  createToolSearchExtension,
  TOOL_SEARCH_TOOL_NAME,
} from '@earendil-works/pi-durable/tool-search';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { type Agent, type AgentOptions, openAgent } from './agent.ts';
import {
  type ApprovalJudge,
  approvalJudge,
  judgeModelOf,
  judgeSpender,
  ownerIntent,
  seedPolicy,
  verdictRecorder,
} from './approvals/index.ts';
import { STAGED_DIR, stagedDir } from './attachments.ts';
import { attachChanges, CHANGES_MS } from './changes/index.ts';
import { systemTimer } from './clock.ts';
import {
  codemodeExtension,
  codemodeTool,
  disabledBySettings,
  locateWasm,
  sandboxFactory,
} from './codemode/index.ts';
import { codexFetch } from './codex.ts';
import { COPILOT, COPILOT_BASES, copilotFetch } from './copilot.ts';
import { dreamKernel } from './dreams/kernel.ts';
import type { DreamEnv } from './dreams/state.ts';
import { type PiExtensions, setupPiExtensions } from './extensions/index.ts';
import { filePaths } from './files/opens.ts';
import { createTrust, type Trust } from './files/trust.ts';
import { attachFreezer } from './freezer/index.ts';
import { lateGelatiere } from './gelatiere/index.ts';
import { rooted } from './guests/account.ts';
import { type GuestAccounts, guestAccounts } from './guests/accounts.ts';
import { createGuestFolders } from './guests/folders.ts';
import { guestStore } from './guests/guard.ts';
import { clearLeftovers, leftoversShown } from './guests/leftovers.ts';
import { ownersTag, runTag } from './guests/tags.ts';
import { type AgentHost, hostAgent, type RunTimes } from './host.ts';
import { imageReads } from './images/index.ts';
import { intentExtension } from './intent/index.ts';
import { type Activity, createActivity } from './kernel/activity.ts';
import { type AgentUsers, agentUsers, modeOf, warnSupport } from './kernel/agent-users.ts';
import type { KernelClient } from './kernel/client.ts';
import { HOME, kernelEnvironment, SliccKernelEnv, type Writing } from './kernel/env.ts';
import { type ProcessGroups, processGroups } from './kernel/groups.ts';
import { backgroundJobs } from './kernel/jobs.ts';
import { CLEAN_TAG } from './kernel/sightings.ts';
import { adminOver, type UserClient, type UserClients, userClients } from './kernel/users.ts';
import { AGENT_DIR, type Layout, ROOT_HOME, ROOT_USER } from './layout.ts';
import {
  attachWorkerLease,
  closeWorkerLease,
  createWorkerLease,
  installWorkerLease,
} from './lease/wire.ts';
import { type Licks, setupLicks } from './licks/index.ts';
import { lickTriage } from './licks/triage.ts';
import { LOCAL, LOCAL_BASE } from './local.ts';
import { type McpAccounts, setupMcp } from './mcp/index.ts';
import type { MemoryEntry } from './memory/format.ts';
import { setupMemory } from './memory/index.ts';
import { markInputs } from './memory/origin.ts';
import { modelsCommand } from './models/index.ts';
import {
  pageOnly,
  type Reach,
  showsRedirects,
  type Transport,
  transportFetch,
  transportReach,
} from './net.ts';
import { MCP_CALLBACK, mcpRedirect } from './oauth/callback.ts';
import { type PluginPlace, pluginPlaces } from './plugins/plugins.ts';
import { createPreviews } from './previews/index.ts';
import { sliccPrompt } from './prompt.ts';
import { AZURE, azureBase, VERTEX } from './providers.ts';
import { ranExtension } from './ran/index.ts';
import { createPages } from './remote/pages.ts';
import { identity } from './scoops/identity.ts';
import { type Assets, packageAssets, type ScoopsRuntime, setupScoops } from './scoops/index.ts';
import { vaultCredentials } from './secrets/credentials.ts';
import {
  BEDROCK_ENDPOINTS,
  basesMatch,
  type ModelBases,
  modelRoute,
  VERTEX_ENDPOINT,
  vaultEndpoints,
} from './secrets/endpoints.ts';
import { secretsExtension, shellGrants } from './secrets/extension.ts';
import { grantFetch, mcpFetch, vaultFetch } from './secrets/fetch.ts';
import { keysMoved, type Wiped, wipeLegacy } from './secrets/legacy.ts';
import { secretNames } from './secrets/names.ts';
import { type VaultRecords, vaultRecords } from './secrets/records.ts';
import { scrubWith } from './secrets/scrub.ts';
import { fileStore, type PlainStore } from './secrets/store.ts';
import { keysOverHttp, listenVault, Vault, WAITING_MS } from './secrets/vault.ts';
import { type Choosable, unfreeze, unfreezeCreated } from './selection.ts';
import {
  BEDROCK,
  catalogStore,
  createAgentSettings,
  createSliccModels,
  keylessOf,
  providerFields,
  readyOf,
  resolveDefaultModel,
  sliccProviders,
} from './settings.ts';
import { RELOAD_MS, setupSkills } from './skills/index.ts';
import { type SprinklesAttach, setupSprinkles } from './sprinkles/index.ts';
import { openOpfsSqliteStorage } from './sqlite.ts';
import { type Staging, workerStaging } from './staging.ts';
import {
  agentVersion,
  browserConnected,
  commandsOnPath,
  kernelBoot,
  transportName,
} from './system.ts';
import { titlesExtension } from './titles/extension.ts';
import { intentsOn, labeler, settingsText, titler } from './titles/generate.ts';
import { attachLabels } from './titles/labels.ts';
import { fromStorage, Unopened } from './unopened.ts';
import { type KernelPorts, kernelPorts, serveConnections, type WorkerScope } from './worker.ts';

export interface AgentWorkerScope extends WorkerScope {
  fetch: typeof fetch;
  location: { origin: string; href?: string };
}

export type KernelAttach = (port: MessagePort) => Promise<KernelClient & { transport: Transport }>;

export interface AgentWorkerOptions {
  model?: ModelRef;
  providers?: Provider[];
  attach?: KernelAttach;
  store?: () => Promise<PlainStore>;
  storage?: () => Promise<Storage>;
  assets?: Assets;
  codemodeWasm?: () => Promise<WebAssembly.Module | undefined>;
  codemodeWorker?: string | URL;
  catalog?: string;
  users?: boolean;
  mcpRedirect?: string;
  approvalMs?: number;
  stagedMs?: number;
  runTimes?: RunTimes;
  piExtensions?: boolean;
}

type WorkerStartOptions = AgentWorkerOptions & {
  holdLease?: 'published' | 'reserve';
};

export function usersOf(
  admin: MessagePort | undefined,
  wanted: boolean | undefined,
  attach: KernelAttach
): UserClients | undefined {
  if (!admin) return undefined;
  if (wanted === false) {
    admin.close();
    return undefined;
  }
  return userClients(adminOver(admin), attach as (port: MessagePort) => Promise<UserClient>);
}

export const STORE_DIR = '/.slicc';
export const ACCOUNTS_FILE = `${STORE_DIR}/accounts.json`;
export const MODELS_FILE = `${STORE_DIR}/models.json`;

async function attached(
  ports: Promise<KernelPorts>,
  options: AgentWorkerOptions,
  serverId: string
) {
  const wiped = await wipeLegacy();
  const attach: KernelAttach = options.attach ?? attachKernel;
  const { kernel, admin, lease, left } = await ports;
  const client = await attach(kernel);
  const users = usersOf(admin, options.users, attach);
  await warnSupport(users, client, options.users);
  const home = new SliccKernelEnv(client, { cwd: HOME });
  const stored = privateStore(home, serverId);
  stored.catch(() => undefined);
  return {
    client,
    users,
    home,
    wiped,
    stored,
    lease,
    given: { ...(users ? { users } : {}), left },
    at: { home: HOME, ...(users ? { agentDir: AGENT_DIR } : {}) },
  };
}

function privateStore(env: SliccKernelEnv, serverId: string): Promise<unknown> {
  return env.exec(
    `mkdir -p ${STORE_DIR} && chmod 700 ${STORE_DIR} && rm -rf ${STAGED_DIR} && mkdir -p ${stagedDir(serverId)}`,
    undefined,
    BACKGROUND_CONTEXT
  );
}

async function settingsFile(client: KernelClient, dir = `${HOME}/.pi/agent`) {
  const settings = await client.fs.readFile(`${dir}/settings.json`).catch(() => undefined);
  return settings === undefined ? undefined : new TextDecoder().decode(settings);
}

export async function codemodeTools(
  client: KernelClient,
  options: AgentWorkerOptions,
  native: typeof fetch,
  reached: Pick<Parameters<typeof codemodeTool>[0], 'extra' | 'apart'>,
  dir?: string
): Promise<{ tools: ToolRegistration[]; toolSearch: boolean }> {
  const text = await settingsFile(client, dir);
  const toolSearch = !disabledBySettings(text, TOOL_SEARCH_TOOL_NAME);
  if (disabledBySettings(text)) return { tools: [], toolSearch };
  const sandbox = sandboxFactory(
    options.codemodeWasm ?? (() => locateWasm(native, new URL(import.meta.url))),
    options.codemodeWorker
  );
  return {
    tools: [
      codemodeTool({
        declared: CodingTools.tools as readonly ToolRegistration[],
        sandbox,
        ...reached,
      }),
    ],
    toolSearch,
  };
}

async function scripting(
  ready: { native: typeof fetch; registry: Registry },
  client: KernelClient,
  options: AgentWorkerOptions,
  at: { agentDir?: string },
  agent: () => Agent | undefined
) {
  const mcp = setupMcp(ready.registry);
  const apart = guestStore(() => agent()?.harness);
  const reached = { extra: mcp.codemode, apart };
  return { mcp, chosen: await codemodeTools(client, options, ready.native, reached, at.agentDir) };
}

export function seesImages(models: Pick<Models, 'getModel'>, ref: ModelRef | undefined): boolean {
  const found = ref && models.getModel(ref.provider, ref.modelId);
  return found ? found.input.includes('image') : true;
}

export { MCP_CALLBACK, mcpRedirect };

type Extended = { extensions: PiExtensions };

export async function openUnfrozen(
  options: AgentWorkerOptions,
  { choosable: chosen }: { choosable: Choosable },
  {
    models,
    registry,
    paths,
    extensions,
  }: Pick<AgentOptions, 'models' | 'registry' | 'paths'> & Extended,
  base: Pick<AgentOptions, 'model' | 'env'>,
  cleared: (harness: Harness) => Promise<void>
): Promise<Agent> {
  const storage = await (options.storage ?? (() => openOpfsSqliteStorage()))().catch((error) => {
    throw new Unopened(error);
  });
  const opened = openAgent({
    ...base,
    models,
    registry,
    paths,
    storage,
    conversationCreated: unfreezeCreated(chosen),
    beforeResume: async (harness, using) => {
      await cleared(harness);
      await extensions.activate(harness, using);
      await markInputs(harness, using);
      return unfreeze(harness, storage, chosen, using);
    },
  });
  return opened.catch((error) => {
    throw fromStorage(error) ? new Unopened(error) : error;
  });
}

async function secretsFor(home: SliccKernelEnv, vault: Vault) {
  scrubWith(vault);
  const names = secretNames(home, vault);
  await names.refresh(BACKGROUND_CONTEXT);
  await names.watch(BACKGROUND_CONTEXT);
  return names;
}

export function modelBases(
  providers: readonly Provider[],
  models: Pick<ReturnType<typeof createSliccModels>, 'getModels'>,
  env: (providerId: string) => Readonly<Record<string, string>> | undefined = () => undefined
): ModelBases[] {
  return providers.map((provider) => ({
    provider: provider.id,
    urls: [
      ...new Set(
        [
          provider.baseUrl,
          ...models.getModels(provider.id).map((model) => model.baseUrl),
          ...(provider.id === BEDROCK ? BEDROCK_ENDPOINTS : []),
          ...(provider.id === AZURE ? [azureBase(env(provider.id) ?? {})] : []),
          ...(provider.id === VERTEX ? [VERTEX_ENDPOINT] : []),
          ...(provider.id === LOCAL ? [env(provider.id)?.[LOCAL_BASE]] : []),
          ...(provider.id === COPILOT ? COPILOT_BASES : []),
        ].filter((url): url is string => typeof url === 'string' && url !== '')
      ),
    ],
  }));
}

function mcpVault(
  vault: Vault,
  made: { store: PlainStore; records: VaultRecords; endpoints: ReturnType<typeof vaultEndpoints> }
) {
  const { store, records, endpoints } = made;
  return {
    store,
    vault: {
      records,
      fetch: (server: string, base: typeof fetch) => mcpFetch(vault, base, server),
      grant: (server: string, base: typeof fetch) => grantFetch(vault, server, base),
      servers: endpoints.servers,
      token: endpoints.token,
    },
  };
}

function hostSecrets(
  vault: Vault,
  names: Awaited<ReturnType<typeof secretsFor>>,
  parts: readonly { close(): void }[]
) {
  return {
    vault: vault.state,
    list: () => names.state.value,
    close: () => {
      for (const part of parts) part.close();
    },
  };
}

export async function modelsOf(
  scope: AgentWorkerScope,
  options: AgentWorkerOptions,
  given: { vault: Vault; home: SliccKernelEnv; transport: typeof fetch; version: string }
) {
  const { vault, home, transport, version } = given;
  const store = await (options.store ?? (async () => fileStore(home, ACCOUNTS_FILE)))();
  const records = vaultRecords(vault);
  const loaded = records.refresh(BACKGROUND_CONTEXT).catch(() => undefined);
  const providers = options.providers ?? sliccProviders(version);
  const fields = await providerFields(store, providers);
  const keyless = keylessOf(records, fields);
  const bare = () => providers.map((provider) => provider.id).filter(keyless);
  const httpKeys = () => keysOverHttp(vault.release);
  const ready = readyOf(records, fields, httpKeys);
  const credentials = vaultCredentials(records, fields.env, ready, bare);
  const models = createSliccModels(
    credentials,
    providers,
    catalogStore(fileStore(home, MODELS_FILE))
  );
  await models.refresh({ allowNetwork: false }).catch(() => undefined);
  const bases = () =>
    modelBases(providers, models, fields.env).filter((entry) => !keyless(entry.provider));
  const loose = () =>
    modelBases(providers, models, fields.env).filter((entry) => keyless(entry.provider));
  scope.fetch = codexFetch(
    vaultFetch(
      vault,
      transport,
      modelRoute(bases, () => records.state.value),
      records.rejecting,
      basesMatch(loose)
    )
  );
  scope.fetch = copilotFetch(scope.fetch, transport);
  const endpoints = vaultEndpoints(vault);
  const defaultModel = async () => {
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, WAITING_MS))]);
    return resolveDefaultModel(credentials, providers, models);
  };
  return {
    store,
    records,
    providers,
    fields,
    httpKeys,
    models,
    bases,
    endpoints,
    defaultModel,
  };
}

export function baseRegistry(facts: Awaited<ReturnType<typeof factsOf>>, paths = filePaths()) {
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(paths.extension);
  registry.install(sliccPrompt(facts));
  const read = (CodingTools.tools as readonly ToolRegistration[]).find(
    (tool) => tool.name === 'read'
  ) as ToolRegistration;
  registry.install(imageReads(read));
  registry.install(
    toolResults(CodingTools.tools as readonly ToolRegistration[], { setTimer: systemTimer })
  );
  return registry;
}

async function factsOf(client: KernelClient & { transport: Transport }, native: typeof fetch) {
  const [version, commands, browser] = await Promise.all([
    agentVersion((url) => native(url)),
    commandsOnPath(client),
    browserConnected(client),
  ]);
  return { version, commands, transport: transportName(client.transport), browser };
}

function routeFetch(scope: AgentWorkerScope, client: KernelClient & { transport: Transport }) {
  const native = scope.fetch.bind(scope);
  const loopback = client.loopbackFetch?.bind(client);
  const transport = transportFetch(client.transport, scope.location.origin, native, loopback);
  scope.fetch = transport;
  return { native, transport };
}

async function prepare(
  scope: AgentWorkerScope,
  kernel: {
    client: KernelClient & { transport: Transport };
    home: SliccKernelEnv;
    vault: Vault;
    stored: Promise<unknown>;
  },
  options: AgentWorkerOptions
) {
  const { native, transport } = routeFetch(scope, kernel.client);
  const [names, facts] = await Promise.all([
    secretsFor(kernel.home, kernel.vault),
    factsOf(kernel.client, native),
    kernel.stored,
  ]);
  const made = await modelsOf(scope, options, {
    vault: kernel.vault,
    home: kernel.home,
    transport,
    version: facts.version,
  });
  const paths = filePaths();
  const registry = baseRegistry(facts, paths);
  const extensions = await piExtensions(registry, kernel.home, options.piExtensions);
  registry.install(paths.again);
  return {
    names,
    native,
    transport,
    facts,
    ...made,
    reach: transportReach(kernel.client),
    registry,
    paths,
    extensions,
  };
}

function modelsOfAgent(
  agent: Agent,
  settings: Awaited<ReturnType<typeof createAgentSettings>>,
  catalog: Models,
  vault: Vault
) {
  const locked = () => vault.state.value.locked !== 'no';
  return modelsCommand({ agents: agent.agents, settings, catalog, locked });
}

export async function settingsOf(
  made: Awaited<ReturnType<typeof modelsOf>> & { reach: Reach },
  mcp: McpAccounts,
  moved: {
    agent: Agent;
    vault: Vault;
    wiped: Wiped;
    licks: Licks;
    intents: boolean;
    boot: string | null;
  }
) {
  const { models, records, fields, httpKeys, providers, reach } = made;
  const keys = await keysMoved(moved.agent.harness, { records, vault: moved.vault }, moved.wiped);
  const { harness } = moved.agent;
  const { state: floor } = moved.vault;
  const settings = await createAgentSettings(models, { records, fields, httpKeys }, providers, {
    mcp,
    leftovers: await leftoversShown(harness, floor, moved.boot, BACKGROUND_CONTEXT),
    moved: keys,
    reach,
    vault: moved.vault,
    intents: moved.intents,
  });
  settings.state.subscribe(() => void moved.licks.flush(BACKGROUND_CONTEXT).catch(() => undefined));
  return settings;
}

async function setupApprovals(
  models: Models,
  home: SliccKernelEnv,
  at: { home: string; agentDir?: string },
  agent: Agent,
  memories: () => readonly MemoryEntry[],
  options: Pick<AgentWorkerOptions, 'approvalMs'>
) {
  const { approvalMs } = options;
  await seedPolicy(home, BACKGROUND_CONTEXT).catch(() => false);
  const settings = settingsText(home, HOME, at.agentDir);
  const intent = ownerIntent({ env: home, agents: agent.agents, memories, harness: agent.harness });
  const judge: ApprovalJudge = {
    judge: approvalJudge({
      models,
      model: async (context) => judgeModelOf(await settings(context)),
      intent,
      spend: judgeSpender((agentId, context) => agent.agents.conversation(agentId, context)),
    }),
    record: verdictRecorder((agentId, context) => agent.agents.conversation(agentId, context)),
  };
  return { judge, intent, ...(approvalMs ? { approvalMs } : {}) };
}

function setupTitles(
  registry: ReturnType<typeof createRegistry>,
  models: Models,
  home: SliccKernelEnv,
  at: { home: string; agentDir?: string },
  opened: () => Agent | undefined
) {
  const settings = settingsText(home, HOME, at.agentDir);
  const titleFn = titler(models, settings);
  const titles = titlesExtension({
    agents: () => opened()?.agents,
    harness: () => opened()?.harness,
    title: () => titleFn,
  });
  registry.install(titles.extension);
  return { titleFn, cancel: titles.cancel, label: labeler(models, settings) };
}

function freezerOf(
  agent: Agent,
  parts: {
    home: SliccKernelEnv;
    memory: ReturnType<typeof setupMemory>;
    titles: ReturnType<typeof setupTitles>;
    people: AgentUsers | undefined;
    users: UserClients | undefined;
    ready: { providers: readonly Provider[]; models: ReturnType<typeof createSliccModels> };
    licks: ReturnType<typeof setupLicks>;
  }
) {
  const { home, memory, titles, people, users, ready } = parts;
  const freezer = attachFreezer({
    harness: agent.harness,
    agents: agent.agents,
    env: home,
    extract: memory.extract,
    title: titles.titleFn,
    cancelTitle: titles.cancel,
    ...(people ? { layout: people.layout } : {}),
    imports: {
      env: home,
      memoryHome: people ? ROOT_HOME : HOME,
      catalog: ready.models,
      providers: ready.providers,
      ...(users ? { users: users.users } : {}),
      ...(people ? { envOf: (cone: string) => people.envOfAgent(`cone:${cone}`) } : {}),
    },
  });
  parts.licks.licks.guard(freezer.frozenTarget);
  return freezer;
}

function attachSprinkles(
  agent: Agent,
  licks: Licks,
  env: SliccKernelEnv,
  client: KernelClient,
  people: AgentUsers | undefined,
  more: Pick<SprinklesAttach, 'intercept' | 'assets'>
) {
  return setupSprinkles().attach(
    {
      ...more,
      harness: agent.harness,
      agents: agent.agents,
      licks,
      env,
      reloadMs: RELOAD_MS,
      kernelOf: async () => ({ client, user: ROOT_USER }),
      ...(people?.sprinkles() ?? {}),
    },
    BACKGROUND_CONTEXT
  );
}

function dreamsOf(
  client: KernelClient,
  home: SliccKernelEnv,
  users: UserClients | undefined,
  people: AgentUsers | undefined,
  more: { licks: Licks; env: DreamEnv }
) {
  return {
    kernel: dreamKernel({ mode: modeOf(client), root: home, pool: users, people }),
    ...more,
  };
}

const NO_EXTENSIONS: PiExtensions = {
  activate: async () => undefined,
  attach: async () => undefined,
};

function piExtensions(registry: Registry, env: ExecutionEnv, enabled?: boolean) {
  return enabled
    ? setupPiExtensions(registry, { env, cwd: HOME }, BACKGROUND_CONTEXT)
    : Promise.resolve(NO_EXTENSIONS);
}

async function asking(
  host: AgentHost,
  agent: Agent,
  { extensions }: Extended,
  licks: Licks,
  { marks }: Pick<Trust, 'marks'>
) {
  const agentId = agent.agents.state().active;
  await extensions.attach({
    harness: agent.harness,
    approvals: host.approvals,
    licks,
    marks,
    agentId,
    home: HOME,
  });
  return host;
}

function guestsOf(
  client: KernelClient,
  pool: UserClients | undefined,
  root: SliccKernelEnv,
  owners: OwnersEnv
) {
  const { promise: harness, resolve: opened } = Promise.withResolvers<Agent['harness']>();
  const mode = modeOf(client);
  const accounts = guestAccounts({ mode, pool, client, root, harness, scrub: owners.scrub });
  const plain = kernelEnvironment(client, owners);
  return { opened, accounts, plain, guarded: guestEnvironment(client, accounts, owners) };
}

type EnvParts = NonNullable<Parameters<typeof kernelEnvironment>[1]>;

type OwnersEnv = EnvParts & Required<Pick<EnvParts, 'activity' | 'scrub' | 'identify'>>;

const clearing =
  (
    { active }: Pick<GuestAccounts, 'active'>,
    client: KernelClient,
    env: ExecutionEnv,
    booted: { version: string; boot: string | null }
  ) =>
  async (harness: Harness) => {
    if (active)
      await clearLeftovers({ harness, client, env, ...booted }, BACKGROUND_CONTEXT).catch(
        (error: Error) => console.warn(`slicc-agent: after earlier guests: ${error.message}`)
      );
  };

function guestEnvironment(client: KernelClient, accounts: GuestAccounts, owners: OwnersEnv) {
  const { spawn: _, ...parts } = owners;
  const { identify, tagOf } = parts;
  const strict = accounts.active && tagOf ? { tagOf: ownersTag(tagOf) } : {};
  return accounts.environment(kernelEnvironment(client, { ...owners, ...strict }), (route) =>
    kernelEnvironment(client, {
      ...parts,
      activity: accounts.noticing(parts.activity),
      apart: true,
      identify: async (target, context) => {
        const {
          SLICC_AGENT: _agent,
          PLAYWRIGHT_CLI_SESSION: _tab,
          ...told
        } = await identify(target, context);
        return told;
      },
      route: async () => route,
    })
  );
}

function kernelParts(client: KernelClient) {
  return {
    activity: createActivity(),
    groups: processGroups(client),
    jobs: backgroundJobs(client),
  };
}

function trusting(client: KernelClient, groups: ProcessGroups, opened: () => Agent | undefined) {
  const trust = Promise.withResolvers<Trust>();
  const tagOf = modeOf(client) === 'off' ? undefined : runTag(() => opened()?.harness);
  return {
    hooks: {
      ...(tagOf ? { tagOf } : {}),
      writingBy:
        (owner: number): Writing =>
        async (path, bytes, write, context) => {
          const tag = tagOf ? await tagOf(owner, context) : CLEAN_TAG;
          await (await trust.promise).writing(path, bytes, tag, write);
        },
    },
    async start({ harness, agents }: Agent, licks: Pick<Licks, 'deliver'>) {
      const options = { harness, agents, licks, groups, fs: client.fs };
      trust.resolve(await createTrust(options, BACKGROUND_CONTEXT));
      return trust.promise;
    },
  };
}

async function guestParts(
  { harness, agents }: Agent,
  accounts: GuestAccounts,
  people: AgentUsers | undefined,
  more: { trust: Trust; activity: Activity; vault: Vault; client: KernelClient; home: ExecutionEnv }
) {
  if (!people || !accounts.active) return { guestAccounts: accounts };
  const clientOf = (cone: string) => people.accounts.client(`cone:${cone}`);
  const { trust, activity, vault, client, home } = more;
  const root = {
    fs: client.fs,
    run: (script: string, context: Context) => rooted(home, script, context),
  };
  const guests = { harness, agents, accounts, root };
  const options = { ...guests, clientOf, trust, activity, floor: vault.state };
  return { guestAccounts: accounts, guestFolders: await createGuestFolders(options) };
}

function changesOf({ agents }: Agent, env: ExecutionEnv, vault: Vault, users?: Layout) {
  return attachChanges({ agents, env, users, reloadMs: CHANGES_MS, floor: vault.state });
}

function monitorOf(kernel: KernelClient, groups: ProcessGroups, users: UserClients | undefined) {
  return { kernel, groups, ...(users ? { users: () => users.users.list() } : {}) };
}

function mcpReach(
  scope: AgentWorkerScope,
  transport: Transport,
  places: () => Promise<PluginPlace[]>
) {
  return {
    cors: pageOnly(transport),
    origin: scope.location.origin,
    redirects: () => showsRedirects(transport),
    places,
  };
}

export async function start(
  scope: AgentWorkerScope,
  ports: Promise<KernelPorts>,
  options: AgentWorkerOptions,
  vault: Vault
): Promise<AgentHost> {
  const serverId = (await ports).id ?? crypto.randomUUID();
  const { client, users, home, at, ...up } = await attached(ports, options, serverId);
  const ready = await prepare(scope, { client, home, vault, stored: up.stored }, options);
  const { names, transport, facts, models, registry, records, endpoints } = ready;
  const memory = setupMemory(registry);
  const coding = CodingTools.tools as readonly ToolRegistration[];
  const { mcp, chosen } = await scripting(ready, client, options, at, () => opened);
  const intents = await installCoding(registry, coding, chosen, client, at.agentDir, memory.dreams);
  const lease = bootLease(scope, up.lease, options, registry);
  const licks = setupLicks(registry, transport);
  licks.licks.triage(lickTriage(models));
  const scoops = setupScoops(registry, licks.licks, [...coding, ...chosen.tools, ...memory.tools]);
  const skills = setupSkills(registry, licks.licks);
  registry.install(secretsExtension({ names, vault, dreams: memory.dreams }));
  const titles = setupTitles(registry, models, home, at, () => opened);
  const parts = kernelParts(client);
  const model = options.model ?? (await ready.defaultModel());
  let opened: Agent | undefined;
  const files = trusting(client, parts.groups, () => opened);
  const people = users ? agentUsers(users, client, home, () => opened?.agents) : undefined;
  const envs = guestsOf(client, users, home, {
    ...parts,
    identify: identity(() => opened?.agents, model),
    scrub: vault,
    spawn: shellGrants(names),
    route: memory.route(people),
    ...files.hooks,
  });
  const booted = { version: facts.version, boot: await kernelBoot(client) };
  const cleared = clearing(envs.accounts, client, home, booted);
  const agent = await openUnfrozen(options, scoops, ready, { model, env: envs.guarded }, cleared);
  opened = agent;
  envs.opened(agent.harness);
  attachWorkerLease(lease, agent.agents, agent.harness);
  await people?.start(agent.agents);
  const trust = await files.start(agent, licks.licks);
  const trusted = { ...at, trust };
  const freezer = freezerOf(agent, { home, memory, titles, people, users, ready, licks });
  await freezer.swept;
  const sources = licks.attach(agent, {
    env: home,
    home: HOME,
    trust,
    models,
    activity: parts.activity,
    jobs: parts.jobs,
    ...(people ? { dirs: () => people.lickDirs(), cronUser: people.cronUser.bind(people) } : {}),
  });
  await sources.start(BACKGROUND_CONTEXT);
  await sources.boot(booted, BACKGROUND_CONTEXT);
  const skillsRuntime = await skills.attach(
    {
      env: home,
      ...trusted,
      assets: options.assets ?? packageAssets(),
      reloadMs: RELOAD_MS,
      ...(people ? { people: people.people } : {}),
    },
    BACKGROUND_CONTEXT
  );
  const mcpRuntime = await mcp.attach(
    {
      env: home,
      ...trusted,
      ...mcpVault(vault, ready),
      licks: licks.licks,
      fetch: transport,
      version: facts.version,
      reloadMs: RELOAD_MS,
      codemode: chosen.tools.length > 0,
      toolSearch: chosen.toolSearch,
      redirect: options.mcpRedirect ?? mcpRedirect(scope.location),
      ...mcpReach(scope, client.transport, pluginPlaces(home, HOME, people?.people)),
    },
    BACKGROUND_CONTEXT
  );
  const gelatiere = lateGelatiere();
  const sprinkles = await attachSprinkles(agent, licks.licks, home, client, people, {
    intercept: gelatiere.intercept,
    assets: options.assets ?? packageAssets(),
  });
  people?.follow([sources, skillsRuntime, sprinkles, mcpRuntime]);
  let roles: ScoopsRuntime | undefined;
  const memoryRuntime = await memory.attach(
    {
      harness: agent.harness,
      agents: agent.agents,
      env: home,
      ...trusted,
      ...(people ? { home: ROOT_HOME } : {}),
      held: gelatiere.held,
      reloadMs: RELOAD_MS,
      roles: async (using) => roles?.roles(using),
      floor: vault.state,
      dreams: dreamsOf(client, home, users, people, { licks: licks.licks, env: envs.plain }),
    },
    BACKGROUND_CONTEXT
  );
  const moved = { agent, vault, wiped: up.wiped, licks: licks.licks, intents, boot: booted.boot };
  const settings = await settingsOf(ready, mcpRuntime, moved);
  const pages = createPages({ claim: sprinkles.claim });
  const runtime = await scoops.attach(
    {
      harness: agent.harness,
      agents: agent.agents,
      groups: parts.groups,
      env: home,
      ...at,
      ...(people ? { layout: people.layout, spools: people.spools } : {}),
      alive: alive(client),
      memory: memoryRuntime.command,
      gelatiere: gelatiere.command,
      freezer: freezer.command,
      models: modelsOfAgent(agent, settings, models, vault),
      panel: pages.command,
      webhook: sources.webhook,
      sprinkle: sprinkles.lick,
      mcp: mcp.direct,
      ...(options.assets ? { assets: options.assets } : {}),
    },
    BACKGROUND_CONTEXT
  );
  roles = runtime;
  gelatiere.attach({
    ...agent,
    licks: licks.licks,
    env: home,
    home: HOME,
    trust,
    ...(await people?.gelatiere(home)),
    scoops: scoops.scoops,
    roles: runtime.roles,
    assets: options.assets ?? packageAssets(),
    fetch: scope.fetch,
    skills: skillsRuntime.skills,
    ...(options.catalog ? { catalog: options.catalog } : {}),
  });
  await memoryRuntime.reload(BACKGROUND_CONTEXT).catch(() => undefined);
  const staging = workerStaging(serverId, { maxAgeMs: options.stagedMs });
  const host = await hostAgent(agent, {
    serverId,
    ...(await setupApprovals(models, home, at, agent, memoryRuntime.originals, options)),
    settings,
    licks: { licks: licks.licks, sources },
    scoops: { scoops: scoops.scoops, runtime },
    skills: skillsRuntime,
    sprinkles,
    memory: memoryRuntime,
    freezer,
    changes: changesOf(agent, home, vault, people?.layout),
    ...up.given,
    ...(await guestParts(agent, envs.accounts, people, { trust, vault, client, home, ...parts })),
    pages,
    labels: await attachLabels({ ...agent, label: titles.label, vault: vault.state, intents }),
    previews: createPreviews({ fetch: transport }),
    mcp: mcpRuntime,
    secrets: hostSecrets(vault, names, [names, records, endpoints]),
    uploads: { env: envs.plain, sees: seesImages.bind(null, models), staging },
    runs: { kernel: client, boot: booted.boot, ...options.runTimes },
    monitor: monitorOf(client, parts.groups, users),
  });
  return closing(await asking(host, agent, ready, licks.licks, trust), staging, lease, trust);
}

async function installCoding(
  registry: { install(extension: unknown): void },
  coding: readonly ToolRegistration[],
  chosen: { tools: readonly ToolRegistration[]; toolSearch?: boolean },
  client: KernelClient,
  agentDir: string | undefined,
  dreams: Parameters<typeof ranExtension>[2]
) {
  const codemode = chosen.tools;
  registry.install(codemodeExtension(codemode));
  const intents = intentsOn(await settingsFile(client, agentDir));
  registry.install(intentExtension([...coding, ...codemode], intents));
  registry.install(ranExtension(coding, client, dreams));
  if (chosen.toolSearch) registry.install(createToolSearchExtension());
  return intents;
}

function bootLease(
  scope: AgentWorkerScope,
  leasePort: MessagePort | undefined,
  options: AgentWorkerOptions,
  registry: { install(extension: unknown): void }
) {
  const lease = createWorkerLease(leasePort, scope, (options as WorkerStartOptions).holdLease);
  installWorkerLease(registry, lease);
  return lease;
}

function closing(
  host: AgentHost,
  staging: Staging,
  lease: ReturnType<typeof createWorkerLease>,
  trust: Pick<Trust, 'close'>
): AgentHost {
  const close = host.close;
  return Object.assign(host, {
    close: () => {
      closeWorkerLease(lease);
      staging.close();
      trust.close();
      return close();
    },
  });
}

export function alive(client: KernelClient) {
  return async (pid: number): Promise<boolean> => {
    if (!client.ps) return true;
    return (await client.ps()).some((process) => process.pid === pid);
  };
}

export function runAgentWorker(
  scope: AgentWorkerScope,
  options: AgentWorkerOptions = {}
): Promise<AgentHost> {
  const vault = new Vault();
  listenVault(scope, vault);
  const host = start(scope, kernelPorts(scope), options as WorkerStartOptions, vault);
  host.catch(() => undefined);
  serveConnections(scope, host);
  return host;
}
