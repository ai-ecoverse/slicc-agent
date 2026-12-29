import type { Context } from '@earendil-works/chord/context';
import {
  AssistantEntry,
  type Conversation,
  ConversationBusy,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type Harness,
  type SubmissionId,
  type UserInput,
} from '@earendil-works/pi-durable';
import { answerText } from './agent.ts';
import type { Agents, ScoopRecord } from './agents.ts';
import {
  fromBase64,
  type Part,
  type ShownAttachment,
  splitUser,
  userParts,
} from './attachments.ts';
import type { ChangesRuntime } from './changes/index.ts';
import type { Cones } from './cone.ts';
import type { Deliveries } from './deliveries.ts';
import type { FreezerRuntime } from './freezer/index.ts';
import type { ImportResult } from './freezer/v6.ts';
import type { Guests } from './guests/index.ts';
import { idRefusal } from './identities.ts';
import type { LickSources, Licks } from './licks/index.ts';
import { LICK_STATE_KIND } from './licks/state.ts';
import type { MemoryRuntime } from './memory/index.ts';
import { submitTyped } from './memory/origin.ts';
import type { Monitor } from './monitor/index.ts';
import { type EntriesPage, type EntriesRequest, entriesPage } from './remote/history.ts';
import type { Scoops, ScoopsRuntime } from './scoops/index.ts';
import { knownReason, UNSCRUBBED } from './secrets/device-text.ts';
import { SECRETS_COMMAND, secretsEntry } from './secrets/extension.ts';
import type { SecretListing } from './secrets/names.ts';
import { scrubItems, scrubText } from './secrets/scrub.ts';
import { copyAgent, storedAgent } from './selection.ts';
import type {
  AgentControl,
  Created,
  ImageRef,
  LickResolved,
  OperationError,
  Rewound,
  SendRequest,
  SendResponse,
  StoredImage,
} from './services.ts';
import type { SkillsRuntime } from './skills/index.ts';
import type { SprinklesRuntime } from './sprinkles/index.ts';
import type { LabelsRuntime } from './titles/labels.ts';
import { saverFor, type Uploads } from './uploads.ts';

export interface HostLicks {
  licks: Licks;
  sources: LickSources;
}

export interface HostScoops {
  scoops: Scoops;
  runtime: ScoopsRuntime;
}

type WithAgents = { agents?: Agents };

