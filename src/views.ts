import type { Context } from '@earendil-works/chord/context';
import type { ConversationView, ConversationWatch } from '@earendil-works/pi-durable';
import type { Agent } from './agent.ts';
import { type AgentsState, live } from './agents.ts';
import type { AgentsSummary } from './services.ts';
import { createState, type Listener, type State } from './state.ts';

export function summarize(state: Readonly<AgentsState>): AgentsSummary {
  const cones = Object.entries(state.cones).map(([id, cone]) => ({
    id,
    name: cone.name,
    kind: 'cone' as const,
    parentId: null,
    role: null,
  }));
  const scoops = Object.entries(state.scoops)
    .filter(([, scoop]) => live(scoop))
    .map(([id, scoop]) => ({
      id,
      name: scoop.name,
      kind: 'scoop' as const,
      parentId: scoop.parent ?? scoop.cone,
      role: scoop.role,
    }));
  return { active: state.active, agents: [...cones, ...scoops] };
}

function wanted(state: Readonly<AgentsState>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, cone] of Object.entries(state.cones)) out.set(id, cone.conversation);
  for (const [id, scoop] of Object.entries(state.scoops))
    if (live(scoop)) out.set(id, scoop.conversation);
  return out;
}

type Views = Record<string, ConversationView>;

function originalViews(context: Context) {
  let value: Views = {};
  const listeners = new Set<Listener<Views>>();
  const set = (next: Views) => {
    value = next;
    for (const listener of [...listeners]) listener(value, context);
  };
  const state: State<Views> = {
    get value() {
      return value;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    state,
    put(id: string, view: ConversationView) {
      if (value[id] !== view) set({ ...value, [id]: view });
    },
    drop(id: string) {
      const { [id]: _, ...rest } = value;
      set(rest);
    },
  };
}

interface Mounted {
  conversation: number;
  watch: ConversationWatch;
  put: (value: ConversationView) => void;
  off: () => void;
}

export async function agentViews(
  agent: Agent,
  context: Context,
  slim: (view: ConversationView) => ConversationView = (view) => view
) {
  const agents = createState<AgentsSummary>(summarize(agent.agents.state()));
  const views = createState<Record<string, ConversationView>>({});
  const originals = originalViews(context);
  const mounted = new Map<string, Mounted>();
  let lock: Promise<unknown> = Promise.resolve();
  const sync = () => {
    lock = lock
      .then(async () => {
        const state = agent.agents.state();
        agents.replace(context, summarize(state));
        const target = wanted(state);
        for (const [id, entry] of [...mounted]) {
          if (target.get(id) === entry.conversation) continue;
          entry.off();
          mounted.delete(id);
          if (!target.has(id)) {
            originals.drop(id);
            views.change(context, (draft) => {
              delete draft[id];
            });
          }
        }
        for (const [id, conversation] of target) {
          if (mounted.has(id)) continue;
          const handle = await agent.agents.conversation(id, context);
          if (!handle) continue;
          const watch = await handle.watch(context);
          const put = (value: ConversationView) => {
            originals.put(id, value);
            views.change(context, (draft) => {
              (draft as Record<string, unknown>)[id] = slim(value);
            });
          };
          put(watch.value);
          mounted.set(id, {
            conversation,
            watch,
            put,
            off: () => {
              void watch.stop();
            },
          });
          watch.start(async (call) => {
            if (call.kind !== 'value') return;
            put(call.value);
          });
        }
      })
      .catch(() => undefined);
    return lock;
  };
  await sync();
  const offChange = agent.agents.onChange(() => void sync());
  const offCone = agent.agents.onCone(async () => {
    await sync();
  });
  return {
    agents,
    views,
    originals: originals.state,
    sync,
    refresh() {
      const shown = Object.entries(originals.state.value);
      if (!shown.length) return;
      views.change(context, (draft) => {
        for (const [id, view] of shown) (draft as Record<string, unknown>)[id] = slim(view);
      });
    },
    dispose() {
      offChange();
      offCone();
      for (const entry of mounted.values()) entry.off();
      mounted.clear();
    },
  };
}
