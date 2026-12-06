export const STRICT_HEADER = 'x-slicc-strict';

type Outcome = 'checked' | 'refused';
type Seen = { checked: number; refused: number };

const KEPT = 1024;
const calls = new Map<string, Seen>();

export function strictCall() {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  calls.set(nonce, { checked: 0, refused: 0 });
  while (calls.size > KEPT) calls.delete(calls.keys().next().value as string);
  const passed = (): boolean => {
    const seen = calls.get(nonce);
    return seen !== undefined && seen.checked > 0 && seen.refused === 0;
  };
  return {
    headers: { [STRICT_HEADER]: nonce } as Record<string, string>,
    passed,
    async run<T>(work: () => Promise<T>): Promise<{ value: T; passed: boolean }> {
      try {
        const value = await work();
        return { value, passed: passed() };
      } finally {
        calls.delete(nonce);
      }
    },
  };
}

export const strictNonce = (value: string): string | null => (calls.has(value) ? value : null);

export function strictSeen(nonce: string, outcome: Outcome): void {
  const seen = calls.get(nonce);
  if (seen) seen[outcome] += 1;
}