export function readable(out: string): string {
  const text = out.replace(/^(?:sub)?agent: /, '').trim();
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function created(run: () => Promise<string>): Promise<Created> {
  return run().then(
    (id) => ({ id, error: null }),
    (error: Error) => ({ id: null, error: error.message })
  );
}

function monitorControl(
  monitor: Pick<Monitor, 'open' | 'close'> | undefined
): Pick<AgentControl, 'monitorOpen' | 'monitorClose'> {
  return {
    monitorOpen: async (lease, resync, context) =>
      monitor ? monitor.open(lease, resync, context) : { lease: '', ttlMs: 0 },
    monitorClose: async (lease, context) => monitor?.close(lease, context),
  };
}

const noApprovals: AgentControl['decide'] = async () => ({
  done: false,
  state: null,
  error: 'This agent has no approvals.',
});

const noRun: AgentControl['approvalRun'] = async () => ({
  done: false,
  error: 'This agent has no approvals.',
});

const noRuns = { approvalRun: noRun, approvalRunStop: noRun };

type FreezerControl = Pick<
  FreezerRuntime,
  'freeze' | 'newChat' | 'thaw' | 'discard' | 'importProfile' | 'cancelImport'
>;

async function shownImport(
  running: Promise<ImportResult>,
  shown: ShownText,
  context: Context
): Promise<ImportResult> {
  const result = await running;
  if (result.error === null) return result;
  return { ...result, error: await shown(result.error, context.abortSignal) };
}

function freezerControl(
  freezer: FreezerControl | undefined,
  shown: ShownText
): Pick<
  AgentControl,
  'freeze' | 'newChat' | 'thaw' | 'discard' | 'importProfile' | 'importCancel'
> {
  const needed = () => {
    if (!freezer) throw new Error('This agent has no freezer.');
    return freezer;
  };
  return {
    freeze: (agentId, context) => created(async () => needed().freeze(agentId, context)),
    newChat: (agentId, context) =>
      created(async () => (await needed().newChat(agentId, context)) ?? ''),
    thaw: (id, context) => created(async () => needed().thaw(id, context)),
    discard: (id, context) =>
      created(async () => {
        await needed().discard(id, context);
        return id;
      }),
    importProfile: (request, context) =>
      freezer
        ? shownImport(
            freezer.importProfile(
              request.inPlace
                ? { inPlace: request.inPlace }
                : request.data === null
                  ? { upload: request.upload ?? '' }
                  : { bytes: fromBase64(request.data) },
              { again: request.again, preview: request.preview },
              context
            ),
            shown,
            context
          )
        : Promise.resolve({
            done: false,
            preview: null,
            cones: [],
            report: null,
            text: '',
            line: '',
            error: 'This agent has no freezer.',
          }),
    importCancel: async () => freezer?.cancelImport(),
  };
}

function guestControl(
  guests: Pick<Guests, 'open' | 'revoke' | 'work' | 'forgetAlways'> | undefined
): Pick<AgentControl, 'guestOpen' | 'guestRevoke' | 'guestWork' | 'guestAlwaysForget'> {
  return {
    guestOpen: async (draft, context) =>
      guests ? guests.open(draft, context) : { seat: null, error: NO_GUESTS },
    guestRevoke: async (id, context) => (guests ? guests.revoke(id, context) : { revoked: false }),
    guestWork: async (id, work, context) =>
      guests ? guests.work(id, work, context) : { error: NO_GUESTS },
    guestAlwaysForget: async (seat, approval, context) =>
      guests ? guests.forgetAlways(seat, approval, context) : { removed: false },
  };
}

const NO_GUESTS = 'This agent has no guest seats.';

const updateChanges = async (): Promise<Created> => ({
  id: null,
  error: 'Update this SLICC to accept or revert changes, then reload the page.',
});

function changesControl(
  changes: Pick<ChangesRuntime, 'open' | 'accept' | 'revert'> | undefined
): Pick<
  AgentControl,
  'changesOpen' | 'changeAccept' | 'changeRevert' | 'changeAcceptHandle' | 'changeRevertHandle'
> {
  const needed = () => {
    if (!changes) throw new Error('This agent tracks no changes.');
    return changes;
  };
  const done = (path: string, run: (runtime: NonNullable<typeof changes>) => Promise<void>) =>
    created(async () => {
      await run(needed());
      return path;
    });
  return {
    changesOpen: async (context) => changes?.open(context),
    changeAccept: updateChanges,
    changeRevert: updateChanges,
    changeAcceptHandle: (handle, context) =>
      done(handle, (runtime) => runtime.accept(handle, context)),
    changeRevertHandle: (handle, context) =>
      done(handle, (runtime) => runtime.revert(handle, context)),
  };
}

function memoryControl(
  memory: Pick<MemoryRuntime, 'save' | 'remove'> | undefined
): Pick<AgentControl, 'memorySave' | 'memoryRemove'> {
  return {
    async memorySave(draft, context) {
      if (!memory) throw new Error('This agent has no memory.');
      const { id, ...rest } = draft;
      return memory.save({ ...rest, ...(id !== null ? { id } : {}) }, context);
    },
    async memoryRemove(id, context) {
      return { removed: memory ? await memory.remove(id, context) : false };
    },
  };
}

function sprinkleControl(
  sprinkles: Pick<SprinklesRuntime, 'send' | 'call'> | undefined
): Pick<AgentControl, 'sprinkleSend' | 'sprinkleCall'> {
  return {
    sprinkleSend: async (id, payload, context) =>
      sprinkles ? sprinkles.send(id, payload, context) : { delivered: false },
    async sprinkleCall(id, method, args, context) {
      if (!sprinkles) throw new Error('This agent has no sprinkles.');
      return sprinkles.call(id, method, args, context);
    },
  };
}

export function submissionId(value: string): SubmissionId | undefined {
  const id = Number(value);
  return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(id) ? (id as SubmissionId) : undefined;
}

export class SendRefused extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function operationError(error: unknown): OperationError {
  if (error instanceof ConversationBusy) return { code: 'busy', message: error.message };
  if (error instanceof SendRefused) return { code: error.code, message: error.message };
  return { code: 'failed', message: error instanceof Error ? error.message : String(error) };
}

export type ShownText = (text: string, signal?: AbortSignal) => Promise<string>;

const unshown: ShownText = async () => UNSCRUBBED;

async function shownRefusal(
  response: SendResponse,
  shown: ShownText,
  context: Context
): Promise<SendResponse> {
  if (response.accepted) return response;
  const message = await shown(response.error.message, context.abortSignal);
  return { ...response, error: { ...response.error, message } };
}

async function scrubInput(text: string | null, context: Context): Promise<string | undefined> {
  return typeof text === 'string' ? scrubText(text, { signal: context.abortSignal }) : undefined;
}

async function accepted(operation: () => Promise<{ id: number } | number>): Promise<SendResponse> {
  try {
    const result = await operation();
    const id = typeof result === 'number' ? result : result.id;
    return { accepted: true, submissionId: String(id), error: null };
  } catch (error) {
    return { accepted: false, submissionId: null, error: operationError(error) };
  }
}

function cones(target: Conversation | Cones): Cones {
  if ('cone' in target) return target;
  return {
    cone: () => target,
    switchCone: async () => {
      throw new Error('this conversation has no cone to rewind');
    },
  };
}

interface Turn {
  text: string;
  attachments: ShownAttachment[];
  at: EntryId | null;
  files: boolean;
}

type Block = { type?: string; name?: string };

const WRITERS = ['write', 'edit', 'bash', 'codemode'];

function writesIn(entries: readonly EntryRecord[]): boolean {
  return entries.some((entry) =>
    (entry.model ?? []).some(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as Block[]).some(
          (block) => block.type === 'toolCall' && WRITERS.includes(String(block.name))
        )
    )
  );
}

