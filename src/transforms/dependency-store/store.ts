/**
 * Shared, content-addressed store of bundled npm dependencies.
 *
 * A dependency is requested by package, version and subpath. The first request
 * for it resolves the version to an exact one, asks the build source for one
 * self-contained ES module, and stores that module under the SHA-256 of its
 * text. Every later request, from any project and any server sharing the
 * backend, reads the stored module and never reaches the build source.
 *
 * Layout in the backend (all keys under one versioned prefix):
 *
 *   resolve:<sha256(name@requested)>  -> { version }             a range or tag
 *   index:<sha256(exact request)>     -> { sha256, bytes, ... }  the entry
 *   blob:<sha256(module text)>        -> module text
 *
 * The index record names the hash of its module. Every load recomputes the
 * hash of the text it is about to hand out and fails on a mismatch; it does
 * not fall back to the build source, because a differing module is exactly
 * what the recorded hash exists to refuse.
 *
 * The types here carry strings only, so the store does not depend on the
 * runtime that hosts it.
 *
 * @module transforms/dependency-store/store
 */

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

/** String storage shared by every server. A missing key reads as null. */
export interface DependencyStoreBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
}

/** Where a dependency comes from the first time it is used. */
export interface DependencySource {
  /** The exact version a range, tag or default currently selects. */
  resolveVersion(request: DependencyRequest): Promise<string>;
  /** One self-contained ES module for an exact version. */
  build(request: DependencyRequest & { readonly version: string }): Promise<string>;
}

export interface DependencyStoreOptions {
  /** Null when the server has no shared backend; the store is then per process. */
  readonly backend: () => Promise<DependencyStoreBackend | null>;
  readonly source: DependencySource;
  /** Largest module the store accepts. */
  readonly maxEntryBytes: number;
  /** How long a stored module and its record live without being used. */
  readonly entryTtlSeconds?: number;
  /** How long a range or tag keeps the exact version it first resolved to. */
  readonly resolutionTtlSeconds?: number;
  readonly hash: (text: string) => Promise<string>;
  /** Told when a verified module could not be written to the backend. */
  readonly onWarning?: (message: string) => void;
  readonly now?: () => number;
}

/** A stored module does not match the hash recorded for it. */
export class DependencyIntegrityError extends Error {
  override name = "DependencyIntegrityError";
}

/** A dependency is not stored and its build source could not provide it. */
export class DependencyUnavailableError extends Error {
  override name = "DependencyUnavailableError";
}

const KEY_PREFIX = "v1";
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Process-local copies, so a warm build does no backend read per import. */
const MAX_LOCAL_BYTES = 64 * 1024 * 1024;

interface IndexRecord {
  readonly name: string;
  readonly version: string;
  readonly subpath: string;
  readonly query: string;
  readonly sha256: string;
  readonly bytes: number;
}

export function isExactVersion(version: string | null): version is string {
  return version !== null && EXACT_VERSION.test(version);
}

