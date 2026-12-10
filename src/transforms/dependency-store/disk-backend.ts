/**
 * The dependency store on a directory: durable, and write-once through an
 * atomic hard link, so it is also safe for servers that mount the same
 * directory.
 *
 * @module transforms/dependency-store/disk-backend
 */
import { link, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type DependencyStoreBackend, dependencyUnavailableError } from "./store.ts";

/** The operator's limit on the directory's size, in bytes. */
export const STORE_MAX_BYTES_ENV = "VERYFRONT_DEPENDENCY_STORE_MAX_BYTES";
const PENDING_SUFFIX = ".tmp";
/** No write takes this long: an older unfinished file was left by a process that stopped. */
const STALE_PENDING_MS = 60 * 60 * 1000;

export interface DiskDependencyBackendOptions {
  /** Refuse a write that takes the directory over this many bytes. */
  readonly maxBytes?: number;
}

const STORE_KEY = /^[a-z0-9.-]+(?::[a-z0-9.-]+)+$/;

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

export function createDiskDependencyBackend(
  directory: string,
  options: DiskDependencyBackendOptions = {},
): DependencyStoreBackend {
  let usedBytes = 0;
  let surveyed: Promise<void> | undefined;

  /**
   * Once per server: measure what the directory holds and remove unfinished
   * writes left by a process that stopped.
   */
  async function survey(folder: string): Promise<void> {
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        await survey(path);
        continue;
      }
      const info = await stat(path).catch(() => null);
      if (info === null) continue;
      if (!entry.name.endsWith(PENDING_SUFFIX)) usedBytes += info.size;
      else if (Date.now() - info.mtimeMs > STALE_PENDING_MS) await unlink(path).catch(() => {});
    }
  }

  function prepared(): Promise<void> {
    surveyed ??= survey(directory).catch((error: unknown) => {
      surveyed = undefined;
      throw error;
    });
    return surveyed;
  }

  function pathOf(key: string): string {
    if (!STORE_KEY.test(key) || key.includes("..")) {
      throw new TypeError("Invalid dependency store key");
    }
    return join(directory, ...key.split(":"));
  }

  async function read(path: string): Promise<string | null> {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  return {
    // Async so that a refused key rejects, as every other failure does.
    async get(key) {
      return await read(pathOf(key));
    },

    async putIfAbsent(key, value) {
      const path = pathOf(key);
      const existing = await read(path);
      if (existing !== null) return existing;

      await prepared();
      const bytes = new TextEncoder().encode(value);
      if (options.maxBytes !== undefined && usedBytes + bytes.byteLength > options.maxBytes) {
        throw dependencyUnavailableError(
          `The dependency store directory holds ${usedBytes} bytes and has no room for ` +
            `${bytes.byteLength} more under its ${options.maxBytes}-byte limit. ` +
            `Raise ${STORE_MAX_BYTES_ENV} or move the store to a larger directory`,
        );
      }

      await mkdir(dirname(path), { recursive: true });
      // A reader never sees a partial value: the complete file is written and
      // flushed beside its final name, then linked to it. Linking fails if
      // the name exists, which is what makes the first write win.
      const pending = `${path}.${crypto.randomUUID()}${PENDING_SUFFIX}`;
      const file = await open(pending, "wx");
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await link(pending, path);
        usedBytes += bytes.byteLength;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      } finally {
        await unlink(pending);
      }
      const stored = await read(path);
      if (stored === null) throw new Error("Dependency store value disappeared after write");
      return stored;
    },
  };
}
