export interface KernelStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtime: Date | number;
  ctime?: Date | number;
  ino?: number;
  pathIno?: boolean;
  mode?: number;
  uid?: number;
  gid?: number;
  dev?: number;
}

export interface KernelFs {
  readFile(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  stat(path: string): Promise<KernelStat>;
  lstat(path: string): Promise<KernelStat>;
  readdir(path: string): Promise<string[]>;
  mkdir(path: string): Promise<void>;
  rm(path: string, options?: { force?: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  realpath(path: string): Promise<string>;
  readlink?(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  watch?(
    paths: readonly string[],
    options: { recursive: boolean },
    onChange: (change: { paths: string[] } | { overflow: true }) => void
  ): Promise<{ close(): unknown }>;
}

export interface KernelProcess {
  pid: number;
  pgid: number;
  exited: Promise<number>;
  signal(name?: string): unknown;
}

export interface SpawnOptions {
  cwd?: string;
  user?: string | number;
  env?: Record<string, string>;
  pgid?: number;
  tag?: string | readonly string[];
  stdin?: Uint8Array;
  onStdout?(bytes: Uint8Array): void;
  onStderr?(bytes: Uint8Array): void;
}

export interface TraceExit {
  type: 'exit';
  seq?: number;
  pid: number;
  status: number;
  signal?: string;
  utime?: number;
  stime?: number;
  at?: number;
}

export type TraceEvent =
  | {
      type: 'exec' | 'fork';
      seq: number;
      pid: number;
      ppid: number;
      pgid?: number;
      argv: readonly string[];
      exe?: string;
      at?: number;
      replaced?: boolean;
    }
  | TraceExit;

export interface TraceBatch {
  events: readonly TraceEvent[];
  dropped: number;
}

export interface SudoRunOptions {
  stdout?: string;
  stderr?: string;
  tag?: string | string[];
}

export interface SudoRunning {
  pid: number;
  pgid: number;
  ended: Promise<{ status: number; signal?: string }>;
}

export interface KernelClient {
  fs: KernelFs;
  protocol?: readonly number[];
  sudoRun?(request: object, options: SudoRunOptions): Promise<SudoRunning>;
  trace?(
    tag: string,
    onEvents: (batch: TraceBatch) => void | Promise<unknown>,
    options?: { limit?: number }
  ): Promise<{ close(): void }>;
  spawn(argv: readonly string[], options: SpawnOptions): Promise<KernelProcess>;
  kill?(pid: number, signal?: string): Promise<void>;
  ps?(): Promise<
    readonly {
      pid: number;
      ppid?: number;
      pgid?: number;
      sid?: number;
      state?: string;
      argv?: readonly string[];
      uid?: number;
      tag?: string;
      tags?: readonly string[];
    }[]
  >;
  mounts?(): Promise<readonly { type: string; source: string; target: string; state?: string }[]>;
  loopbackFetch?(
    request: Request,
    options: { port: number; signal?: AbortSignal }
  ): Promise<Response>;
}
