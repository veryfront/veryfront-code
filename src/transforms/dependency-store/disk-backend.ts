/**
 * The dependency store on a directory: durable, and write-once through an
 * atomic hard link, so it is also safe for servers that mount the same
 * directory.
 *
 * @module transforms/dependency-store/disk-backend
 */
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DependencyStoreBackend } from "./store.ts";

const STORE_KEY = /^[a-z0-9.-]+(?::[a-z0-9.-]+)+$/;

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

export function createDiskDependencyBackend(directory: string): DependencyStoreBackend {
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
      await mkdir(dirname(path), { recursive: true });
      // A reader never sees a partial value: the complete file is written
      // beside its final name, then linked to it. Linking fails if the name
      // exists, which is what makes the first write win.
      const pending = `${path}.${crypto.randomUUID()}.tmp`;
      await writeFile(pending, value, { flag: "wx" });
      try {
        await link(pending, path);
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
