import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { type Floor, Projection } from '../secrets/projection.ts';
import { type ScrubOptions, scrubValues } from '../secrets/scrub.ts';
import { createState, type State } from '../state.ts';
import { OMITTED, shownArguments, summaryOf } from './arguments.ts';
import type { Approval, ApprovalDraft } from './record.ts';
import { commandOf, shownWords } from './words.ts';

type Filed = Approval | ApprovalDraft;

export async function shownDetail(item: Filed, options: ScrubOptions): Promise<Approval['detail']> {
  if (item.kind === 'sudo') {
    const { rootOnly, ...detail } = item.detail;
    const words = item.replay ?? { argv: [], rootOnly };
    const shown = await shownWords(words, options);
    const clean = await scrubValues(detail, options);
    return {
      ...clean,
      ...(item.replay && !clean.validate ? { command: commandOf(shown) } : {}),
      ...(shown.rootOnly ? { rootOnly: shown.rootOnly } : {}),
    };
  }
  if (
    (item.kind === 'owner-tool' || item.kind === 'guest-tool') &&
    item.detail.arguments !== undefined
  ) {
    const { arguments: args, ...rest } = item.detail;
    const display = await shownArguments(args, options);
    const summary = display === OMITTED ? 'Arguments unavailable' : summaryOf(JSON.parse(display));
    return { ...(await scrubValues(rest, options)), summary, arguments: display };
  }
  return scrubValues(item.detail, options);
}

async function shownItem(item: Approval, signal: AbortSignal): Promise<Approval> {
  const detail = await shownDetail(item, { signal });
  const { requester, reason, verdict, verdictError, device } = item;
  const display = await scrubValues(
    {
      requester,
      reason,
      verdict,
      verdictError,
      device,
      run: item.kind === 'sudo' ? item.run : undefined,
    },
    { signal, keys: true }
  );
  const { replay: _replay, ...rest } = item as Approval & { replay?: unknown };
  return {
    ...rest,
    detail,
    requester: display.requester,
    ...(reason !== undefined ? { reason: display.reason } : {}),
    ...(verdict ? { verdict: display.verdict } : {}),
    ...(verdictError !== undefined ? { verdictError: display.verdictError } : {}),
    ...(device !== undefined ? { device: display.device } : {}),
    ...(display.run ? { run: display.run } : {}),
  } as Approval;
}

export function approvalPanel(state: State<Approval[]>, floor?: Floor) {
  const owner = createState<Approval[]>([]);
  const view = createState<Approval[]>([]);
  const cache = new Map<string, { key: string; item: Approval }>();
  const projection = new Projection(
    floor,
    async (items: readonly Approval[], signal) =>
      Promise.all(
        items.map(async (raw) => {
          const key = JSON.stringify(raw);
          const prior = cache.get(raw.id);
          return prior?.key === key ? prior : { key, item: await shownItem(raw, signal) };
        })
      ),
    (rows) => {
      cache.clear();
      for (const row of rows ?? []) cache.set(row.item.id, row);
      const items = rows?.map((row) => row.item) ?? [];
      owner.replace(BACKGROUND_CONTEXT, items);
      view.replace(
        BACKGROUND_CONTEXT,
        items.map((item) => {
          if (item.kind !== 'sudo' || !item.run) return item;
          const { stdout: _stdout, stderr: _stderr, ...run } = item.run;
          return { ...item, run };
        })
      );
    }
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
