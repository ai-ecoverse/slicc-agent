import type { Context } from '@earendil-works/chord/context';
import type { KernelFs } from '../kernel/client.ts';
import type { Entry, Link } from './checking.ts';
import { absent } from './compare.ts';

export type Approved = Entry & { secret?: true; seen?: string | null; gone?: true };

export type Beside = { path: string; sha: string };

export type Plan = { files: Approved[]; links: Link[]; gone?: string[]; beside?: Beside[] };

export const nextOf = (id: string): string => `${id}.next`;

export interface Rooted {
  fs: Pick<KernelFs, 'readText' | 'writeFile' | 'rename' | 'mkdir' | 'readdir' | 'lstat' | 'rm'>;
  run(script: string, context: Context): Promise<unknown>;
}

export const COPIES_DIR = '/var/lib/slicc/agent/copies';

export const storeOf = (id: string): string => `${COPIES_DIR}/${id}`;

export const takenOf = (id: string): string => `${storeOf(id)}.taken`;

const planIn = (text: string): Plan | null => {
  try {
    const { v, ...plan } = JSON.parse(text) as Plan & { v: unknown };
    return v === 1 && Array.isArray(plan.files) && Array.isArray(plan.links) ? plan : null;
  } catch {
    return null;
  }
};

export function planStore({ fs, run }: Rooted) {
  const known = new Map<string, Plan>();
  const at = (id: string) => `${storeOf(id)}.json`;
  return {
    async write(id: string, plan: Plan, context: Context): Promise<void> {
      await run(`umask 077; mkdir -p -- ${COPIES_DIR} && chmod 700 -- ${COPIES_DIR}`, context);
      const made = `${COPIES_DIR}/.${id}`;
      await fs.writeFile(made, JSON.stringify({ v: 1, ...plan }));
      await fs.rename(made, at(id));
      known.set(id, plan);
    },
    async read(id: string): Promise<Plan | null> {
      const text = known.has(id)
        ? undefined
        : await fs.readText(at(id)).catch((error: unknown) => absent(error, ''));
      const plan = text === undefined ? known.get(id) : planIn(text);
      if (plan) known.set(id, plan);
      return plan ?? null;
    },
    async forget(id: string, context: Context): Promise<void> {
      await run(`rm -rf -- ${storeOf(id)} ${takenOf(id)} ${at(id)} ${at(nextOf(id))}`, context);
      known.delete(id);
      known.delete(nextOf(id));
    },
  };
}

export type Plans = ReturnType<typeof planStore>;
