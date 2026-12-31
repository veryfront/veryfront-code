/**
 * Keeps work that covers a whole project from reading outside of it.
 *
 * @module rendering/page-resolution/project-containment
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { MAX_WORKER_MODULE_SOURCE_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { isWithinDirectory } from "#veryfront/utils/path-utils.ts";

/** Refuse a path that leads out of the project, by its name or as a link. */
export async function assertInProject(
  { fs }: RuntimeAdapter,
  projectDir: string,
  path: string,
): Promise<void> {
  const isInside = isWithinDirectory(projectDir, path) &&
    (!fs.realPath || isWithinDirectory(await fs.realPath(projectDir), await fs.realPath(path)));
  if (!isInside) throw new RangeError("The path is not inside the project");
}

/**
 * Refuse a file outside the project, or one too long for the project worker,
 * before any of it is read.
 */
export async function assertProjectFile(
  adapter: RuntimeAdapter,
  projectDir: string,
  path: string,
): Promise<void> {
  await assertInProject(adapter, projectDir, path);
  const { size } = await adapter.fs.stat(path);
  if (size > MAX_WORKER_MODULE_SOURCE_BYTES) {
    throw new RangeError("The file is longer than the project worker loads");
  }
}
