import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { getCurrentRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { validateLexicalPath } from "#veryfront/security/path-validation/index.ts";
import { readOwnDataProperty } from "#veryfront/security/project-locality.ts";
import {
  PAGES_FILE_SERVICE,
  type SerializedPagesFileInfo,
  type WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";

/** Read published files through the same virtual filesystem that supplied the route. */
export function createPagesFileService(
  fs: FileSystemAdapter | undefined,
  projectDir: string,
): WorkerHostServices | undefined {
  if (!fs || !isExtendedFSAdapter(fs) || !fs.isVeryfrontAdapter()) return undefined;
  if (fs.symlinkSemantics !== "none" || (fs.isMultiProjectMode() && !getCurrentRequestContext())) {
    throw new Error("Hosted Pages filesystem unavailable");
  }

  // Worker messages arrive outside the request that selected the project and release.
  const inRequest = AsyncLocalStorage.snapshot();
  return {
    [PAGES_FILE_SERVICE]: (call, { signal }) =>
      inRequest(async () => {
        signal.throwIfAborted();
        const path = readOwnDataProperty(call, "path");
        if (typeof path !== "string") throw new TypeError("Expected a project path");
        const result = validateLexicalPath(path, { baseDir: projectDir, allowAbsolute: true });
        if (!result.valid || !result.canonicalPath) throw new Error("Invalid project path");
        const file = result.canonicalPath;
        switch (readOwnDataProperty(call, "operation")) {
          case "exists":
            return await fs.exists(file);
          case "stat": {
            const { isFile, isDirectory, isSymlink, size, mtime } = await fs.stat(file);
            return {
              isFile,
              isDirectory,
              isSymlink,
              size,
              mtime: mtime?.getTime() ?? null,
            } satisfies SerializedPagesFileInfo;
          }
          case "readFile":
            return await fs.readFile(file, { signal });
          case "readDir":
            return await Array.fromAsync(fs.readDir(file));
          default:
            throw new TypeError("Unknown Pages file operation");
        }
      }),
  };
}
