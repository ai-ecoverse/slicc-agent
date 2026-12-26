import type { Contract } from '@earendil-works/chord';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { BlockedReason, ConversationView } from '@earendil-works/pi-durable';
import type { Approval, ApprovalDecided, ApprovalDecision } from './approvals/index.ts';
import type {
  ApprovalPolicy,
  ApprovalPolicyChange,
  ApprovalPolicySet,
} from './approvals/policy.ts';
import type { RunAnswer } from './approvals/run.ts';
import type { NoticeAnswer, RunNotice } from './approvals/run-notice.ts';
import type { Runnable } from './approvals/runnable.ts';
import type { AgentSudo } from './approvals/sudo.ts';
import type { SendAttachment, ShownAttachment } from './attachments.ts';
import type { ChangesView } from './changes/git.ts';
import type { FrozenCone } from './freezer/index.ts';
import type { ImportProgress, ImportResult } from './freezer/v6.ts';
import type { GuestFolders, GuestFoldersState, GuestSharing } from './guests/folder-types.ts';
import type { GuestOpened, Proposed, ProposeRequest } from './guests/index.ts';
import type { Leftovers } from './guests/leftovers.ts';
import type {
  GuestDraft,
  GuestGates,
  GuestSeat,
  ShownAlwaysTool,
  WorkOffer,
} from './guests/seats.ts';
import type { MemoryEntry, MemoryScope, MemoryTag } from './memory/format.ts';
import type { LinkPreview } from './previews/index.ts';
import type { EntriesPage, EntriesRequest } from './remote/history.ts';
import type { AgentRemote } from './remote/host.ts';
import type { AgentPages } from './remote/pages.ts';
import type { VaultState } from './secrets/vault.ts';
import { contract } from './serving.ts';
import type { DeviceSignIn } from './sign-ins.ts';
import type { SkillPackage, SkillSource } from './skills/skills.ts';
import type { Sprinkle } from './sprinkles/kind.ts';
import type { State } from './state.ts';
import { CHORD_PROTOCOL, type Hello, WIRE } from './wire.ts';

export type SendMode = 'steer' | 'followUp' | 'reject';

export interface SendRequest {
  text: string;
  whenBusy: SendMode;
  requestId: string | null;
  agentId?: string | null;
  attachments?: SendAttachment[];
}

export interface OperationError {
  code: string;
  message: string;
}

export type SendResponse =
  | { accepted: true; submissionId: string; error: null }
  | { accepted: false; submissionId: null; error: OperationError };

export type PromptResult =
  | { status: 'done'; text: string; reason: null }
  | { status: 'unanswered'; text: null; reason: string };

