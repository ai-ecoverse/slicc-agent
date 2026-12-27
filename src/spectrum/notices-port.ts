import type { Notice, NoticesPort } from '@ai-ecoverse/slicc-spectrum/ui';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { GuestFolder, GuestFoldersState } from '../guests/folder-types.ts';
import type { LeftoverJob, Leftovers } from '../guests/leftovers.ts';
import { openIn } from '../guests/policy.ts';
import type { GuestSeat } from '../guests/seats.ts';
import type { MovedName } from '../secrets/legacy.ts';
import type { AgentSettings } from '../services.ts';
import type { State } from '../state.ts';
import { attempt, type Report } from './attempt.ts';
import { Emitter } from './emitter.ts';

export const KEYS_MOVED = 'keys-moved';

function servers(names: readonly string[], lead: boolean): string {
  if (names.length > 1) return `MCP servers: ${names.join(', ')}`;
  return `${lead ? 'the' : 'and the'} MCP server ${names[0]}`;
}

export function movedList(accounts: readonly MovedName[]): string {
  const models = accounts.filter((name) => name.kind === 'model').map((name) => name.label);
  const mcp = accounts.filter((name) => name.kind === 'mcp').map((name) => name.label);
  if (!mcp.length) return models.join(', ');
  if (!models.length) return servers(mcp, true);
  return `${models.join(', ')}${mcp.length > 1 ? '; ' : ', '}${servers(mcp, false)}`;
}

export function movedNotice(accounts: readonly MovedName[]): Notice {
  return {
    id: KEYS_MOVED,
    tone: 'info',
    title: "Your keys moved to SLICC's vault.",
    body: `Add them again in Settings › Accounts: ${movedList(accounts)}.`,
    actions: [],
  };
}

const GUEST_PAUSED = 'guest-paused:';

export const pausedNotice = ({ id, label, paused }: GuestSeat): Notice => ({
  id: `${GUEST_PAUSED}${id}`,
  tone: 'warning',
  title: `Tools for the guest ${label} are paused.`,
  body: `${paused} SLICC tries again when the guest needs a tool next.`,
  actions: [],
});

const LEAVING = 'guest-files:';

export function leavingNotices(folders: readonly GuestFolder[]): Notice[] {
  const seats = Map.groupBy(
    folders.filter(({ leaving }) => leaving),
    ({ seat }) => seat.id
  );
  return [...seats.values()].flatMap((some) => {
    const [{ seat }] = some as [GuestFolder];
    const until = Math.min(...some.map((folder) => folder.until ?? Number.POSITIVE_INFINITY));
    const files = some.reduce((sum, folder) => sum + openIn(folder), 0);
    if (!files) return [];
    const at = new Date(until).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    return [
      {
        id: `${LEAVING}${seat.id}:${until}`,
        tone: 'warning',
        title: `Files from the guest ${seat.label} will be deleted soon.`,
        body: `You haven't accepted or discarded ${files} ${files === 1 ? 'file' : 'files'}. Open Guest files to look at them. SLICC deletes them after ${at}.`,
        actions: [],
      },
    ];
  });
}

const LEFTOVERS = 'guest-leftovers';
export const LEFTOVERS_KEY = `slicc-agent.${LEFTOVERS}`;

type Kept = Pick<Storage, 'getItem' | 'setItem'>;
type PutAway = { at: number; ids: string[] };

function putAway(stored: string | null | undefined): PutAway {
  try {
    const { at, ids } = JSON.parse(stored ?? '') as PutAway;
    if (typeof at === 'number' && Array.isArray(ids)) return { at, ids };
  } catch {}
  return { at: 0, ids: [] };
}
const LISTED = 5;
const SYSTEM = '/etc/crontab';

function some(all: readonly string[]): string {
  const more = all.length - LISTED;
  return `${all.slice(0, LISTED).join('; ')}${more > 0 ? `; and ${more} more` : ''}.`;
}

const jobs = (all: readonly LeftoverJob[]) =>
  some(all.map(({ where, line }) => `${line} (${where})`));

