/**
 * Shared, content-addressed store of bundled npm dependencies.
 *
 * A dependency is requested by package, version and subpath. The first request
 * for it anywhere resolves the version to an exact one, asks the build source
 * for one self-contained ES module, and stores that module under the SHA-256
 * of its text. Every later request, from any project and any server, reads the
 * stored module: it is built once and from then on only downloaded.
 *
 * Storage is durable and write-once. Nothing in it expires, and every write is
 * create-if-absent, so when two servers build the same dependency at the same
 * moment the first write wins and the other server adopts the stored module
 * instead of its own. A module is never rebuilt to check a stored one.
 *
 * Keys:
 *
 *   resolve:<sha256(name@requested)>            -> exact version
 *   index:<builder>:<sha256(exact request)>     -> { sha256, bytes, ... }
 *   blob:<sha256(module text)>                  -> module text
 *
 * `builder` names the rules a module was built under, so servers running
 * different rules never share a module. A resolved version does not depend on
 * those rules, so every server reads the same one.
 *
 * The index record names the hash of its module. Every load recomputes the
 * hash of the text it is about to hand out and fails on a mismatch.
 *
 * Each server keeps a local copy of what it has loaded, so an outage of the
 * shared backend affects only dependencies that server has not loaded yet.
 *
 * The types here carry strings only, so the store does not depend on the
 * runtime that hosts it.
 *
 * @module transforms/dependency-store/store
 */

import { defineError, VeryfrontError } from "#veryfront/errors/types.ts";

/** What a build imports: a package, the version it asked for, and a subpath. */
export interface DependencyRequest {
  readonly name: string;
  /** An exact version, a range or tag, or null for the package's default. */
  readonly version: string | null;
  /** Empty, or a package subpath with its leading slash. */
  readonly subpath: string;
  /** Extra build parameters as a canonical query string, without `?`. */
  readonly query: string;
}

/** One stored module. */
export interface DependencyEntry {
  readonly name: string;
  /** The exact version the request resolved to. */
  readonly version: string;
  readonly subpath: string;
  readonly query: string;
  /** Lowercase hex SHA-256 of `code`: the storage key and the integrity hash. */
  readonly sha256: string;
  readonly bytes: number;
  /** One ES module. Its only imports are `node:` built-ins and bare peers. */
  readonly code: string;
}

/**
 * Durable, write-once string storage. An implementation must keep a value
 * until it is deleted by an operator, never expire it, and make
 * `putIfAbsent` atomic across every server that shares it.
 */
export interface DependencyStoreBackend {
  /** The stored value, or null when the key was never written. */
  get(key: string): Promise<string | null>;
  /** Store `value` unless the key already has one. Returns the value now stored. */
  putIfAbsent(key: string, value: string): Promise<string>;
}

/** Where a dependency comes from the first time it is used. */
export interface DependencySource {
  /**
   * Names the rules `build` follows. Change it whenever a build of the same
   * request could produce a different module.
   */
  readonly builderVersion: string;
  /** The exact version a range, tag or default currently selects. */
  resolveVersion(request: DependencyRequest): Promise<string>;
  /** One self-contained ES module for an exact version. */
  build(request: DependencyRequest & { readonly version: string }): Promise<string>;
}

export interface DependencyStoreOptions {
  /** This server's own copy. */
  readonly local: DependencyStoreBackend;
  /**
   * Storage every server shares. Without one the local copy is the store, and
   * servers that do not share it build and resolve independently.
   */
  readonly shared?: DependencyStoreBackend;
  readonly source: DependencySource;
  /** Largest module the store accepts. */
  readonly maxEntryBytes: number;
  readonly hash: (text: string) => Promise<string>;
  /**
   * Refuse a range, tag or default version. For a server whose storage is not
   * shared: each server would otherwise record its own answer for a range.
   */
  readonly exactVersionsOnly?: boolean;
  /** Dependencies this server builds at once. The rest wait their turn. */
  readonly maxConcurrentBuilds?: number;
  /** Resolved ranges and tags held in memory. The store keeps every one. */
  readonly maxHeldVersions?: number;
  /** Told when a verified module or version could not be copied locally. */
  readonly onWarning?: (message: string) => void;
}

/** A stored module does not match the hash recorded for it. */
export const DEPENDENCY_INTEGRITY_ERROR = defineError({
  slug: "dependency-integrity-mismatch",
  category: "MODULE",
  status: 500,
  title: "A stored dependency does not match its recorded hash",
  suggestion: "The stored module was changed after it was written. Remove it from the store.",
});

/** A dependency is not stored and its build source could not provide it. */
export const DEPENDENCY_UNAVAILABLE_ERROR = defineError({
  slug: "dependency-unavailable",
  category: "MODULE",
  status: 503,
  title: "A dependency is not in the store and could not be built",
  suggestion: "Check the package name and version, then build again.",
});

export function dependencyIntegrityError(message: string): VeryfrontError {
  return DEPENDENCY_INTEGRITY_ERROR.create({ message });
}