export interface AgentControl {
  send(request: SendRequest, context: Context): Promise<SendResponse>;
  wait(submissionId: string, context: Context): Promise<PromptResult>;
  withdraw(
    submissionId: string,
    context: Context
  ): Promise<{ outcome: 'withdrawn' | 'already_placed' | 'not_found' }>;
  abort(context: Context): Promise<void>;
  compact(instructions: string | null, context: Context): Promise<SendResponse>;
  compactAgent(
    agentId: string,
    instructions: string | null,
    context: Context
  ): Promise<SendResponse>;
  reset(handoff: string | null, context: Context): Promise<void>;
  configure(change: AgentSettingsChange, context: Context): Promise<void>;
  rewind(messageId: string | null, context: Context): Promise<Rewound>;
  rewindAgent(agentId: string, messageId: string | null, context: Context): Promise<Rewound>;
  resolveLick(
    lickId: string,
    state: 'confirmed' | 'dismissed',
    context: Context
  ): Promise<LickResolved>;
  resolveAgentLick(
    agentId: string,
    lickId: string,
    state: 'confirmed' | 'dismissed',
    context: Context
  ): Promise<LickResolved>;
  webhook(
    name: string,
    delivery: WebhookRequest,
    context: Context
  ): Promise<{ delivered: boolean }>;
  stopAgent(agentId: string, context: Context): Promise<void>;
  selectCone(agentId: string, context: Context): Promise<void>;
  createCone(name: string, context: Context): Promise<Created>;
  createScoop(parentId: string, name: string, context: Context): Promise<Created>;
  drop(agentId: string, context: Context): Promise<Created>;
  unqueue(
    agentId: string | null,
    submissionId: string,
    context: Context
  ): Promise<{ outcome: 'withdrawn' | 'already_placed' | 'not_found' }>;
  sprinkleSend(
    sprinkleId: string,
    payload: { action: string; data: JsonValue | null; target: string | null },
    context: Context
  ): Promise<{ delivered: boolean }>;
  sprinkleCall(
    sprinkleId: string,
    method: string,
    args: JsonValue[],
    context: Context
  ): Promise<JsonValue>;
  memorySave(draft: MemoryDraft, context: Context): Promise<MemoryEntry>;
  memoryRemove(id: string, context: Context): Promise<{ removed: boolean }>;
  freeze(agentId: string, context: Context): Promise<Created>;
  newChat(agentId: string, context: Context): Promise<Created>;
  thaw(frozenId: string, context: Context): Promise<Created>;
  discard(frozenId: string, context: Context): Promise<Created>;
  importProfile(request: ImportRequest, context: Context): Promise<ImportResult>;
  importCancel(context: Context): Promise<void>;
  changesOpen(context: Context): Promise<void>;
  changeAccept(path: string, context: Context): Promise<Created>;
  changeRevert(path: string, context: Context): Promise<Created>;
  changeAcceptHandle(handle: string, context: Context): Promise<Created>;
  changeRevertHandle(handle: string, context: Context): Promise<Created>;
  monitorOpen(lease: string | null, resync: boolean, context: Context): Promise<MonitorLease>;
  monitorClose(lease: string, context: Context): Promise<void>;
  image(ref: ImageRef, context: Context): Promise<StoredImage>;
  agentCommands(agentId: string, context: Context): Promise<Command[]>;
  toolLabel(agentId: string, callIds: string[], context: Context): Promise<string | null>;
  stepLabel(agentId: string, callId: string, context: Context): Promise<string | null>;
  preview(url: string, context: Context): Promise<LinkPreview | null>;
  entries(request: EntriesRequest, context: Context): Promise<EntriesPage>;
  guestOpen(draft: GuestDraft, context: Context): Promise<GuestOpened>;
  guestRevoke(id: string, context: Context): Promise<{ revoked: boolean }>;
  guestWork(id: string, work: 'free' | 'asks', context: Context): Promise<{ error: string | null }>;
  guestAlwaysForget(
    seat: string,
    approval: string,
    context: Context
  ): Promise<{ removed: boolean }>;
  ownerAlways(context: Context): Promise<ShownAlwaysTool[]>;
  ownerAlwaysForget(approval: string, context: Context): Promise<{ removed: boolean }>;
  approvalPolicySet(change: ApprovalPolicyChange, context: Context): Promise<ApprovalPolicySet>;
  decide(
    id: string,
    decision: ApprovalDecision,
    reason: string | null,
    context: Context
  ): Promise<ApprovalDecided>;
  approvalRun(id: string, context: Context): Promise<RunAnswer>;
  approvalRunStop(id: string, context: Context): Promise<RunAnswer>;
  approvalRunNotice(notice: RunNotice, context: Context): Promise<NoticeAnswer>;
}

export interface ImportRequest {
  upload: string | null;
  data: string | null;
  inPlace?: string | null;
  again: boolean;
  preview: boolean;
}

export interface ImageRef {
  entry: number;
  message: number;
  part: number;
}

export type StoredImage = { data: string; mimeType: string } | { data: null; mimeType: null };

export interface MonitorLease {
  lease: string;
  ttlMs: number;
}

export interface MonitorAgent {
  id: string;
  name: string;
  kind: 'cone' | 'scoop';
  parentId: string | null;
  model: string | null;
  running: boolean;
  queued: number;
  tool: string | null;
  retry: { attempt: number; since: number; error: string } | null;
  failed: string | null;
  context: number | null;
  cpu?: number | null;
}

export interface MonitorTask {
  id: string;
  kind: string;
  detail: string | null;
  agentId: string | null;
  owner: string | null;
  status: 'pending' | 'running' | 'waiting' | 'sleeping' | 'completing';
  phase: string;
  background: boolean;
  aborting: number | null;
  since: number;
  waits: number;
  until: number | null;
  blocked: BlockedReason | null;
}

export interface MonitorProcess {
  pid: number;
  ppid: number;
  pgid: number;
  user: string | null;
  agentId: string | null;
  command: string;
  state: 'S' | 'Z';
  started: number;
  zombie: number | null;
  tty: boolean;
  rss: number | null;
  utime?: number;
  stime?: number;
  cpu?: number | null;
}

