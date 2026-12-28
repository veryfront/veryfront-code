import { publishCacheFile } from "#veryfront/utils/cache-file-ops.ts";
import { createFileSystem, type FileSystem } from "#veryfront/platform/compat/fs.ts";

// Local filesystem for cache operations (not project's FSAdapter which may be remote/read-only).
// This uses the platform's native fs for local cache writes.
let localFs: FileSystem | null = null;

export function getLocalFs(): FileSystem {
  localFs ??= createFileSystem();
  return localFs;
}

/** Publish complete module bytes without exposing a truncated public artifact. */
export async function publishLocalModule(path: string, code: string): Promise<void> {
  await publishCacheFile(getLocalFs(), path, code);
}
