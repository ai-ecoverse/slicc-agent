import { beating } from './alive.ts';
import type { AgentHost } from './host.ts';
import type { PortEndpoint } from './wire.ts';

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
      () => port.close?.()
    );
  });
}

export interface KernelPorts {
  kernel: MessagePort;
  admin?: MessagePort;
  lease?: MessagePort;
  left?: boolean;
}

export function kernelPorts(scope: WorkerScope): Promise<KernelPorts> {
  return new Promise((resolve) => {
    scope.addEventListener('message', ({ data }) => {
      const message = data as {
        kernel?: MessagePort;
        admin?: MessagePort;
        lease?: MessagePort;
        beat?: MessagePort;
        left?: unknown;
      } | null;
      const kernel = message?.kernel;
      if (!kernel) return;
      if (message.beat) beating(message.beat);
      resolve({
        kernel,
        ...(message.admin ? { admin: message.admin } : {}),
        ...(message.lease ? { lease: message.lease } : {}),
        ...(message.left === true ? { left: true } : {}),
      });
    });
  });
}

export function kernelPort(scope: WorkerScope): Promise<MessagePort> {
  return kernelPorts(scope).then((ports) => ports.kernel);
}
