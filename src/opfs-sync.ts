export interface SyncFile {
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

interface SyncAccessible {
  createSyncAccessHandle(): Promise<SyncFile>;
}

const FULL =
  'The operation failed because it would cause the application to exceed its storage quota.';

export function openSync(file: FileSystemFileHandle): Promise<SyncFile> {
  return (file as unknown as SyncAccessible).createSyncAccessHandle();
}

const full = () => new DOMException(FULL, 'QuotaExceededError');

export function writeAll(file: SyncFile, bytes: Uint8Array, start: number): void {
  for (let done = 0; done < bytes.length; ) {
    let wrote: number;
    try {
      wrote = file.write(bytes.subarray(done), { at: start + done });
    } catch (error) {
      throw (error as Error).name === 'QuotaExceededError' ? full() : error;
    }
    if (!(wrote > 0)) throw full();
    done += wrote;
  }
}