export interface MonitorProblem {
  id: string;
  at: number;
  agentId: string | null;
  kind: 'task' | 'retry' | 'turn' | 'report';
  message: string;
  report?: { type: string; source: string | null };
  taskId?: string;
}

export interface MonitorFeed {
  open: boolean;
  at: number;
  usage: { tokens: number; cost: number; free: boolean } | null;
  agents: MonitorAgent[];
  tasks: MonitorTask[];
  processes: MonitorProcess[] | null;
  kernel: 'checking' | 'ok' | 'unreachable';
  problems: MonitorProblem[];
  paused: boolean;
  latency?: MonitorLatency | null;
}

export interface MonitorLatency {
  requests: number;
  medianMs: number;
  firstChunkMedianMs: number | null;
  errors: number;
  series: number[];
  models: { model: string; requests: number; medianMs: number }[];
}

export interface MemoryDraft {
  id: string | null;
  scope: string;
  section: string;
  title: string;
  body: string;
  tag: MemoryTag | null;
}

export type Created = { id: string; error: null } | { id: null; error: string };

export interface AgentSummary {
  id: string;
  name: string;
  kind: 'cone' | 'scoop';
  parentId: string | null;
  role: string | null;
}

export interface AgentsSummary {
  active: string;
  agents: AgentSummary[];
}

export type LickResolved =
  { done: true; text: string; error: null } | { done: false; text: null; error: string };

export interface WebhookRequest {
  id: string | null;
  headers: Record<string, string>;
  body: string;
}

export type Rewound =
  | { done: true; text: string; reason: null; attachments?: ShownAttachment[] }
  | { done: false; text: null; reason: 'busy' | 'no-turn' };

export interface AgentSettingsChange {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  agentId?: string | null;
}

const keys = <T>(record: Record<keyof T, true>) => Object.keys(record) as (keyof T & string)[];

export const CONTROL_METHODS = keys<AgentControl>({
  send: true,
  wait: true,
  withdraw: true,
  abort: true,
  compact: true,
  compactAgent: true,
  reset: true,
  configure: true,
  rewind: true,
  rewindAgent: true,
  resolveLick: true,
  resolveAgentLick: true,
  webhook: true,
  stopAgent: true,
  selectCone: true,
  createCone: true,
  createScoop: true,
  drop: true,
  unqueue: true,
  sprinkleSend: true,
  sprinkleCall: true,
  memorySave: true,
  memoryRemove: true,
  freeze: true,
  newChat: true,
  thaw: true,
  discard: true,
  importProfile: true,
  importCancel: true,
  changesOpen: true,
  changeAccept: true,
  changeRevert: true,
  changeAcceptHandle: true,
  changeRevertHandle: true,
  monitorOpen: true,
  monitorClose: true,
  image: true,
  agentCommands: true,
  toolLabel: true,
  stepLabel: true,
  preview: true,
  entries: true,
  guestOpen: true,
  guestRevoke: true,
  guestWork: true,
  guestAlwaysForget: true,
  ownerAlways: true,
  ownerAlwaysForget: true,
  approvalPolicySet: true,
  decide: true,
  approvalRun: true,
  approvalRunStop: true,
  approvalRunNotice: true,
});

export const OWNER_DEVICE_METHODS: readonly (keyof AgentControl & string)[] = [
  'decide',
  'approvalRun',
  'approvalRunStop',
  'approvalRunNotice',
  'guestOpen',
  'guestRevoke',
  'guestAlwaysForget',
  'ownerAlways',
  'ownerAlwaysForget',
  'approvalPolicySet',
];

export const CONTROL_READS: readonly (keyof AgentControl & string)[] = [
  'wait',
  'changesOpen',
  'monitorOpen',
  'monitorClose',
  'image',
  'toolLabel',
  'stepLabel',
  'entries',
];

const others = (all: readonly string[], plain: readonly string[]) =>
  all.filter((member) => !plain.includes(member));

export const AgentControl: Contract = contract(
  'slicc.agent.control',
  {
    methods: CONTROL_METHODS,
    ticks: {
      drive: { gives: others(CONTROL_METHODS, [...CONTROL_READS, ...OWNER_DEVICE_METHODS]) },
    },
    seats: { owner: ['drive'], control: ['drive'], view: [] },
  },
  { since: 3, added: { 4: ['preview'], 5: ['guestWork'] } }
);