export function dependencyUnavailableError(message: string): VeryfrontError {
  return DEPENDENCY_UNAVAILABLE_ERROR.create({ message });
}

export function isDependencyIntegrityError(error: unknown): error is VeryfrontError {
  return error instanceof VeryfrontError && error.slug === DEPENDENCY_INTEGRITY_ERROR.slug;
}

export function isDependencyUnavailableError(error: unknown): error is VeryfrontError {
  return error instanceof VeryfrontError && error.slug === DEPENDENCY_UNAVAILABLE_ERROR.slug;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BUILDER_VERSION = /^[a-z0-9.-]+$/;
/** Verified modules held in memory, so a warm build reads no storage. */
const MAX_MEMORY_BYTES = 64 * 1024 * 1024;

const DEFAULT_CONCURRENT_BUILDS = 4;
const DEFAULT_HELD_VERSIONS = 4096;

/** Runs at most `limit` of the tasks given to it at once, in the order given. */
export function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Limit must be at least 1");
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await task();
    } finally {
      // A waiting task takes this turn over, so `running` stays as it is.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

type IndexRecord = Omit<DependencyEntry, "code">;
type ExactRequest = DependencyRequest & { readonly version: string };

export function isExactVersion(version: string | null): version is string {
  return version !== null && EXACT_VERSION.test(version);
}

export function describeDependency(request: DependencyRequest): string {
  const version = request.version ? `@${request.version}` : "";
  return `${request.name}${version}${request.subpath}`;
}

function parseIndexRecord(raw: string): IndexRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<IndexRecord> | null;
    if (
      value === null || typeof value !== "object" ||
      typeof value.name !== "string" || typeof value.version !== "string" ||
      typeof value.subpath !== "string" || typeof value.query !== "string" ||
      typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256) ||
      typeof value.bytes !== "number"
    ) {
      return null;
    }
    return value as IndexRecord;
  } catch {
    return null;
  }
}

export class DependencyStore {
  readonly #options: DependencyStoreOptions;
  readonly #memory = new Map<string, DependencyEntry>();
  readonly #versions = new Map<string, string>();
  readonly #loading = new Map<string, Promise<DependencyEntry>>();
  readonly #resolving = new Map<string, Promise<string>>();
  #memoryBytes = 0;
  readonly #limitBuild: <T>(task: () => Promise<T>) => Promise<T>;

  constructor(options: DependencyStoreOptions) {
    if (!BUILDER_VERSION.test(options.source.builderVersion)) {
      throw new TypeError("Dependency builder version must match [a-z0-9.-]+");
    }
    this.#options = options;
    this.#limitBuild = createLimiter(options.maxConcurrentBuilds ?? DEFAULT_CONCURRENT_BUILDS);
  }

  /**
   * The stored module for a request, building and storing it on first use.
   * Rejects with `dependency-integrity-mismatch` when the stored module does
   * not match its recorded hash, and with `dependency-unavailable`
   * when it is not stored and cannot be built.
   */
  async load(request: DependencyRequest): Promise<DependencyEntry> {
    const exact = { ...request, version: await this.#resolveVersion(request) };
    const identity = [exact.name, exact.version, exact.subpath, exact.query].join("\0");
    const indexKey = `index:${this.#options.source.builderVersion}:${await this.#options.hash(
      identity,
    )}`;

    const held = this.#memory.get(indexKey);
    if (held) {
      await this.#verify(held, held.code);
      return held;
    }

    let loading = this.#loading.get(indexKey);
    if (!loading) {
      loading = this.#loadStored(indexKey, exact).finally(() => this.#loading.delete(indexKey));
      this.#loading.set(indexKey, loading);
    }
    return await loading;
  }

  async #loadStored(indexKey: string, request: ExactRequest): Promise<DependencyEntry> {
    const { local, shared } = this.#options;
    const entry = await this.#read(local, indexKey, request) ??
      (shared ? await this.#read(shared, indexKey, request) : null) ??
      await this.#build(indexKey, request);
    if (shared) await this.#copyLocally(indexKey, entry);
    this.#remember(indexKey, entry);
    return entry;
  }

  /** The verified module a backend holds for a record, or null when it has no record. */
  async #read(
    backend: DependencyStoreBackend,
    indexKey: string,
    request: ExactRequest,
  ): Promise<DependencyEntry | null> {
    const raw = await backend.get(indexKey);
    return raw === null ? null : await this.#entryOf(backend, raw, request);
  }