function lastTurn(view: ConversationView, messageId: string | null): Turn | null {
  const { entries } = view;
  const target = entries.findIndex((entry) => `e${entry.id}` === messageId);
  if (target < 0) return null;
  const turn = entries.slice(0, target).findLastIndex((entry) => entry.kind === 'pi.user');
  if (turn < 0) return null;
  const user = entries[turn] as EntryRecord;
  return {
    ...splitUser(user.model?.[0]?.content),
    at: entries[turn - 1]?.id ?? null,
    files: writesIn(entries.slice(turn)),
  };
}

function busy(view: ConversationView): boolean {
  const live = view.docs['pi.live'] as { run?: unknown } | undefined;
  const inbox = view.docs['pi.inbox'] as { items?: unknown[] } | undefined;
  return Boolean(live?.run) || Boolean(inbox?.items?.length);
}

type RewindDeps = {
  harness: Harness;
  agents?: Agents;
  cone: Cones;
  scoops?: HostScoops;
};

async function turnIn(
  harness: Harness,
  conversation: Conversation,
  messageId: string | null,
  context: Context
): Promise<{ turn: Turn; view: ConversationView } | Rewound> {
  const watch = await conversation.watch(context);
  try {
    const view = watch.value;
    const pending = (await harness.inspect(context)).submissions.some(
      (submission) => submission.conversationId === conversation.id
    );
    if (pending || busy(view)) return { done: false, text: null, reason: 'busy' };
    const turn = lastTurn(view, messageId);
    return turn ? { turn, view } : { done: false, text: null, reason: 'no-turn' };
  } finally {
    await watch.stop();
  }
}

async function forkAt(
  harness: Harness,
  conversation: Conversation,
  found: { turn: Turn },
  context: Context
): Promise<Conversation> {
  const ownership = { kind: 'ownerless' } as const;
  if (found.turn.at !== null) return conversation.fork(found.turn.at, { ownership }, context);
  const init = copyAgent(await storedAgent(harness, conversation.id, context));
  return harness.createConversation({ ownership, init }, context);
}

async function rewindAgent(
  deps: RewindDeps,
  agentId: string | null,
  messageId: string | null,
  context: Context
): Promise<Rewound> {
  const { harness, agents, cone, scoops } = deps;
  const scoop = agentId && agents ? agents.state().scoops[agentId] : undefined;
  if (agentId && agents && !scoop && agentId !== agents.activeCone())
    await agents.selectCone(agentId, context);
  const conversation =
    scoop && agents
      ? ((await agents.conversation(agentId as string, context)) as Conversation)
      : cone.cone();
  const found = await turnIn(harness, conversation, messageId, context);
  if ('reason' in found) return found;
  const fork = await forkAt(harness, conversation, found, context);
  const changed =
    scoops && agents && !scoop
      ? await scoops.scoops.rewound(agents.activeCone(), fork, context)
      : { stopped: [], restored: [] };
  const files = found.turn.files;
  await fork.submit(
    { type: 'write', entry: { kind: 'slicc.rewound', data: { turns: 1, ...changed, files } } },
    context
  );
  if (scoop && agents)
    await agents.update((_tx, state) => {
      const record = state.scoops[agentId as string] as ScoopRecord;
      record.conversation = fork.id;
      delete record.title;
      delete record.titled;
    }, context);
  else await cone.switchCone(fork, context);
  const { attachments } = found.turn;
  return {
    done: true,
    text: found.turn.text,
    reason: null,
    ...(attachments.length ? { attachments } : {}),
  };
}

