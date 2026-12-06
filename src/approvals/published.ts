import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { displayCache } from '../secrets/display-cache.ts';
import { type Floor, Projection } from '../secrets/projection.ts';
import {
  type Collect,
  type Exact,
  type ScrubOptions,
  scrubBatch,
  scrubBatchExact,
} from '../secrets/scrub.ts';
import { WAITING } from '../secrets/vault.ts';
import { createState, type State } from '../state.ts';
import { argumentReader, OMITTED, summaryOf } from './arguments.ts';
import type { Approval, ApprovalDraft } from './record.ts';
import { commandOf, wordReader } from './words.ts';

type Filed = Approval | ApprovalDraft;

function detailReader(collect: Collect, item: Filed): () => Approval['detail'] {
  if (item.kind === 'sudo') {
    const { rootOnly, ...detail } = item.detail;
    const words = wordReader(collect, item.replay ?? { argv: [], rootOnly });
    const read = collect(detail);
    return () => {
      const shown = words();
      const clean = read();
      return {
        ...clean,
        ...(item.replay && !clean.validate ? { command: commandOf(shown) } : {}),
        ...(shown.rootOnly ? { rootOnly: shown.rootOnly } : {}),
      };
    };
  }
  if (
    (item.kind === 'owner-tool' || item.kind === 'guest-tool') &&
    item.detail.arguments !== undefined
  ) {
    const { arguments: args, ...rest } = item.detail;
    const read = collect(rest);
    const argumentsOf = argumentReader(collect, args);
    return () => {
      const display = argumentsOf();
      const summary =
        display === OMITTED ? 'Arguments unavailable' : summaryOf(JSON.parse(display), rest.tool);
      return { ...read(), summary, arguments: display };
    };
  }
  return collect(item.detail);
}

export function shownDetailExact(
  item: Filed,
  options: ScrubOptions
): Promise<Exact<Approval['detail']>> {
  return scrubBatchExact((collect) => detailReader(collect, item), options);
}

function itemReader(collect: Collect, item: Approval): () => Approval {
  const detail = detailReader(collect, item);
  const { requester, reason, verdict, verdictError, device } = item;
  const readVerdict = collect(verdict, true);
  const read = collect({
    requester,
    reason,
    verdictError,
    device,
    run: item.kind === 'sudo' ? item.run : undefined,
  });
  const { replay: _replay, ...rest } = item as Approval & { replay?: unknown };
  return () => {
    const display = read();
    return {
      ...rest,
      detail: detail(),
      requester: display.requester,
      ...(reason !== undefined ? { reason: display.reason } : {}),
      ...(verdict ? { verdict: readVerdict() } : {}),
      ...(verdictError !== undefined ? { verdictError: display.verdictError } : {}),
      ...(device !== undefined ? { device: display.device } : {}),
      ...(display.run ? { run: display.run } : {}),
    } as Approval;
  };
}

function maskedApproval(item: Approval): Approval {
  const { id, tier, state, always, createdAt, expiresAt, decidedAt } = item;
  const base = {
    id,
    tier,
    state,
    always,
    createdAt,
    expiresAt,
    ...(decidedAt === undefined ? {} : { decidedAt }),
    agentId: WAITING,
    decidedBy: null,
    requester: { kind: item.requester.kind, name: WAITING },
  };
  switch (item.kind) {
    case 'guest-message':
      return { ...base, kind: item.kind, detail: { text: WAITING, attachments: [] } };
    case 'owner-tool':
    case 'guest-tool':
      return {
        ...base,
        kind: item.kind,
        detail: { tool: WAITING, summary: WAITING, arguments: OMITTED },
      };
    case 'capture':
      return {
        ...base,
        kind: item.kind,
        detail: { what: item.detail.what, mode: item.detail.mode, program: WAITING },
      };
    case 'sudo':
      return { ...base, kind: item.kind, detail: { command: WAITING } };
    case 'extension':
      return {
        ...base,
        kind: item.kind,
        detail: {
          name: WAITING,
          version: WAITING,
          dir: WAITING,
          integrity: WAITING,
          files: [],
          registers: WAITING,
        },
      };
  }
}

export function approvalPanel(state: State<Approval[]>, floor?: Floor) {
  const owner = createState<Approval[]>([]);
  const view = createState<Approval[]>([]);
  const cache = displayCache((items: readonly Approval[], signal) =>
    scrubBatch(
      (collect) => {
        const readers = items.map((item) => itemReader(collect, item));
        return () => readers.map((read) => read());
      },
      { signal }
    )
  );
  const projection = new Projection(
    floor,
    cache.read,
    {
      mask: () => {
        const rows = owner.value.map(maskedApproval);
        owner.replace(BACKGROUND_CONTEXT, rows);
        view.replace(BACKGROUND_CONTEXT, rows);
      },
      retain: (items) => {
        owner.replace(BACKGROUND_CONTEXT, items);
        view.replace(
          BACKGROUND_CONTEXT,
          items.map((item) => {
            if (item.kind !== 'sudo' || !item.run) return item;
            const { stdout: _stdout, stderr: _stderr, ...run } = item.run;
            return { ...item, run };
          })
        );
      },
    },
    cache.clear
  );
  const off = state.subscribe((items) => projection.set(items));
  return {
    owner,
    view,
    close() {
      off();
      projection.close();
    },
  };
}
