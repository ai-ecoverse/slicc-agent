export interface WriteJob {
  path: string;
  name: string;
  body: Blob;
}

export type WriteAnswer =
  | { ready: true }
  | { unable: true }
  | { written: true }
  | { failed: { name: string; message: string } };

export interface WriteWorker {
  start(): Worker;
  patience: number;
}

export const OWN_WORKER: WriteWorker = {
  start: () =>
    new Worker(new URL('./write-worker.js', import.meta.url), {
      type: 'module',
      name: 'slicc-agent-write',
    }),
  patience: 10_000,
};

function started(start: () => Worker): Worker | undefined {
  try {
    return start();
  } catch {
    return undefined;
  }
}

function writtenBy(worker: Worker, job: WriteJob, patience: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), patience);
    worker.onerror = (event) => {
      event.preventDefault();
      clearTimeout(timer);
      resolve(false);
    };
    worker.onmessage = ({ data }: MessageEvent<WriteAnswer>) => {
      clearTimeout(timer);
      if ('ready' in data) worker.postMessage(job);
      else if ('failed' in data) reject(new DOMException(data.failed.message, data.failed.name));
      else resolve('written' in data);
    };
  }).finally(() => worker.terminate());
}

export async function writeFile(
  dir: FileSystemDirectoryHandle,
  job: WriteJob,
  { start, patience }: WriteWorker = OWN_WORKER
): Promise<void> {
  try {
    const worker = started(start);
    if (worker && (await writtenBy(worker, job, patience))) return;
    const file = await dir.getFileHandle(job.name, { create: true });
    await job.body.stream().pipeTo(await file.createWritable());
  } catch (error) {
    await dir.removeEntry(job.name).catch(() => undefined);
    throw error;
  }
}
