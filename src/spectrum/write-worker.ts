import { opfsDirectory } from '../opfs-pool.ts';
import { openSync, type SyncFile, writeAll } from '../opfs-sync.ts';
import type { WriteAnswer, WriteJob } from './write-file.ts';

const CHUNK = 4 * 1024 * 1024;

const page = self as unknown as {
  onmessage: (event: MessageEvent<WriteJob>) => void;
  postMessage(answer: WriteAnswer): void;
};

async function open({ path, name }: WriteJob): Promise<SyncFile | undefined> {
  const dir = await opfsDirectory(await navigator.storage.getDirectory(), path);
  return dir && openSync(await dir.getFileHandle(name, { create: true }));
}

async function write(job: WriteJob): Promise<WriteAnswer> {
  const file = await open(job).catch(() => undefined);
  if (!file) return { unable: true };
  try {
    for (let at = 0; at < job.body.size; at += CHUNK)
      writeAll(file, new Uint8Array(await job.body.slice(at, at + CHUNK).arrayBuffer()), at);
    return { written: true };
  } catch (error) {
    const { name, message } = error as Error;
    return { failed: { name, message } };
  } finally {
    file.close();
  }
}

page.onmessage = ({ data }) => void write(data).then((answer) => page.postMessage(answer));
page.postMessage({ ready: true });
