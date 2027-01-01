/**
 * Finished builds of page render modules.
 *
 * Builds that are kept for later visits share the room with those that visitors wait for. They
 * are the first to go when it gets tight, and one made in spare time takes only what is free or
 * held by the same project.
 *
 * @module routing/api/module-loader/page-build-store
 */

import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";

interface PageBuildStoreOptions {
  maxEntries: number;
  maxSizeBytes: number;
  ttlMs: number;
  /** How long a lasting build is kept. */
  lastingMs: number;
  /** Names the project of a key. */
  projectOf: (key: string) => string;
}

interface Kept<V> {
  readonly value: V;
  readonly lasting: boolean;
  /** Counts up with each use. */
  used: number;
}

/** Text in memory takes up to two bytes per code unit. */
const sizeOf = ({ length }: { readonly length: number }) => length * 2;

export class PageBuildStore<V extends { readonly length: number }> {
  readonly #builds: LRUCache<string, Kept<V>>;
  #uses = 0;

  constructor(private readonly options: PageBuildStoreOptions) {
    const { maxEntries, maxSizeBytes, ttlMs } = options;
    this.#builds = new LRUCache<string, Kept<V>>({
      maxEntries,
      maxSizeBytes,
      ttlMs,
      estimateSizeOf: ({ value }) => sizeOf(value),
    });
  }

  get size(): number {
    return this.#builds.size;
  }

  get(key: string): V | undefined {
    const kept = this.#builds.get(key);
    if (kept) kept.used = ++this.#uses;
    return kept?.value;
  }

  /** `lasting` builds stay longer. Nobody waits for a `spare` one, so it can be left out. */
  set(key: string, value: V, { lasting = false, spare = false } = {}): void {
    if (!this.#makeRoom(key, sizeOf(value), spare)) return;
    const kept = { value, lasting, used: ++this.#uses };
    this.#builds.set(key, kept, lasting ? this.options.lastingMs : undefined);
  }

  keys(): IterableIterator<string> {
    return this.#builds.keys();
  }

  delete(key: string): boolean {
    return this.#builds.delete(key);
  }

  clear(): void {
    this.#builds.clear();
  }

  /** Drop the lasting builds that were not used for longest until `size` fits. */
  #makeRoom(key: string, size: number, spare: boolean): boolean {
    const { maxEntries, maxSizeBytes, projectOf } = this.options;
    // What has expired takes room until it is removed.
    this.#builds.cleanup();
    const others = [...this.#builds.entries()].filter(([other]) => other !== key);
    let count = others.length + 1;
    let bytes = others.reduce((sum, [, { value }]) => sum + sizeOf(value), size);
    const fits = () => count <= maxEntries && bytes <= maxSizeBytes;
    if (fits()) return true;

    const project = projectOf(key);
    const drop: string[] = [];
    const droppable = others
      .filter(([other, { lasting }]) => lasting && (!spare || projectOf(other) === project))
      .sort(([, a], [, b]) => a.used - b.used);
    for (const [other, { value }] of droppable) {
      drop.push(other);
      count--;
      bytes -= sizeOf(value);
      if (fits()) break;
    }
    // The cache itself makes the rest of the room for a build that a visitor waits for.
    if (spare && !fits()) return false;
    for (const other of drop) this.#builds.delete(other);
    return true;
  }
}
