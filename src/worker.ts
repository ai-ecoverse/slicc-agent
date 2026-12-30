import { beating, holding } from './alive.ts';
import type { AgentHost } from './host.ts';
import { startFailure } from './unopened.ts';
import { failStart, type PortEndpoint } from './wire.ts';

export interface WorkerScope {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export function serveConnections(scope: WorkerScope, host: Promise<AgentHost>): void {
  scope.addEventListener('message', ({ data }) => {
    const message = data as {
      connect?: PortEndpoint;
      readOnly?: boolean;
      pages?: boolean;
      guest?: { id: string; label: string };
      device?: unknown;
      guestFiles?: unknown;
    } | null;
    const port = message?.connect;
    if (!port) return;
    const pages = message?.pages === false ? { pages: false } : {};
    const guest = message?.guest ? { guest: message.guest } : {};
    const device =
      typeof message?.device === 'string' && message.device ? { device: message.device } : {};
    host.then(
      (ready) =>
        ready.connect(port, {
          readOnly: message?.readOnly === true,
          ...pages,
          ...guest,
          ...device,
          ...(message?.guestFiles === true ? { guestFiles: true } : {}),
        }),
      (error: unknown) => failStart(port, startFailure(error))
    );
  });
}

export interface KernelPorts {
  kernel: MessagePort;
  admin?: MessagePort;
  lease?: MessagePort;
  id?: string;
  left?: boolean;
}

function alive(beat: MessagePort | undefined, given: unknown): string | undefined {
  const id = typeof given === 'string' && given ? given : undefined;
  if (beat) beating(beat);
  if (beat && id) void holding(beat, id);
  return id;
}

export function kernelPorts(scope: WorkerScope): Promise<KernelPorts> {
  return new Promise((resolve) => {
    scope.addEventListener('message', ({ data }) => {
      const message = data as {
        kernel?: MessagePort;
        admin?: MessagePort;
        lease?: MessagePort;
        beat?: MessagePort;
        id?: unknown;
        left?: unknown;
      } | null;
      const kernel = message?.kernel;
      if (!kernel) return;
      const id = alive(message.beat, message.id);
      resolve({
        kernel,
        ...(message.admin ? { admin: message.admin } : {}),
        ...(message.lease ? { lease: message.lease } : {}),
        ...(id ? { id } : {}),
        ...(message.left === true ? { left: true } : {}),
      });
    });
  });
}

export function kernelPort(scope: WorkerScope): Promise<MessagePort> {
  return kernelPorts(scope).then((ports) => ports.kernel);
}
