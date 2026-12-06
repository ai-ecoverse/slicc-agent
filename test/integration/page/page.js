import { BACKGROUND_CONTEXT, withCancel } from '@earendil-works/chord/context';
import { Watch } from '@earendil-works/chord/watch';
import { SliccKernelEnv, startAgent } from '../../../src/index.ts';
import {
  acceptWorkerMessage,
  bridgePort,
  connectAgent,
  connectGuest,
  linkEndpoint,
  SEAT_REFUSED,
} from '../../../src/page.ts';
import { remoteControl } from '../../../src/remote/client.ts';
import { replica } from '../../../src/serving.ts';
import { createAgentModel } from '../../../src/spectrum/index.ts';
import { openRawLink, partText } from '../../../src/testing.ts';
import { fakeSealed } from '../fixtures/fake-vault.mjs';

globalThis.startAgent = startAgent;
globalThis.SliccKernelEnv = SliccKernelEnv;
globalThis.createAgentModel = createAgentModel;
globalThis.BACKGROUND_CONTEXT = BACKGROUND_CONTEXT;
globalThis.withCancel = withCancel;
globalThis.remoteControl = remoteControl;
globalThis.ChordWatch = Watch;
globalThis.vaultReplica = replica;
globalThis.connectAgent = connectAgent;
globalThis.connectGuest = connectGuest;
globalThis.SEAT_REFUSED = SEAT_REFUSED;
globalThis.bridgePort = bridgePort;
globalThis.linkEndpoint = linkEndpoint;
globalThis.fakeSealed = fakeSealed;
globalThis.openRawLink = openRawLink;
globalThis.partText = partText;
globalThis.acceptWorkerMessage = acceptWorkerMessage;

export { acceptWorkerMessage };

let stages = 0;
globalThis.stage = (what) => {
  stages += 1;
  globalThis.waiting = `${stages}: ${what}`;
};
globalThis.when = (sources, check, what) =>
  new Promise((resolve, reject) => {
    globalThis.stage(what);
    const offs = [];
    let done = false;
    let busy = false;
    let again = false;
    const finish = (settle) => {
      done = true;
      for (const off of offs.splice(0)) off?.();
      settle();
    };
    const look = async () => {
      if (done) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const value = await check();
          if (value) return finish(() => resolve(value));
        } while (again && !done);
      } catch (error) {
        finish(() => reject(error));
      } finally {
        busy = false;
      }
    };
    const listen = (source) =>
      typeof source === 'function' ? source(look) : source.subscribe(look);
    Promise.all(sources.map(listen)).then((list) => {
      offs.push(...list);
      if (done) for (const off of offs.splice(0)) off?.();
      else void look();
    }, reject);
  });
globalThis.heard =
  (emitter, ...names) =>
  (look) => {
    const offs = names.map((name) => emitter.on(name, look));
    return () => {
      for (const off of offs) off();
    };
  };
const KERNEL = '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js';
const clients = new WeakMap();
globalThis.files = (kernel, paths) => async (look) => {
  if (!clients.has(kernel))
    clients.set(
      kernel,
      import(KERNEL).then(async ({ attachKernel }) => attachKernel(await kernel.connect()))
    );
  const client = await clients.get(kernel);
  const watcher = await client.fs.watch(paths, { recursive: true }, look);
  return () => watcher.close();
};
globalThis.agentSources = (connection, model) =>
  [
    connection.views,
    connection.agents,
    connection.transcript,
    connection.deliveries,
    connection.settings?.state,
    connection.approvals,
    connection.guests,
    connection.frozen,
    connection.importing,
    connection.proposals,
    connection.commands,
    model && heard(model.agent, 'messages', 'agents', 'active', 'hold', 'frozen', 'importing'),
    model && heard(model.settings, 'accounts', 'providers', 'settings'),
    model?.approvals && heard(model.approvals, 'approvals'),
  ].filter(Boolean);
globalThis.every = (ms) => (look) => {
  const id = setInterval(look, ms);
  return () => clearInterval(id);
};
const changes = new Set();
globalThis.changed = (look) => {
  changes.add(look);
  return () => changes.delete(look);
};
const notify = async () => {
  for (const look of [...changes]) look();
};
const tracked = [];
globalThis.track = (connection, model) => {
  tracked.push(connection);
  globalThis.progress ??= () =>
    tracked.map((each) => {
      const value = each.transcript?.value;
      return [value?.entries?.length ?? 0, JSON.stringify(value?.docs ?? {}).length];
    });
  for (const source of agentSources(connection, model))
    typeof source === 'function' ? source(notify) : source.subscribe(notify);
  return connection;
};
globalThis.startTracked = async (options) => {
  const owner = await startAgent(options);
  const connect = owner.connect.bind(owner);
  owner.connect = async (...args) => track(await connect(...args));
  return owner;
};
const certified = async () => {
  const certificate = await RTCPeerConnection.generateCertificate({
    name: 'ECDSA',
    namedCurve: 'P-256',
  });
  const peer = new RTCPeerConnection({ certificates: [certificate] });
  await peer.getStats();
  return peer;
};
const opened = (channel) =>
  channel.readyState === 'open'
    ? null
    : new Promise((resolve) => channel.addEventListener('open', resolve, { once: true }));
globalThis.loopback = async () => {
  const [a, b] = await Promise.all([certified(), certified()]);
  a.onicecandidate = ({ candidate }) => candidate && b.addIceCandidate(candidate);
  b.onicecandidate = ({ candidate }) => candidate && a.addIceCandidate(candidate);
  const near = a.createDataChannel('pi', { ordered: true });
  const arriving = new Promise((resolve) => {
    b.ondatachannel = ({ channel }) => resolve(channel);
  });
  await a.setLocalDescription();
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription();
  await a.setRemoteDescription(b.localDescription);
  const far = await arriving;
  await Promise.all([opened(near), opened(far)]);
  return { near, far, peers: [a, b] };
};
globalThis.activity = (connection) => () => {
  const value = connection.transcript.value;
  return [value?.entries.length ?? 0, JSON.stringify(value?.docs ?? {}).length];
};
globalThis.press = async (node) => {
  const root = node.closest?.('dialog') ?? node;
  await new Promise((resolve) => {
    let last = performance.now();
    const bump = () => {
      last = performance.now();
    };
    const moves = new ResizeObserver(bump);
    moves.observe(root);
    for (const child of root.querySelectorAll('*')) moves.observe(child);
    bump();
    const tick = () => {
      if (performance.now() - last >= 550) {
        moves.disconnect();
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  for (const type of ['pointerdown', 'pointerup'])
    node.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true }));
  node.click();
};
