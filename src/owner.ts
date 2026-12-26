import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { own, type Pulse, pulseOf, telling, type WorkerState } from './alive.ts';
import type { SudoReply, SudoRequest } from './approvals/sudo.ts';
import {
  type ApproveOptions,
  askCapture,
  askSudo,
  type CaptureAsk,
  unavailable,
} from './approvals/sudo-client.ts';
import { type AgentConnection, connectAgent } from './client.ts';
import type { CaptureReply } from './guests/capture.ts';
import { type KernelSource, serveAdmin } from './kernel/users.ts';
import { holdLock } from './opfs-pool.ts';
import { createState, type State } from './state.ts';
import type { PortEndpoint } from './wire.ts';

export const AGENT_LOCK = 'slicc-agent';

export interface AgentWorker {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

export interface PortOptions {
  readOnly?: boolean;
  pages?: boolean;
  guest?: { id: string; label: string };
  device?: string;
  guestFiles?: boolean;
}

export interface AgentOwner {
  readonly worker: State<WorkerState>;
  connect(options?: PortOptions): Promise<AgentConnection>;
  port(options?: PortOptions): Promise<PortEndpoint & Transferable>;
  approve(request: SudoRequest, options?: ApproveOptions): Promise<SudoReply>;
  approveCapture(request: CaptureAsk, options?: ApproveOptions): Promise<CaptureReply>;
  restart(): Promise<void>;
  release(): Promise<void>;
}

export type { KernelSource } from './kernel/users.ts';

export type LeaseSource = { v: 1; connect: () => MessagePort };

const LEFT = 'slicc.agent.left';

const LOST = new Error('the agent worker stopped unexpectedly');

type Notes = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function leavingNote(given: Notes | undefined) {
  const using = <T>(work: (notes: Notes) => T): T | undefined => {
    try {
      return work(given ?? localStorage);
    } catch {
      return undefined;
    }
  };
  return {
    write: () => using((notes) => notes.setItem(LEFT, String(Date.now()))),
    take: (): boolean =>
      using((notes) => {
        const left = notes.getItem(LEFT) !== null;
        notes.removeItem(LEFT);
        return left;
      }) === true,
  };
}

export interface OwnerOptions {
  worker: () => AgentWorker;
  kernel?: KernelSource;
  lease?: LeaseSource;
  locks?: LockManager;
  held?: boolean;
  notes?: Notes;
  channel?: () => { port1: PortEndpoint & Transferable; port2: Transferable };
}

export async function startAgent(options: OwnerOptions): Promise<AgentOwner> {
  const release = options.held
    ? () => undefined
    : await holdLock(options.locks ?? navigator.locks, AGENT_LOCK);
  const note = leavingNote(options.notes);
  const page = globalThis as Partial<Pick<Window, 'addEventListener' | 'removeEventListener'>>;
  let pulse: Pulse | undefined;
  let released = false;
  const state = createState<WorkerState>({ gone: false });
  const leaving = () => {
    if (pulse?.fresh()) note.write();
  };
  page.addEventListener?.('pagehide', leaving);
  const channel = options.channel ?? (() => new MessageChannel());
  const leasePort = (): MessagePort | undefined =>
    options.lease?.v === 1 ? options.lease.connect() : undefined;
  const watched = (port: PortEndpoint, id: string): Pulse => {
    const others = telling(id);
    const mine = pulseOf(port, {
      id,
      locks: options.locks,
      told(gone) {
        if (released || pulse !== watching) return;
        if (gone) stopAsking()(LOST);
        others.tell(gone);
        state.replace(BACKGROUND_CONTEXT, { gone });
      },
    });
    const watching = {
      ...mine,
      close() {
        mine.close();
        others.close();
      },
    };
    return watching;
  };
  const spawn = async (): Promise<AgentWorker> => {
    const left = note.take() ? { left: true } : {};
    const created = options.worker();
    let admin: (PortEndpoint & Transferable) | undefined;
    let lease: MessagePort | undefined;
    try {
      if (options.kernel) {
        lease = leasePort();
        const port = await options.kernel.connect();
        const { port1: heart, port2: beat } = channel();
        const id = crypto.randomUUID();
        pulse = watched(heart, id);
        const sent = { kernel: port, beat, id, ...(lease ? { lease } : {}), ...left };
        const transfer: Transferable[] = [port, beat, ...(lease ? [lease] : [])];
        if (!options.kernel.users) created.postMessage(sent, transfer);
        else {
          const { port1, port2 } = channel();
          admin = port1;
          serveAdmin(port1, options.kernel);
          created.postMessage({ ...sent, admin: port2 }, [...transfer, port2]);
        }
      }
    } catch (error) {
      admin?.close?.();
      lease?.close?.();
      pulse?.close();
      pulse = undefined;
      created.terminate();
      throw error;
    }
    if (!admin) return created;
    const served = admin;
    return {
      postMessage: (message, transfer) => created.postMessage(message, transfer),
      terminate() {
        served.close?.();
        created.terminate();
      },
    };
  };
  const stopping = async () => {
    const last = pulse;
    pulse = undefined;
    if (!state.value.gone && (await last?.answers())) note.write();
    last?.close();
  };
  let worker: Promise<AgentWorker | undefined> = Promise.resolve().then(spawn);
  const asking = new Set<AbortController>();
  const stopAsking = () => {
    const waiting = [...asking];
    asking.clear();
    return (reason?: Error) => {
      for (const stop of waiting) stop.abort(reason);
    };
  };
  try {
    await worker;
  } catch (error) {
    release();
    throw error;
  }
  const asked = async <R>(
    ask: (port: PortEndpoint, stop: AbortSignal) => Promise<R>
  ): Promise<R> => {
    const stop = new AbortController();
    asking.add(stop);
    const lost = new Promise<never>((_, reject) =>
      stop.signal.addEventListener('abort', () => {
        if (stop.signal.reason === LOST) reject(unavailable(LOST));
      })
    );
    const answered = open().then(
      (port) => ask(port, stop.signal),
      (error: unknown) => {
        throw unavailable(error);
      }
    );
    try {
      return await Promise.race([answered, lost]);
    } finally {
      asking.delete(stop);
    }
  };
  const open = async (portOptions: PortOptions = {}): Promise<PortEndpoint & Transferable> => {
    const ready = await worker;
    if (!ready) throw new Error('the agent was released');
    if (state.value.gone) throw LOST;
    const { port1, port2 } = channel();
    const readOnly = portOptions.readOnly === true ? { readOnly: true } : {};
    const pages = portOptions.pages === false ? { pages: false } : {};
    const guest = portOptions.guest
      ? { guest: { id: String(portOptions.guest.id), label: String(portOptions.guest.label) } }
      : {};
    const device = portOptions.device ? { device: portOptions.device } : {};
    const guestFiles = portOptions.guestFiles === true ? { guestFiles: true } : {};
    const given = { ...readOnly, ...pages, ...guest, ...device, ...guestFiles };
    ready.postMessage({ connect: port2, ...given }, [port2]);
    own(port1, state);
    return port1;
  };
  return {
    worker: state,
    async connect(portOptions) {
      return connectAgent(await open(portOptions));
    },
    port: open,
    approve(request, approveOptions) {
      if (request?.kind !== 'sudo') return Promise.reject(unavailable());
      return asked((port, stop) => askSudo(port, request, approveOptions, stop));
    },
    approveCapture(request, approveOptions) {
      return asked((port, stop) => askCapture(port, request, approveOptions, stop));
    },
    restart() {
      const deny = stopAsking();
      worker = worker
        .catch(() => undefined)
        .then(async (old) => {
          await stopping();
          old?.terminate();
          deny();
          if (!released) state.replace(BACKGROUND_CONTEXT, { gone: false });
          return spawn();
        });
      return worker.then(() => undefined);
    },
    async release() {
      released = true;
      const deny = stopAsking();
      const previous = worker;
      worker = Promise.resolve(undefined);
      page.removeEventListener?.('pagehide', leaving);
      try {
        await stopping();
        (await previous.catch(() => undefined))?.terminate();
        pulse?.close();
      } finally {
        deny();
        release();
      }
    },
  };
}
