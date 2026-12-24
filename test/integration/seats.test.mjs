import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const SERVICES = [
  'control',
  'transcript',
  'settings',
  'remote',
  'pages',
  'inventory',
  'sudo',
  'guest',
];

const VIEW = [
  'approvalPolicySet',
  'approvalRun',
  'approvalRunNotice',
  'approvalRunStop',
  'changesOpen',
  'decide',
  'entries',
  'guestAlwaysForget',
  'guestOpen',
  'guestRevoke',
  'image',
  'monitorClose',
  'monitorOpen',
  'ownerAlways',
  'ownerAlwaysForget',
  'stepLabel',
  'toolLabel',
  'wait',
];
const DRIVE = [
  'abort',
  'agentCommands',
  'changeAccept',
  'changeAcceptHandle',
  'changeRevert',
  'changeRevertHandle',
  'compact',
  'compactAgent',
  'configure',
  'createCone',
  'createScoop',
  'discard',
  'drop',
  'freeze',
  'guestWork',
  'importCancel',
  'importProfile',
  'memoryRemove',
  'memorySave',
  'newChat',
  'preview',
  'reset',
  'resolveAgentLick',
  'resolveLick',
  'rewind',
  'rewindAgent',
  'selectCone',
  'send',
  'sprinkleCall',
  'sprinkleSend',
  'stopAgent',
  'thaw',
  'unqueue',
  'webhook',
  'withdraw',
];
const ACCOUNTS = ['connect', 'disconnect', 'dismissMoved', 'remove', 'serverUrl', 'signIn'];
const SERVERS = ['addServer', 'refusals', 'removeServer'];
const WATCH = ['close', 'history', 'next', 'watch'];
const sorted = (...lists) => lists.flat().sort();

const open = (granted, methods = []) => ({ granted, methods, error: null });
const closed = { granted: [], methods: [], error: 'forbidden' };

const TABLE = {
  control: {
    owner: open(['drive'], sorted(VIEW, DRIVE)),
    control: open(['drive'], sorted(VIEW, DRIVE)),
    view: open([], VIEW),
    guest: closed,
  },
  transcript: { owner: open([]), control: open([]), view: open([]), guest: closed },
  settings: {
    owner: open(['accounts', 'servers'], sorted(ACCOUNTS, SERVERS)),
    control: open(['accounts'], ACCOUNTS),
    view: open([]),
    guest: closed,
  },
  remote: {
    owner: open(['drive'], sorted(WATCH, ['abort', 'decide', 'prompt'])),
    control: open(['drive'], sorted(WATCH, ['abort', 'decide', 'prompt'])),
    view: open([], WATCH),
    guest: closed,
  },
  pages: {
    owner: open(['panels'], ['answer', 'close', 'next', 'open', 'report']),
    control: open([]),
    view: open([]),
    guest: closed,
  },
  inventory: { owner: open(['listing']), control: open([]), view: open([]), guest: closed },
  sudo: {
    owner: open(['sudo'], ['capture', 'request', 'withdraw']),
    control: open([]),
    view: open([]),
    guest: closed,
  },
  guest: {
    owner: open([]),
    control: open([]),
    view: open([]),
    guest: open(['guestSeat'], ['guestOpen', 'guestRevoke', 'propose']),
  },
};

async function boot(page) {
  await page.goto('/');
  await staged(page, 'the seats agent', async () => {
    await import('/dist-test/page.js');
    const owner = await startAgent({
      worker: () => new Worker('/dist-test/agent-worker.js?answer=Hello.', { type: 'module' }),
    });
    const local = await owner.connect();
    const opened = await local.control.guestOpen(
      {
        id: 'seats-guest',
        label: 'Anna',
        agentId: 'cone',
        expiresAt: null,
        gates: { messages: 'off', tools: 'user' },
      },
      BACKGROUND_CONTEXT
    );
    if (opened.error) throw new Error(opened.error);
    const ports = {
      owner: () => owner.port({}),
      control: () => owner.port({ pages: false }),
      view: () => owner.port({ readOnly: true }),
      guest: () => owner.port({ guest: { id: 'seats-guest', label: 'Anna' } }),
    };
    globalThis.seats = { owner, local, ports };
  });
}

