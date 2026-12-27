export type Step = 'notes' | 'modes' | 'copy';

export type Took = { total: number; steps: Partial<Record<Step, number>>; files?: number };

export type Watch = {
  step(name?: Step): void;
  files(count: number): void;
  took(): Took;
};

export function stopwatch(now = () => performance.now()): Watch {
  const begun = now();
  const steps: Took['steps'] = {};
  let count: number | undefined;
  let current: Step | undefined;
  let since = begun;
  const step = (name?: Step) => {
    const at = now();
    if (current) steps[current] = (steps[current] ?? 0) + at - since;
    [current, since] = [name, at];
  };
  return {
    step,
    files(found) {
      count = found;
    },
    took() {
      step(current);
      const whole = Object.entries(steps).map(([name, ms]) => [name, Math.round(ms)]);
      return {
        total: Math.round(since - begun),
        steps: Object.fromEntries(whole),
        ...(count === undefined ? {} : { files: count }),
      };
    },
  };
}

const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1);

export function tookText({ total, steps, files }: Took): string {
  const known = Object.entries(steps);
  const other = known.reduce((left, [, ms]) => left - ms, total);
  const all = [...known, ['other', other] as const].map(([name, ms]) => `${name} ${seconds(ms)}`);
  const notes = files === undefined ? '' : ` (${files} ${files === 1 ? 'note' : 'notes'})`;
  return `start ${seconds(total)} s: ${all.join(', ')}${notes}`;
}