export function describeDependency(request: DependencyRequest): string {
  return `${request.name}${request.version ? `@${request.version}` : ""}${request.subpath}`;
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
  readonly #local = new Map<string, DependencyEntry>();
  readonly #refreshedAt = new Map<string, number>();
  readonly #loading = new Map<string, Promise<DependencyEntry>>();
  readonly #resolving = new Map<string, Promise<string>>();
  #localBytes = 0;

  constructor(options: DependencyStoreOptions) {
    this.#options = options;
  }

  /**
   * The stored module for a request, building and storing it on first use.
   * Rejects with {@link DependencyIntegrityError} when the stored module does
   * not match its recorded hash, and with {@link DependencyUnavailableError}
   * when it is not stored and cannot be built.
   */
  async load(request: DependencyRequest): Promise<DependencyEntry> {
    const version = await this.#resolveVersion(request);
    const exact = { ...request, version };
    const indexKey = await this.#key(
      "index",
      [exact.name, exact.version, exact.subpath, exact.query].join("\0"),
    );

    const local = this.#local.get(indexKey);
    if (local) {
      await this.#verify(local, local.code);
      // Keep a module in use alive in the shared backend.
      await this.#refresh(indexKey, local);
      return local;
    }

    let loading = this.#loading.get(indexKey);
    if (!loading) {
      loading = this.#loadShared(indexKey, exact).finally(() => this.#loading.delete(indexKey));
      this.#loading.set(indexKey, loading);
    }
    return await loading;
  }

  async #loadShared(
    indexKey: string,
    request: DependencyRequest & { readonly version: string },
  ): Promise<DependencyEntry> {
    const backend = await this.#options.backend();
    const rawRecord = backend ? await backend.get(indexKey) : null;
    if (rawRecord !== null && backend) {
      const record = parseIndexRecord(rawRecord);
      if (record === null) {
        throw new DependencyIntegrityError(
          `Dependency store record for ${describeDependency(request)} is malformed`,
        );
      }
      const code = await backend.get(`${KEY_PREFIX}:blob:${record.sha256}`);
      // A record whose module has expired is a miss: nothing is left to check
      // the rebuilt module against, and the record is rewritten with it.
      if (code !== null) {
        const entry: DependencyEntry = { ...record, code };
        await this.#verify(entry, code);
        this.#remember(indexKey, entry);
        return entry;
      }
    }

    const code = await this.#options.source.build(request);
    const bytes = new TextEncoder().encode(code).byteLength;
    if (bytes > this.#options.maxEntryBytes) {
      throw new DependencyUnavailableError(
        `Dependency ${describeDependency(request)} is ${bytes} bytes bundled, over the ` +
          `${this.#options.maxEntryBytes}-byte limit for one dependency`,
      );
    }
    const entry: DependencyEntry = {
      name: request.name,
      version: request.version,
      subpath: request.subpath,
      query: request.query,
      sha256: await this.#options.hash(code),
      bytes,
      code,
    };
    await this.#write(indexKey, entry);
    this.#remember(indexKey, entry);
    return entry;
  }

  async #resolveVersion(request: DependencyRequest): Promise<string> {
    if (isExactVersion(request.version)) return request.version;

    const key = await this.#key("resolve", `${request.name}\0${request.version ?? ""}`);
    let resolving = this.#resolving.get(key);
    if (!resolving) {
      resolving = (async () => {
        const backend = await this.#options.backend();
        const stored = backend ? await backend.get(key) : null;
        if (isExactVersion(stored)) return stored;
        const version = await this.#options.source.resolveVersion(request);
        if (!isExactVersion(version)) {
          throw new DependencyUnavailableError(
            `Dependency ${describeDependency(request)} did not resolve to an exact version`,
          );
        }
        await backend?.set(key, version, this.#options.resolutionTtlSeconds);
        return version;
      })().finally(() => this.#resolving.delete(key));
      this.#resolving.set(key, resolving);
    }
    return await resolving;
  }

  async #verify(record: IndexRecord, code: string): Promise<void> {
    const actual = await this.#options.hash(code);
    if (actual === record.sha256) return;
    throw new DependencyIntegrityError(
      `Dependency ${describeDependency(record)} failed its integrity check: ` +
        `expected sha256-${record.sha256}, got sha256-${actual}`,
    );
  }

  /**
   * Write a verified module. A failed write does not fail the build that holds
   * the module: the next server to need it builds it again.
   */
  async #write(indexKey: string, entry: DependencyEntry): Promise<void> {
    this.#refreshedAt.set(indexKey, this.#now());
    const { code, ...record } = entry;
    const ttl = this.#options.entryTtlSeconds;
    try {
      const backend = await this.#options.backend();
      if (!backend) return;
      // The module first: a record must never name a module that was not written.
      await backend.set(`${KEY_PREFIX}:blob:${entry.sha256}`, code, ttl);
      await backend.set(indexKey, JSON.stringify(record), ttl);
    } catch (error) {
      this.#refreshedAt.delete(indexKey);
      this.#options.onWarning?.(
        `Dependency ${describeDependency(entry)} was not written to the dependency store: ${
          error instanceof Error ? error.name : typeof error
        }`,
      );
    }
  }

  /**
   * Rewrite a module in use once it is halfway through its lifetime. A module
   * this process only read has an unknown age, so its first reuse rewrites it.
   */
  async #refresh(indexKey: string, entry: DependencyEntry): Promise<void> {
    const ttl = this.#options.entryTtlSeconds;
    if (ttl === undefined) return;
    const refreshedAt = this.#refreshedAt.get(indexKey) ?? 0;
    if (this.#now() - refreshedAt < (ttl * 1000) / 2) return;
    await this.#write(indexKey, entry);
  }

  #remember(indexKey: string, entry: DependencyEntry): void {
    this.#local.set(indexKey, entry);
    this.#localBytes += entry.bytes;
    for (const [key, oldest] of this.#local) {
      if (this.#localBytes <= MAX_LOCAL_BYTES || key === indexKey) break;
      this.#local.delete(key);
      this.#refreshedAt.delete(key);
      this.#localBytes -= oldest.bytes;
    }
  }

  async #key(kind: "index" | "resolve", identity: string): Promise<string> {
    return `${KEY_PREFIX}:${kind}:${await this.#options.hash(identity)}`;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }
}