  async #entryOf(
    backend: DependencyStoreBackend,
    rawRecord: string,
    request: ExactRequest,
  ): Promise<DependencyEntry> {
    const record = parseIndexRecord(rawRecord);
    if (record === null) {
      throw dependencyIntegrityError(
        `Dependency store record for ${describeDependency(request)} is malformed`,
      );
    }
    const code = await backend.get(`blob:${record.sha256}`);
    if (code === null) {
      throw dependencyIntegrityError(
        `Dependency store record for ${describeDependency(request)} names a module ` +
          `that is not stored: sha256-${record.sha256}`,
      );
    }
    await this.#verify(record, code);
    return { ...record, code };
  }

  /**
   * Build a dependency and offer it to the store. Another server may have
   * stored its own build in the meantime; the stored one is the dependency
   * from then on, and this build is dropped. The two are not compared: the
   * build source does not promise identical output for identical input.
   */
  async #build(indexKey: string, request: ExactRequest): Promise<DependencyEntry> {
    const code = await this.#limitBuild(() => this.#options.source.build(request));
    const bytes = new TextEncoder().encode(code).byteLength;
    if (bytes > this.#options.maxEntryBytes) {
      throw dependencyUnavailableError(
        `Dependency ${describeDependency(request)} is ${bytes} bytes bundled, over the ` +
          `${this.#options.maxEntryBytes}-byte limit for one dependency`,
      );
    }
    const record: IndexRecord = {
      name: request.name,
      version: request.version,
      subpath: request.subpath,
      query: request.query,
      sha256: await this.#options.hash(code),
      bytes,
    };
    const backend = this.#options.shared ?? this.#options.local;
    // The module first: a record must never name a module that was not written.
    await backend.putIfAbsent(`blob:${record.sha256}`, code);
    const stored = await backend.putIfAbsent(indexKey, JSON.stringify(record));
    return await this.#entryOf(backend, stored, request);
  }

  /** Whether this store settles the request's version, rather than refusing it as inexact. */
  acceptsVersion(version: string | null): boolean {
    return !this.#options.exactVersionsOnly || isExactVersion(version);
  }

  async #resolveVersion(request: DependencyRequest): Promise<string> {
    if (isExactVersion(request.version)) return request.version;

    if (this.#options.exactVersionsOnly) {
      throw dependencyUnavailableError(
        `Dependency ${
          describeDependency(request)
        } needs an exact version, such as ${request.name}@1.2.3: this server has no shared ` +
          "dependency store to record which version it resolves to",
      );
    }

    const requested = `${request.name}\0${request.version ?? ""}`;
    const key = `resolve:${await this.#options.hash(requested)}`;
    const held = this.#versions.get(key);
    if (held) return held;

    let resolving = this.#resolving.get(key);
    if (!resolving) {
      resolving = this.#resolveStored(key, request).finally(() => this.#resolving.delete(key));
      this.#resolving.set(key, resolving);
    }
    return await resolving;
  }

  /**
   * The version every server uses for a range, tag or default: the first one
   * recorded. The local copy is only ever a copy of that record.
   */
  async #resolveStored(key: string, request: DependencyRequest): Promise<string> {
    const { local, shared, source } = this.#options;
    let version = await local.get(key);
    if (version === null) {
      version = shared ? await shared.get(key) : null;
      if (version === null) {
        const resolved = await source.resolveVersion(request);
        if (!isExactVersion(resolved)) {
          throw dependencyUnavailableError(
            `Dependency ${describeDependency(request)} did not resolve to an exact version`,
          );
        }
        version = await (shared ?? local).putIfAbsent(key, resolved);
      }
      if (shared) {
        const recorded = version;
        await this.#warnOnFailure(request, () => local.putIfAbsent(key, recorded));
      }
    }
    if (!isExactVersion(version)) {
      throw dependencyIntegrityError(
        `Dependency store version record for ${describeDependency(request)} is malformed`,
      );
    }
    this.#versions.set(key, version);
    const limit = this.#options.maxHeldVersions ?? DEFAULT_HELD_VERSIONS;
    for (const oldest of this.#versions.keys()) {
      if (this.#versions.size <= limit) break;
      this.#versions.delete(oldest);
    }
    return version;
  }

  async #verify(record: IndexRecord, code: string): Promise<void> {
    const actual = await this.#options.hash(code);
    if (actual === record.sha256) return;
    throw dependencyIntegrityError(
      `Dependency ${describeDependency(record)} failed its integrity check: ` +
        `expected sha256-${record.sha256}, got sha256-${actual}`,
    );
  }

  /** Keep this server's copy of a verified module from the shared backend. */
  async #copyLocally(indexKey: string, entry: DependencyEntry): Promise<void> {
    const { code, ...record } = entry;
    await this.#warnOnFailure(entry, async () => {
      await this.#options.local.putIfAbsent(`blob:${entry.sha256}`, code);
      await this.#options.local.putIfAbsent(indexKey, JSON.stringify(record));
    });
  }

  /** A failed local copy does not fail the build that holds the verified value. */
  async #warnOnFailure(request: DependencyRequest, write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.#options.onWarning?.(
        `Dependency ${describeDependency(request)} was not copied to local storage: ${
          error instanceof Error ? error.name : typeof error
        }`,
      );
    }
  }

  #remember(indexKey: string, entry: DependencyEntry): void {
    this.#memory.set(indexKey, entry);
    this.#memoryBytes += entry.bytes;
    for (const [key, oldest] of this.#memory) {
      if (this.#memoryBytes <= MAX_MEMORY_BYTES || key === indexKey) break;
      this.#memory.delete(key);
      this.#memoryBytes -= oldest.bytes;
    }
  }
}
