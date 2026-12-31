/**
 * Keeps work that covers a whole project from reading outside of it.
 *
 * @module rendering/page-resolution/project-containment
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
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