type Picture = { type?: string; data?: string; mimeType?: string };

async function storedImage(
  harness: Harness,
  ref: ImageRef,
  context: Context
): Promise<StoredImage> {
  const entry = await harness.commit((tx) => tx.entry(ref.entry as EntryId), context);
  const content = entry?.model?.[ref.message]?.content;
  const part = Array.isArray(content) ? (content[ref.part] as Picture | undefined) : undefined;
  return part?.type === 'image' && part.data && part.mimeType
    ? { data: part.data, mimeType: part.mimeType }
    : { data: null, mimeType: null };
}

interface Draft {
  conversation: Conversation;
  expanded: string;
  parts: string | Part[];
}

async function drafted(
  request: SendRequest,
  conversation: Conversation,
  using: { skills: Pick<SkillsRuntime, 'expand'> | undefined; uploads: Uploads | undefined },
  context: Context
): Promise<Draft> {
  context.abortSignal?.throwIfAborted();
  const expanded = using.skills
    ? await using.skills.expand(request.text, context, conversation.id)
    : request.text;
  if (!request.attachments?.length) return { conversation, expanded, parts: expanded };
  const saver = await saverFor(conversation, using.uploads, context);
  return { conversation, expanded, parts: await userParts(expanded, request.attachments, saver) };
}

interface Prepared {
  conversation: Conversation;
  content: UserInput;
  typed: string | undefined;
}

async function prepared(request: SendRequest, draft: Draft, context: Context): Promise<Prepared> {
  const options = { signal: context.abortSignal };
  const { conversation, expanded, parts } = draft;
  const content =
    typeof parts === 'string' ? await scrubText(parts, options) : await scrubItems(parts, options);
  const typed = expanded === request.text ? undefined : await scrubText(request.text, options);
  return { conversation, content, typed };
}

const MOVED =
  'That agent moved to another conversation before the prompt reached it, so nothing was sent.';

