import type { ExecutionEnv } from '@earendil-works/pi-durable/env';

export function replaced(env: ExecutionEnv, methods: Partial<ExecutionEnv>): ExecutionEnv {
  return new Proxy(env, {
    get(target, key) {
      const own = Reflect.get(methods, key);
      if (own) return own;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export const withExec = (env: ExecutionEnv, exec: ExecutionEnv['exec']): ExecutionEnv =>
  replaced(env, { exec });
