/** Stops the clock without stopping the timers a database driver needs. */
export const stopClock = (now: number | string | Date) =>
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      'nextTick',
      'setImmediate',
      'setInterval',
      'setTimeout',
      'clearInterval',
      'clearTimeout',
    ],
  });

/**
 * Fails when `work` takes longer than `ms`, so that a test can let go of the
 * lock `work` may be waiting for.
 */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Not done in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ends each pause between two attempts at once, and lists their lengths. The
 * range leaves out the far longer timeouts of requests and connections.
 */
export function skipPauses(): number[] {
  const pauses: number[] = [];
  const { setTimeout } = globalThis;
  jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms = 0,
    ...args: unknown[]
  ) => {
    const isPause = ms >= 500 && ms <= 5_000;
    if (isPause) pauses.push(ms);
    return setTimeout(run, isPause ? 0 : ms, ...(args as []));
  }) as typeof setTimeout);
  return pauses;
}