async function submitted(
  harness: Harness,
  request: SendRequest,
  ready: Prepared,
  conversation: Conversation,
  context: Context
): Promise<SubmissionId> {
  context.abortSignal?.throwIfAborted();
  if (conversation.id !== ready.conversation.id) throw new SendRefused('moved', MOVED);
  return submitTyped(
    harness,
    conversation,
    {
      type: 'input',
      content: ready.content,
      whenBusy: request.whenBusy,
      ...(request.requestId ? { requestId: request.requestId } : {}),
    },
    ready.typed,
    context
  );
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

type Serial = <T>(operation: () => Promise<T>) => Promise<T>;

function inTurns(serial: Serial) {
  let line: Promise<unknown> = Promise.resolve();
  return <T>(
    ready: Promise<Prepared>,
    admit: (made: Prepared) => Promise<T>,
    signal: AbortSignal | undefined
  ): Promise<T> => {
    const before = line;
    const turn = abortable(Promise.all([ready, before]), signal).then(([made]) =>
      serial(() => admit(made))
    );
    line = before.then(() => turn).catch(() => undefined);
    return turn;
  };
}

const pager =
  (conversationFor: (agentId: string | null, context: Context) => Promise<Conversation>) =>
  async (request: EntriesRequest, context: Context): Promise<EntriesPage> =>
    entriesPage(await conversationFor(request.agentId, context), request, context);

function labelControls(
  labels: Pick<LabelsRuntime, 'label' | 'step'> | undefined
): Pick<AgentControl, 'toolLabel' | 'stepLabel'> {
  return {
    toolLabel: async (agentId, callIds, context) =>
      labels ? labels.label(agentId, callIds, context) : null,
    stepLabel: async (agentId, callId, context) =>
      labels ? labels.step(agentId, callId, context) : null,
  };
}

async function pinned(
  agents: Agents | undefined,
  current: () => Conversation,
  agentId: string | null,
  expected: number,
  context: Context
): Promise<Conversation> {
  const found =
    agentId === null || !agents ? current() : await agents.conversation(agentId, context);
  if (!found) throw new SendRefused('gone', `There is no agent ${agentId}.`);
  if (found.id !== expected) throw new SendRefused('moved', MOVED);
  return found;
}

function waiter(harness: Harness, shown: ShownText): AgentControl['wait'] {
  return async (id, context) => {
    const parsed = submissionId(id);
    const submission = parsed === undefined ? undefined : await harness.submission(parsed, context);
    if (!submission) throw new Error(`unknown submission ${id}`);
    const settled = await submission.wait(context);
    const { answer, reason } = settled as { answer?: EntryId; reason?: string };
    const said = String(reason);
    if (answer === undefined)
      return {
        status: 'unanswered',
        text: null,
        reason: knownReason(said) ? said : await shown(said, context.abortSignal),
      };
    const entry = await harness.commit((tx) => tx.entry(AssistantEntry, answer), context);
    return { status: 'done', text: answerText(entry?.model?.[0]?.content), reason: null };
  };
}

function compactControl(
  current: () => Conversation,
  conversationFor: (agentId: string | null, context: Context) => Promise<Conversation>,
  shown: ShownText
): Pick<AgentControl, 'compact' | 'compactAgent'> {
  const compacted = async (
    target: () => Promise<Conversation>,
    instructions: string | null,
    context: Context
  ) =>
    shownRefusal(
      await accepted(async () =>
        (await target()).compact(await scrubInput(instructions, context), context)
      ),
      shown,
      context
    );
  return {
    compact: (instructions, context) => compacted(async () => current(), instructions, context),
    compactAgent: (agentId, instructions, context) =>
      compacted(() => conversationFor(agentId, context), instructions, context),
  };
}

export function createAgentControl(
  harness: Harness,
  target: Conversation | Cones,
  deliveries?: Deliveries,
  licks?: HostLicks,
  scoops?: HostScoops,
  skills?: Pick<SkillsRuntime, 'expand' | 'commandsFor'>,
  sprinkles?: Pick<SprinklesRuntime, 'send' | 'call'>,
  memory?: Pick<MemoryRuntime, 'save' | 'remove'>,
  freezer?: FreezerControl,
  changes?: Pick<ChangesRuntime, 'open' | 'accept' | 'revert'>,
  monitor?: Pick<Monitor, 'open' | 'close'>,
  secrets?: () => SecretListing,
  uploads?: Uploads,
  labels?: Pick<LabelsRuntime, 'label' | 'step'>,
  guests?: Pick<Guests, 'open' | 'revoke' | 'work' | 'forgetAlways'>,
  shown: ShownText = unshown
): Omit<
  AgentControl,
  'approvalPolicySet' | 'approvalRunNotice' | 'ownerAlways' | 'ownerAlwaysForget' | 'preview'
> & {
  sendTo(request: SendRequest, conversation: number, context: Context): Promise<SendResponse>;
} {
  const cone = cones(target);
  const current = () => cone.cone();
  const agents = (target as WithAgents).agents;
  const conversationFor = async (agentId: string | null | undefined, context: Context) => {
    if (!agentId || !agents) return current();
    const found = await agents.conversation(agentId, context);
    if (!found) throw new Error(`There is no agent ${agentId}.`);
    return found;
  };
  const withdraw = async (conversation: Conversation, id: string, context: Context) => {
    const parsed = submissionId(id);
    if (parsed === undefined) return { outcome: 'not_found' as const };
    const result = await harness.abortSubmission(parsed, context, conversation.id);
    if (result === 'aborted') return { outcome: 'withdrawn' as const };
    return {
      outcome: result === 'not_found' ? ('not_found' as const) : ('already_placed' as const),
    };
  };
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = lock.then(operation, operation);
    lock = run.catch(() => undefined);
    return run;
  };
  const inLine = inTurns(serial);
  const rewindIn = (agentId: string | null, messageId: string | null, context: Context) =>
    serial(() => rewindAgent({ harness, agents, cone, scoops }, agentId, messageId, context));
  const decide = (
    agentId: string | null,
    lickId: string,
    state: 'confirmed' | 'dismissed',
    context: Context
  ): Promise<LickResolved> =>
    serial(async () => {
      if (!licks) return { done: false, text: null, error: 'this agent has no licks' };
      const action = state === 'confirmed' ? 'confirm' : 'dismiss';
      try {
        const conversation = await conversationFor(agentId, context);
        const text = await licks.licks.decide(conversation, lickId, action, undefined, context);
        await conversation.submit(
          {
            type: 'write',
            entry: {
              kind: LICK_STATE_KIND,
              data: { lick: lickId, state, by: 'user' },
              model: [
                {
                  role: 'user',
                  content: `The user ${state} lick ${lickId}: ${text}`,
                  timestamp: Date.now(),
                },
              ],
            },
          },
          context
        );
        return { done: true, text, error: null };
      } catch (error) {
        return { done: false, text: null, error: (error as Error).message };
      }
    });
  const delivered = (request: SendRequest, expected: number | undefined, context: Context) => {
    const refused = idRefusal('A request id', request.requestId);
    if (refused)
      return accepted(async () => {
        throw new SendRefused('EINVAL', refused);
      });
    const target = () =>
      expected === undefined
        ? conversationFor(request.agentId, context)
        : pinned(agents, current, request.agentId ?? null, expected, context);
    if (secrets && request.text.trim() === SECRETS_COMMAND)
      return serial(() =>
        accepted(async () =>
          (await target()).submit({ type: 'write', entry: secretsEntry(secrets()) }, context)
        )
      );
    const ready = serial(async () =>
      drafted(request, await target(), { skills, uploads }, context)
    ).then((draft) => prepared(request, draft, context));
    return accepted(() =>
      inLine(
        ready,
        async (made) => {
          const id = await submitted(harness, request, made, await target(), context);
          deliveries?.expect(id, request.whenBusy);
          return id;
        },
        context.abortSignal
      )
    );
  };
  const deliver = async (request: SendRequest, expected: number | undefined, context: Context) =>
    shownRefusal(await delivered(request, expected, context), shown, context);
  return {
    send: (request, context) => deliver(request, undefined, context),
    sendTo: (request, conversation, context) => deliver(request, conversation, context),
    rewind: (messageId, context) => rewindIn(null, messageId, context),
    rewindAgent: (agentId, messageId, context) => rewindIn(agentId, messageId, context),

    wait: waiter(harness, shown),
    withdraw: (id, context) => withdraw(current(), id, context),
    ...sprinkleControl(sprinkles),
    ...memoryControl(memory),
    ...freezerControl(freezer, shown),
    ...changesControl(changes),
    ...guestControl(guests),
    ...monitorControl(monitor),
    image: (ref, context) => storedImage(harness, ref, context),
    async unqueue(agentId, id, context) {
      return withdraw(await conversationFor(agentId, context), id, context);
    },
    async abort(context) {
      await current().abort(context);
    },
    ...compactControl(current, conversationFor, shown),
    reset: async (handoff, context) => current().reset(await scrubInput(handoff, context), context),
    resolveLick: (lickId, state, context) => decide(null, lickId, state, context),
    resolveAgentLick: (agentId, lickId, state, context) => decide(agentId, lickId, state, context),
    async webhook(name, delivery, context) {
      const delivered = licks
        ? await licks.sources.webhook(
            name,
            {
              ...(delivery.id ? { id: delivery.id } : {}),
              headers: delivery.headers,
              body: delivery.body,
            },
            context
          )
        : false;
      return { delivered };
    },
    async stopAgent(agentId, context) {
      await (await conversationFor(agentId, context)).abort(context);
    },
    async selectCone(agentId, context) {
      await agents?.selectCone(agentId, context);
    },
    createCone(name, context) {
      return created(async () => {
        if (!agents) throw new Error('This agent has a single cone.');
        return agents.createCone(name, context);
      });
    },
    createScoop(parentId, name, context) {
      return created(async () => {
        if (!scoops) throw new Error('This agent has no scoops.');
        const roles = await scoops.runtime.roles(context);
        const answer = await scoops.scoops.spawn(
          { cone: parentId, name, prompts: [], fromAgent: false, limits: roles.limits },
          context
        );
        if (answer.code !== 0) throw new Error(readable(answer.out));
        return `scoop:${answer.out.trim()}`;
      });
    },
    drop(agentId, context) {
      return created(async () => {
        if (!scoops) throw new Error('This agent has no scoops.');
        const answer = await scoops.scoops.stop(agentId, false, context);
        if (answer.code !== 0) throw new Error(readable(answer.out));
        return agentId;
      });
    },
    configure: async (change, context) =>
      (await conversationFor(change.agentId, context)).configure(
        {
          ...(change.model ? { model: change.model } : {}),
          ...(change.thinkingLevel ? { thinkingLevel: change.thinkingLevel } : {}),
        },
        context
      ),
    agentCommands: async (agentId) => skills?.commandsFor(agentId) ?? [],
    ...labelControls(labels),
    entries: pager(conversationFor),
    decide: noApprovals,
    ...noRuns,
  };
}