export type Delivered = 'run' | 'steer' | 'follow-up';

export interface AgentTranscript {
  readonly state: State<ConversationView>;
  readonly deliveries: State<Record<string, Delivered>>;
  readonly agents: State<AgentsSummary>;
  readonly views: State<Record<string, ConversationView>>;
  readonly commands: State<Command[]>;
  readonly privateRevision: State<PrivateRevision>;
  readonly sprinkles: State<Sprinkle[]>;
  readonly memories: State<MemoryEntry[]>;
  readonly memoryScopes: State<MemoryScope[]>;
  readonly frozen: State<FrozenCone[]>;
  readonly importing: State<ImportProgress>;
  readonly changes: State<ChangesView>;
  readonly monitor: State<MonitorFeed>;
  readonly vault: State<VaultState>;
  readonly labels: State<Record<string, string>>;
  readonly guests: State<GuestSeat[]>;
  readonly guestOffer: State<WorkOffer>;
  readonly approvals: State<Approval[]>;
  readonly approvalPolicy: State<ApprovalPolicy>;
  readonly approvalRunnable: State<Record<string, Runnable>>;
}

export interface PrivateRevision {
  revision: number;
}

export interface Command {
  name: string;
  description: string;
  kind: 'prompt' | 'skill' | 'action';
  source?: SkillSource;
  package?: SkillPackage;
  plugin?: SkillPackage;
}

export const TRANSCRIPT_STATES = keys<AgentTranscript>({
  state: true,
  deliveries: true,
  agents: true,
  views: true,
  commands: true,
  privateRevision: true,
  sprinkles: true,
  memories: true,
  memoryScopes: true,
  frozen: true,
  importing: true,
  changes: true,
  monitor: true,
  vault: true,
  labels: true,
  guests: true,
  guestOffer: true,
  approvals: true,
  approvalPolicy: true,
  approvalRunnable: true,
});

export const TRANSCRIPT_MEMBER = 'transcript';

export const transcriptMember = (name: (typeof TRANSCRIPT_STATES)[number]): string =>
  name === 'state' ? TRANSCRIPT_MEMBER : name;

export const AgentTranscript: Contract = contract(
  'slicc.agent.transcript',
  { state: TRANSCRIPT_STATES.map(transcriptMember), seats: { owner: [], control: [], view: [] } },
  { since: 2, added: { 3: [transcriptMember('guestOffer')] } }
);

export const REMOTE_METHODS = keys<AgentRemote>({
  prompt: true,
  watch: true,
  history: true,
  next: true,
  close: true,
  abort: true,
  decide: true,
});

export const REMOTE_READS: readonly (keyof AgentRemote & string)[] = [
  'watch',
  'history',
  'next',
  'close',
];

export interface GuestShown {
  id: string;
  label: string;
  agentId: string;
  name: string;
  createdAt?: number;
  expiresAt: number | null;
  gates: GuestGates;
}

