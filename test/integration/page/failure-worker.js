import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { verdictEntry } from '../../../src/approvals/judge.ts';
import { hostAgent, openAgent, serveConnections } from '../../../src/index.ts';
import { LicksOutbox } from '../../../src/licks/licks.ts';
import { secretsExtension } from '../../../src/secrets/extension.ts';
import { scrubWith } from '../../../src/secrets/scrub.ts';
import { listenVault, Vault } from '../../../src/secrets/vault.ts';
import { createState } from '../../../src/state.ts';

const vault = new Vault();
listenVault(self, vault);
scrubWith(vault);
const query = new URLSearchParams(self.location.search);
if (query.has('slow-scrub')) {
  const texts = vault.texts.bind(vault);
  const slow = Number(query.get('slow-scrub'));
  vault.texts = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, slow));
    return texts(...args);
  };
}
const faux = fauxProvider(
  query.has('tps')
    ? { tokensPerSecond: Number(query.get('tps')), tokenSize: { min: 1, max: 1 } }
    : {}
);
const diagnosed = (message, marker) =>
  marker
    ? {
        ...message,
        diagnostics: [
          {
            type: 'provider_error',
            timestamp: 1,
            error: { name: 'Error', message: `Diagnosed ${marker}`, stack: `Error: ${marker}` },
            details: { body: `Body ${marker}` },
          },
        ],
      }
    : message;
faux.setResponses(
  query.getAll('step').map((step) => {
    const { error, answer, diagnostics, tool, args } = JSON.parse(step);
    const message = tool
      ? fauxAssistantMessage([fauxToolCall(tool, args ?? {})], { stopReason: 'toolUse' })
      : error
        ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: error })
        : fauxAssistantMessage(answer);
    return diagnosed(message, diagnostics);
  })
);
const models = createModels();
models.setProvider(faux.provider);
const names = {
  state: createState({ names: [], exposed: [], error: null, files: [] }),
  settled: async () => {},
};
const registry = createRegistry();
const noted = query.get('note');
const finished = Promise.withResolvers();
const note = defineTool({
  name: 'note_failure',
  description: 'Record a failing note.',
  parameters: obj({}),
  execute: async (_args, api, context) => {
    api.diagnostic({ severity: 'error', code: `code ${noted}`, message: `Tool note ${noted}` });
    await api.details({ noting: true }, context);
    await finished.promise;
    return { output: [{ type: 'text', text: 'Noted.' }] };
  },
});
const failing = query.has('fail') ? JSON.parse(query.get('fail')) : null;
const fail = defineTool({
  name: 'fail_tool',
  description: 'Fail with a text.',
  parameters: obj({}),
  execute: async (_args, api) => {
    if (failing.diagnostic) api.diagnostic({ severity: 'error', ...failing.diagnostic });
    return {
      isError: true,
      output: [
        ...failing.output.map((text) => ({ type: 'text', text })),
        ...(failing.image
          ? [{ type: 'image', data: 'A'.repeat(failing.image), mimeType: 'image/png' }]
          : []),
      ],
      ...(failing.details ? { details: failing.details } : {}),
    };
  },
});
const tools = [...(noted ? [note] : []), ...(failing ? [fail] : [])];
registry.install({ ...secretsExtension({ vault, names }), ...(tools.length ? { tools } : {}) });
const broken = query.get('section');
if (broken)
  registry.install(
    defineExtension({
      name: 'broken-notes',
      sections: [
        section('notes', () => {
          throw new Error(broken);
        }),
      ],
    })
  );