test('every seat is granted the ticks of its row on every service, binds the methods they give and no others, and a guest is refused forbidden on every service but its own', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(
    page,
    'raw holds by seat',
    async (services) => {
      const { owner, local, ports } = globalThis.seats;
      const found = {};
      for (const [seat, port] of Object.entries(ports)) {
        const link = await openRawLink(await port());
        for (const service of services) {
          const held = await link.hold(service);
          found[service] ??= {};
          found[service][seat] = {
            granted: held.granted,
            methods: held.methods,
            error: held.error?.code ?? null,
          };
          held.release();
        }
        link.close();
      }
      await local.close();
      await owner.release();
      return found;
    },
    SERVICES
  );
  assert.deepEqual(seen, TABLE);
});

test('a client on each seat reads its grant, and what its seat lacks is refused with EACCES, not-owner, EOPNOTSUPP or forbidden', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(page, 'client refusals by seat', async () => {
    const { owner, local, ports } = globalThis.seats;
    const ctx = BACKGROUND_CONTEXT;
    const outcome = (promise) =>
      promise.then(
        (value) => ({ code: value?.code ?? value?.error?.code ?? null }),
        (error) => ({ rejected: error.code ?? null })
      );
    const asks = {
      abort: (made) => made.control.abort(ctx),
      send: (made) => made.control.send({ text: 'hi', whenBusy: 'reject', requestId: null }, ctx),
      connect: (made) => made.settings.connect('anthropic', 'key', null, ctx),
      addServer: (made) =>
        made.settings.addServer('seats', { url: 'https://example.com/mcp' }, ctx),
      refusals: (made) => made.settings.refusals(ctx),
      prompt: (made) =>
        made.remote.prompt(
          { agentId: null, text: 'hi', whenBusy: 'followUp', thinking: false },
          ctx
        ),
      decide: (made) =>
        made.remote.decide({ id: 'nothing', answer: 'approve', reason: null, device: null }, ctx),
      listing: (made) => remoteControl(made).inventory(),
      approve: (made) => remoteControl(made).decide({ id: 'nothing', answer: 'approve' }),
    };
    const asked = {
      owner: ['abort', 'refusals'],
      control: ['abort', 'addServer', 'refusals', 'listing'],
      view: Object.keys(asks),
    };
    const found = {};
    for (const [seat, names] of Object.entries(asked)) {
      const made = await connectAgent(await ports[seat]());
      found[seat] = {
        readOnly: made.readOnly,
        viewOnly: made.viewOnly,
        owner: made.owner,
        inventory: made.inventory !== undefined,
      };
      for (const name of names) found[seat][name] = await outcome(asks[name](made));
      await made.close();
    }
    const started = performance.now();
    const agent = await outcome(connectAgent(await ports.guest()));
    const fast = performance.now() - started < 10_000;
    const guest = await connectGuest(await ports.guest());
    found.guest = {
      agent,
      fast,
      abort: await outcome(guest.control.abort(ctx)),
      connect: await outcome(guest.settings.connect('anthropic', 'key', null, ctx)),
    };
    await guest.close();
    await local.close();
    await owner.release();
    return found;
  });
  assert.deepEqual(seen, {
    owner: {
      readOnly: false,
      viewOnly: false,
      owner: true,
      inventory: true,
      abort: { code: null },
      refusals: { code: null },
    },
    control: {
      readOnly: false,
      viewOnly: false,
      owner: false,
      inventory: false,
      abort: { code: null },
      addServer: { code: 'not-owner' },
      refusals: { rejected: 'EACCES' },
      listing: { rejected: 'EOPNOTSUPP' },
    },
    view: {
      readOnly: true,
      viewOnly: true,
      owner: false,
      inventory: false,
      abort: { rejected: 'EACCES' },
      send: { code: 'EACCES' },
      connect: { rejected: 'EACCES' },
      addServer: { code: 'not-owner' },
      refusals: { rejected: 'EACCES' },
      prompt: { code: 'EACCES' },
      decide: { code: 'EOPNOTSUPP' },
      listing: { rejected: 'EOPNOTSUPP' },
      approve: { rejected: 'EACCES' },
    },
    guest: {
      agent: { rejected: 'forbidden' },
      fast: true,
      abort: { rejected: 'EACCES' },
      connect: { rejected: 'EACCES' },
    },
  });
});