export interface GuestProposal {
  id: string;
  text: string;
  state: 'queued' | 'pending' | 'approved' | 'rejected' | 'unanswered' | 'withdrawn';
  reason: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface AgentGuest {
  readonly transcript: State<ConversationView>;
  readonly seat: State<GuestShown>;
  readonly proposals: State<GuestProposal[]>;
  propose(request: ProposeRequest, context: Context): Promise<Proposed>;
  guestOpen(draft: GuestDraft, context: Context): Promise<GuestOpened>;
  guestRevoke(id: string, context: Context): Promise<{ revoked: boolean }>;
}

export const GUEST_STATES = ['transcript', 'seat', 'proposals'] as const;

export const GUEST_METHODS = ['propose', 'guestOpen', 'guestRevoke'] as const;

export const AgentGuestService: Contract = contract(
  'slicc.agent.guest',
  {
    state: GUEST_STATES,
    methods: GUEST_METHODS,
    ticks: { guestSeat: { gives: [...GUEST_STATES, ...GUEST_METHODS] } },
    seats: { owner: [], control: [], view: [], guest: ['guestSeat'] },
  },
  { since: 2 }
);

export const AgentRemoteService: Contract = contract(
  'slicc.agent.remote',
  {
    methods: REMOTE_METHODS,
    ticks: { drive: { gives: others(REMOTE_METHODS, REMOTE_READS) } },
    seats: { owner: ['drive'], control: ['drive'], view: [] },
  },
  { since: 2 }
);

export const PAGE_METHODS = keys<AgentPages>({
  open: true,
  report: true,
  next: true,
  answer: true,
  close: true,
});

export const AgentPagesService: Contract = contract(
  'slicc.agent.pages',
  {
    methods: PAGE_METHODS,
    ticks: { panels: { gives: PAGE_METHODS } },
    seats: { owner: ['panels'], control: [], view: [] },
  },
  { since: 2 }
);

export const SUDO_METHODS = keys<Omit<AgentSudo, 'approvals'>>({
  request: true,
  withdraw: true,
  capture: true,
});

export const AgentSudoService: Contract = contract(
  'slicc.agent.sudo',
  {
    state: ['approvals'],
    methods: SUDO_METHODS,
    ticks: { sudo: { gives: ['approvals', ...SUDO_METHODS] } },
    seats: { owner: ['sudo'], control: [], view: [] },
  },
  { since: 2 }
);

export interface ModelChoice {
  id: string;
  label: string;
  provider: string;
  kind: 'chat' | 'classifier';
  reasoning: boolean;
  images?: boolean;
  contextWindow: number;
}

export interface AccountState {
  id: string;
  provider: string;
  identity: string;
  status: 'connected' | 'disconnected' | 'expired';
  auth: 'api-key' | 'oauth' | 'local';
  needs: 'cors-free-transport' | null;
  blocked?: 'cors-free-transport';
  group?: 'providers' | 'mcp';
  secret?: 'api-key' | 'token';
  store?: 'vault';
  keyOptional?: true;
  fields?: AccountField[];
  description?: string;
  keyUrl?: string;
  vaultName?: string;
  state?: McpServerState;
  urlRevision?: number;
  plugin?: string;
}

export type McpServerState =
  | 'connecting'
  | 'connected'
  | 'needs-secret'
  | 'needs-auth'
  | 'failed'
  | 'disabled'
  | 'refused'
  | 'off';

export type McpRefusalCode =
  | 'bad-name'
  | 'duplicate'
  | 'not-found'
  | 'not-object'
  | 'bad-token'
  | 'token-conflict'
  | 'url-secret'
  | 'header-secret'
  | 'stdio'
  | 'sse'
  | 'bad-url'
  | 'insecure-url'
  | 'file-invalid'
  | 'file-unreadable'
  | 'file-unwritable'
  | 'not-owner'
  | 'invalid';

export interface McpRefusal {
  code: McpRefusalCode;
  reason: string;
}

export type McpRefusals = Record<string, McpRefusal>;

export type McpEdit = { ok: true } | ({ ok: false } & McpRefusal);

export interface AccountField {
  name: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  help?: string;
  customBase?: true;
  vaultSetting?: string;
  options?: readonly { value: string; label: string }[];
  value?: string;
}

export interface ProviderOption {
  id: string;
  name: string;
  description?: string;
  auth: 'api-key' | 'oauth' | 'fields' | 'local';
  keyOptional?: true;
  fields?: AccountField[];
  keyUrl?: string;
  needs?: 'cors-free-transport';
  blocked?: 'cors-free-transport';
  vaultName?: string;
}

export interface BudgetState {
  provider: string;
  percent: number;
  window: 'weekly';
  resets: string;
}

export interface SignIn {
  clientId: string;
  scopes: string;
  imsEnvironment: string;
}

export interface McpSignIn {
  url: string;
  state: string;
}

export interface SettingsState {
  models: ModelChoice[];
  accounts: AccountState[];
  providers?: ProviderOption[];
  budget?: BudgetState | null;
  budgets?: BudgetState[];
  moved?: { kind: 'model' | 'mcp'; label: string }[];
  leftovers?: Leftovers;
  labels?: Record<string, string>;
  toolIntents?: boolean;
  guestsFromInvite?: boolean;
}

export interface AgentSettings {
  readonly state: State<SettingsState>;
  connect(
    providerId: string,
    secret: string | null,
    fields: Record<string, string> | null,
    context: Context
  ): Promise<void>;
  disconnect(providerId: string, context: Context): Promise<void>;
  remove(providerId: string, context: Context): Promise<void>;
  serverUrl(providerId: string, context: Context): Promise<string | null>;
  signIn(providerId: string, context: Context): Promise<SignIn | McpSignIn | DeviceSignIn | null>;
  dismissMoved(context: Context): Promise<void>;
  addServer(name: string, entry: unknown, context: Context): Promise<McpEdit>;
  removeServer(id: string, context: Context): Promise<McpEdit>;
  refusals(context: Context): Promise<McpRefusals>;
}

export const SETTINGS_METHODS = keys<
  Omit<AgentSettings, 'state' | 'addServer' | 'removeServer' | 'refusals'>
>({
  connect: true,
  disconnect: true,
  remove: true,
  serverUrl: true,
  signIn: true,
  dismissMoved: true,
});

export const OWNER_SETTINGS_METHODS: readonly (keyof Omit<AgentSettings, 'state'> & string)[] = [
  ...SETTINGS_METHODS,
  'addServer',
  'removeServer',
  'refusals',
];

export const SETTINGS_MEMBER = 'settings';

export const AgentSettings: Contract = contract(
  'slicc.agent.settings',
  {
    state: [SETTINGS_MEMBER],
    methods: OWNER_SETTINGS_METHODS,
    ticks: {
      accounts: { gives: SETTINGS_METHODS },
      servers: { gives: ['addServer', 'removeServer', 'refusals', 'accounts'] },
    },
    seats: { owner: ['servers'], control: ['accounts'], view: [] },
  },
  { since: 2 }
);

export type InventoryStatus = 'running' | 'queued' | 'waiting' | 'error' | 'idle';

export const INVENTORY_STATUSES: readonly InventoryStatus[] = [
  'running',
  'queued',
  'waiting',
  'error',
  'idle',
];

export interface InventoryAgent {
  id: string;
  kind: 'cone' | 'scoop';
  parent?: string;
  status: InventoryStatus;
  queued: number;
  provider?: string;
  model?: string;
  since: number;
}

export interface InventoryRow extends InventoryAgent {
  cone: string;
}

export interface InventoryState {
  seq: number;
  changedAt: number;
  active: string;
  agents: InventoryRow[];
}

export interface InventorySnapshot {
  seq: number;
  changedAt: number;
  counts: Record<InventoryStatus, number>;
  agents: InventoryAgent[];
}

export interface AgentInventory {
  readonly inventory: State<InventoryState>;
}

export const AgentInventoryService: Contract = contract(
  'slicc.agent.inventory',
  {
    state: ['inventory'],
    ticks: { listing: { gives: ['inventory'] } },
    seats: { owner: ['listing'], control: [], view: [] },
  },
  { since: 2 }
);

export type AgentGuestFolders = Omit<GuestFolders, 'state' | 'sharing' | 'close'> & {
  readonly guestFolders: State<GuestFoldersState>;
  readonly sharing: State<GuestSharing>;
};

type FirstGuestFolders = 'guestFolders' | 'open' | 'place' | 'look' | 'accept' | 'discard';

export type OfferedGuestFolders = Pick<AgentGuestFolders, FirstGuestFolders> &
  Partial<Omit<AgentGuestFolders, 'sharing'>> & {
    readonly sharing?: State<GuestSharing> | undefined;
  };

export const GUEST_FOLDER_METHODS = keys<Omit<AgentGuestFolders, 'guestFolders' | 'sharing'>>({
  open: true,
  place: true,
  look: true,
  accept: true,
  discard: true,
  offered: true,
  preview: true,
  add: true,
  takeBack: true,
  previewUpdate: true,
  update: true,
});

export const AgentGuestFoldersService: Contract = contract(
  'slicc.agent.guest-folders',
  {
    state: ['guestFolders', 'sharing'],
    methods: GUEST_FOLDER_METHODS,
    ticks: { folders: { gives: ['guestFolders', 'sharing', ...GUEST_FOLDER_METHODS] } },
    seats: { owner: ['folders'], control: [], view: [], guestFiles: ['folders'] },
  },
  {
    added: {
      2: ['offered', 'preview'],
      3: ['add'],
      4: ['takeBack'],
      5: ['previewUpdate', 'update'],
      6: ['sharing'],
    },
  }
);

export const CONTRACTS: readonly Contract[] = [
  AgentControl,
  AgentTranscript,
  AgentSettings,
  AgentRemoteService,
  AgentPagesService,
  AgentGuestService,
  AgentInventoryService,
  AgentSudoService,
  AgentGuestFoldersService,
];

export const helloOf = (server?: string): Hello => ({
  wire: WIRE,
  chord: CHORD_PROTOCOL,
  ...(server === undefined ? {} : { server }),
});