const delay = Number(query.get('delay') ?? 600000);
const compaction = {
  enabled: true,
  reserveTokens: 127999,
  keepRecentTokens: 1,
  backgroundTokens: 0,
};
const hosted = openAgent({
  registry,
  models,
  model: { provider: 'faux', modelId: 'faux-1' },
  settings: {
    retry: { maxRetries: 1, baseDelayMs: delay, maxAgentDelayMs: delay },
    ...(query.has('compact') ? { compaction } : {}),
  },
}).then((agent) =>
  hostAgent(agent, {
    secrets: { vault: vault.state, list: () => names.state.value },
    ...(query.has('remote-limit') ? { remoteLimit: Number(query.get('remote-limit')) } : {}),
  })
);
serveConnections(self, hosted);
const watches = { open: 0 };
void hosted.then((host) => {
  const proto = Object.getPrototypeOf(host.agent.cone());
  const watch = proto.watch;
  proto.watch = async function (...args) {
    const made = await watch.apply(this, args);
    const stop = made.stop.bind(made);
    let stopped = false;
    watches.open += 1;
    made.stop = () => {
      if (!stopped) watches.open -= 1;
      stopped = true;
      return stop();
    };
    return made;
  };
});
self.addEventListener('message', ({ data }) => {
  if (data?.watches) data.done.postMessage(watches.open);
  if (data?.finish) {
    finished.resolve();
    data.done.postMessage(true);
  }
  if (!data?.verdict) return;
  const item = { id: 'apr-audit', kind: 'sudo', state: 'denied' };
  void hosted
    .then((host) =>
      host.agent.cone().submit(verdictEntry(item, { error: data.verdict }, 1), BACKGROUND_CONTEXT)
    )
    .then(() => data.done.postMessage(true));
});
const moving = { except: null, held: [] };
void hosted.then((host) => {
  const proto = Object.getPrototypeOf(host.agent.cone());
  const watch = proto.watch;
  proto.watch = async function (...args) {
    if (moving.except !== null && Number(this.id) !== moving.except)
      await new Promise((resolve) => moving.held.push(resolve));
    return watch.apply(this, args);
  };
  self.addEventListener('message', ({ data }) => {
    if (data?.holdMoves) {
      moving.except = Number(host.agent.cone().id);
      data.done.postMessage(moving.except);
    }
    if (data?.heldMoves) data.done.postMessage(moving.held.length);
    if (data?.bulk) {
      const cone = host.agent.cone();
      void cone
        .commit(async (tx) => {
          for (let n = 0; n < data.bulk; n++)
            await tx.appendEntry(cone.id, { kind: 'test.filler', data: { n } });
        }, BACKGROUND_CONTEXT)
        .then(() => data.done.postMessage(true));
    }
    if (data?.releaseMoves) {
      moving.except = null;
      for (const resolve of moving.held.splice(0)) resolve();
      data.done.postMessage(true);
    }
  });
});
const setup = {
  entries: false,
  snapshots: false,
  watch: false,
  held: [],
  observers: 0,
  made: [],
  rejections: [],
};
self.addEventListener('unhandledrejection', (event) => {
  setup.rejections.push(String(event.reason?.message ?? event.reason));
});
const hold = (kind) => new Promise((resolve) => setup.held.push({ kind, resolve }));
void hosted.then((host) => {
  const { harness } = host.agent;
  const proto = Object.getPrototypeOf(host.agent.cone());
  const entries = proto.entries;
  proto.entries = async function (...args) {
    if (setup.entries) await hold('entries');
    const page = await entries.apply(this, args);
    if (setup.read) {
      setup.read = false;
      await hold('read');
    }
    return page;
  };
  const watch = proto.watch;
  proto.watch = async function (...args) {
    if (setup.watch) {
      setup.watch = false;
      await hold('watch');
    }
    const made = await watch.apply(this, args);
    setup.made.push(made);
    return made;
  };
  const snapshot = harness.snapshot.bind(harness);
  harness.snapshot = async (token, ...args) => {
    if (setup.snapshots && token.definition.kind === 'slicc.agents') await hold('snapshot');
    const value = await snapshot(token, ...args);
    if (setup.endAt !== undefined && token.definition.kind === 'pi.live') {
      let left = setup.endAt;
      const made = setup.made.at(-1);
      setup.endAt = undefined;
      const step = () => {
        if (left-- > 0) queueMicrotask(step);
        else made.end({ kind: 'failed', error: new Error('the source ended') });
      };
      step();
    }
    return value;
  };
  const observe = harness.observeCommits.bind(harness);
  harness.observeCommits = (observer) => {
    const made = observe(observer);
    let detached = false;
    setup.observers += 1;
    return {
      detach() {
        if (!detached) setup.observers -= 1;
        detached = true;
        made.detach();
      },
    };
  };
  const commit = (change) => harness.commit(change, BACKGROUND_CONTEXT);
  self.addEventListener('message', ({ data }) => {
    if (data?.hold) {
      setup[data.hold] = true;
      data.done.postMessage(true);
    }
    if (data?.held) data.done.postMessage(setup.held.filter((h) => h.kind === data.held).length);
    if (data?.release) {
      setup[data.release] = false;
      const kind = data.release === 'snapshots' ? 'snapshot' : data.release;
      for (const held of setup.held.filter((h) => h.kind === kind)) held.resolve();
      setup.held = setup.held.filter((h) => h.kind !== kind);
      data.done.postMessage(true);
    }
    if (data?.attached)
      data.done.postMessage({ watches: watches.open, observers: setup.observers });
    if (data?.rejections) data.done.postMessage(setup.rejections);
    if (data?.endAt !== undefined) {
      setup.endAt = data.endAt;
      data.done.postMessage(true);
    }
    if (data?.closeHarness)
      void harness.close(BACKGROUND_CONTEXT).then(
        () => data.done.postMessage(true),
        (error) => data.done.postMessage(String(error?.message ?? error))
      );
    if (data?.endWatch) {
      setup.made.at(-1)?.end({ kind: 'failed', error: new Error('the source ended') });
      data.done.postMessage(true);
    }
    if (data?.pass) {
      for (const held of setup.held.filter((h) => h.kind === data.pass)) held.resolve();
      setup.held = setup.held.filter((h) => h.kind !== data.pass);
      data.done.postMessage(true);
    }
    if (data?.lick)
      void commit(async (tx) => {
        const outbox = await tx.doc(LicksOutbox);
        if (data.lick === 'set')
          outbox.queues['cone|pulse'] = { pending: { lick: { channel: 'cron' } } };
        else delete outbox.queues['cone|pulse'];
      }).then(() => data.done.postMessage(true));
    if (data?.unrelated)
      void (async () => {
        for (let n = 0; n < data.unrelated; n++)
          await commit(async (tx) => {
            const outbox = await tx.doc(LicksOutbox);
            outbox.events[`unrelated-${n}`] = { n };
          });
        data.done.postMessage(true);
      })();
    if (data?.fillers)
      void (async () => {
        const cone = host.agent.cone();
        for (let n = 0; n < data.fillers; n++)
          await cone.commit(
            (tx) => tx.appendEntry(cone.id, { kind: 'test.filler', data: { n } }),
            BACKGROUND_CONTEXT
          );
        data.done.postMessage(true);
      })();
  });
});
