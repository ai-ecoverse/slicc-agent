import type { Context } from '@earendil-works/chord/context';
import type { KernelFs } from '../kernel/client.ts';
import type { Entry, Link } from './checking.ts';
import { absent } from './compare.ts';

export type Approved = Entry & { secret?: true };

export type Plan = { files: Approved[]; links: Link[] };

export interface Rooted {
  fs: Pick<KernelFs, 'readText' | 'writeFile' | 'rename'>;
  run(script: string, context: Context): Promise<unknown>;
}

export const COPIES_DIR = '/var/lib/slicc/agent/copies';

const planIn = (text: string): Plan | null => {
  try {
    const { v, files, links } = JSON.parse(text) as Partial<Plan & { v: unknown }>;
    return v === 1 && Array.isArray(files) && Array.isArray(links) ? { files, links } : null;
  } catch {
    return null;
  }
};

export function planStore({ fs, run }: Rooted) {
  const known = new Map<string, Plan>();
  const at = (id: string) => `${COPIES_DIR}/${id}.json`;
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
  };
}

export type Plans = ReturnType<typeof planStore>;
