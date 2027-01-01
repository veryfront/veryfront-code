/** Adds up the time of waits. Those at the same time count once. */
export class WaitTime {
  #endedMs = 0;
  #waiting = 0;
  #waitingSince = 0;

  async during<T>(wait: () => Promise<T>): Promise<T> {
    if (this.#waiting++ === 0) this.#waitingSince = Date.now();
    try {
      return await wait();
    } finally {
      if (--this.#waiting === 0) this.#endedMs += Date.now() - this.#waitingSince;
    }
  }

  get ms(): number {
    return this.#endedMs + (this.#waiting > 0 ? Date.now() - this.#waitingSince : 0);
  }
}

/** Starts a clock that leaves out the waits, and returns how to read it in whole milliseconds. */
export function startWorkClock(waits?: WaitTime): () => number {
  const startedAt = Date.now();
  const waitedBefore = waits?.ms ?? 0;
  return () => Math.max(0, Date.now() - startedAt - ((waits?.ms ?? 0) - waitedBefore));
}
