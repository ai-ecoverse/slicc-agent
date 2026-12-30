import type { Storage } from '@earendil-works/pi-durable';
import { hasDamage } from './unopened.ts';

type Method = (...args: unknown[]) => unknown;

export function healing(storage: Storage, repair: () => Promise<boolean>): Storage {
  let repaired: Promise<boolean> | undefined;
  const sound = () => {
    repaired ??= repair().catch(() => false);
    return repaired;
  };
  return new Proxy(storage, {
    get(target, key) {
      const method: unknown = Reflect.get(target, key, target);
      if (typeof method !== 'function') return method;
      const call = (args: unknown[]) => (method as Method).apply(target, args);
      if (key === 'close') return (...args: unknown[]) => call(args);
      return async (...args: unknown[]) => {
        try {
          return await call(args);
        } catch (error) {
          if (!hasDamage(error) || !(await sound())) throw error;
          return call(args);
        }
      };
    },
  });
}