export function leftoverNotices({
  programs,
  off,
  unknown,
  refused = [],
  reload,
}: Leftovers): Notice[] {
  const system = off.filter(({ where }) => where === SYSTEM);
  const own = off.filter(({ where }) => where !== SYSTEM);
  const notice = (id: string, tone: 'info' | 'warning', title: string, body: string): Notice => ({
    id: `${LEFTOVERS}:${id}`,
    tone,
    title,
    body,
    actions: [],
  });
  return [
    ...(programs.length
      ? [
          notice(
            'programs',
            'info',
            'SLICC ended programs from before the update.',
            `A guest's run started them, or there is no record of who did: ${some(programs)} Start again what you still need.`
          ),
        ]
      : []),
    ...(own.length
      ? [
          notice(
            'off',
            'warning',
            'SLICC turned off scheduled jobs.',
            `A guest's run set them up or changed the table they are in: ${jobs(own)} They are still in the table, with a # in front, and so are its settings. To use one again, remove its # with crontab, or ask Sliccy to.`
          ),
        ]
      : []),
    ...(system.length
      ? [
          notice(
            'system',
            'warning',
            `SLICC turned off the scheduled jobs in ${SYSTEM}.`,
            `There is no record of who set them up, and programs can't change that file any more: ${some(system.map(({ line }) => line))} To use one again, put it into your own table with crontab, without the user name after the time, or ask Sliccy to.`
          ),
        ]
      : []),
    ...(refused.length
      ? [
          notice(
            'refused',
            'warning',
            `Scheduled jobs in ${SYSTEM} are still on.`,
            `There is no record of who set them up, and SLICC isn't allowed to change that file: ${some(refused.map(({ line }) => line))} They still run. To turn one off, open ${SYSTEM} in Files, choose Edit, put a # in front of its line, and choose Save.`
          ),
        ]
      : []),
    ...(unknown.length
      ? [
          notice(
            'unknown',
            'warning',
            'Do you know these lines in your scheduled jobs?',
            `There is no record of who set them up: ${jobs(unknown)} They still apply. Remove the ones you don't know with crontab, or ask Sliccy to.`
          ),
        ]
      : []),
    ...(reload
      ? [
          notice(
            'reload',
            'warning',
            'Reload SLICC once.',
            "Programs from before the update may still run that SLICC can't tell from its own. Reloading the page ends them."
          ),
        ]
      : []),
  ];
}

export type HostNotices = Pick<NoticesPort, 'list' | 'act' | 'dismiss' | 'on'>;

export class NoticesAdapter extends Emitter<{ notices: readonly Notice[] }> implements NoticesPort {
  readonly #settings: AgentSettings;
  readonly #report: Report;
  readonly #host: HostNotices | undefined;
  readonly #guests: State<GuestSeat[]> | undefined;
  readonly #storage: Kept | null;
  readonly #folders: State<GuestFoldersState> | undefined;
  readonly #gone = new Set<string>();
  #put: PutAway;
  readonly #seen = new Map<string, string | undefined>();
  #hidden = false;

  constructor(
    settings: AgentSettings,
    report: Report,
    host?: HostNotices,
    guests?: State<GuestSeat[]>,
    storage: Kept | null = null,
    folders?: State<GuestFoldersState>
  ) {
    super();
    this.#settings = settings;
    this.#report = report;
    this.#host = host;
    this.#guests = guests;
    this.#storage = storage;
    this.#folders = folders;
    this.#put = putAway(storage?.getItem(LEFTOVERS_KEY));
    folders?.subscribe(() => this.emit('notices', this.list()));
    guests?.subscribe((seats) => {
      for (const { id, paused } of seats) if (paused === undefined) this.#seen.delete(id);
      this.emit('notices', this.list());
    });
    settings.state.subscribe(() => this.emit('notices', this.list()));
    host?.on('notices', () => this.emit('notices', this.list()));
  }

  list(): readonly Notice[] {
    return [
      ...(this.#host?.list() ?? []),
      ...this.#agent(),
      ...this.#paused().map(pausedNotice),
      ...this.#leaving(),
      ...this.#leftovers(),
    ];
  }

  #leaving(): readonly Notice[] {
    const folders = this.#folders?.value.folders ?? [];
    return leavingNotices(folders).filter(({ id }) => !this.#gone.has(id));
  }

  #agent(): readonly Notice[] {
    const moved = this.#settings.state.value?.moved;
    return moved?.length && !this.#hidden ? [movedNotice(moved)] : [];
  }

  #leftovers(): readonly Notice[] {
    const found = this.#settings.state.value?.leftovers;
    if (!found) return [];
    const { at, ids } = this.#put;
    return leftoverNotices(found).filter(({ id }) => at !== found.at || !ids.includes(id));
  }

  #paused(): readonly GuestSeat[] {
    const seats = this.#guests?.value ?? [];
    return seats.filter(({ id, paused }) => paused !== undefined && this.#seen.get(id) !== paused);
  }

  #hosts(id: string): Notice | undefined {
    return this.#host?.list().find((notice) => notice.id === id);
  }

  async act(id: string, action: string): Promise<void> {
    if (this.#hosts(id)) await this.#host?.act(id, action);
  }

  dismiss(id: string): void {
    const hosted = this.#hosts(id);
    if (hosted) {
      if (hosted.dismissible !== false) this.#host?.dismiss(id);
      return;
    }
    const seat = this.#paused().find((one) => pausedNotice(one).id === id);
    if (seat) {
      this.#seen.set(seat.id, seat.paused);
      this.emit('notices', this.list());
    }
    if (id.startsWith(LEAVING)) {
      this.#gone.add(id);
      this.emit('notices', this.list());
    }
    if (this.#leftovers().some((notice) => notice.id === id)) {
      const at = this.#settings.state.value?.leftovers?.at ?? 0;
      this.#put = { at, ids: [...(this.#put.at === at ? this.#put.ids : []), id] };
      this.#storage?.setItem(LEFTOVERS_KEY, JSON.stringify(this.#put));
      this.emit('notices', this.list());
    }
    if (id !== KEYS_MOVED) return;
    this.#hidden = true;
    this.emit('notices', this.list());
    attempt(this.#settings.dismissMoved(BACKGROUND_CONTEXT), 'dismiss the notice', this.#report);
  }
}
