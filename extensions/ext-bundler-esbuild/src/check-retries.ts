/** Bounded cooldowns for checks that ended without a compiler result. */
export class CheckRetries {
  readonly #failures = new Map<string, number>();
  readonly #now: () => number;
  static readonly cooldown = 5 * 60_000;
  static readonly capacity = 256;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  has(key: string): boolean {
    const failed = this.#failures.get(key);
    if (failed === undefined) return false;
    if (this.#now() - failed >= CheckRetries.cooldown) {
      this.#failures.delete(key);
      return false;
    }
    return true;
  }

  record(key: string): void {
    // Replacing a key refreshes its insertion order, without retaining source text.
    this.#failures.delete(key);
    this.#failures.set(key, this.#now());
    if (this.#failures.size > CheckRetries.capacity) {
      this.#failures.delete(this.#failures.keys().next().value!);
    }
  }
}
