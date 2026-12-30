import { isNotFoundError } from "#veryfront/platform/compat/fs.ts";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import { PathValidationError } from "#veryfront/security";

/**
 * A candidate outside the project's allowed directories (for example a
 * root-level `page.js.map.json`) cannot be a source file, so it is a miss.
 */
function isOutsideAllowedDirectories(error: unknown): boolean {
  const snapshot = snapshotVeryfrontError(error);
  if (snapshot?.slug !== "security-violation") return false;
  const context = snapshot.context;
  return typeof context === "object" && context !== null &&
    (context as { code?: unknown }).code === PathValidationError.NOT_IN_ALLOWLIST;
}

/** Minimal stat surface shared by the secure and platform filesystems. */
interface StatCapableFs {
  stat(path: string): Promise<{ isFile: boolean }>;
}

/**
 * Resolve the first path in `paths` order that exists as a file, or null.
 * All candidates are stat-probed in parallel; order of `paths` decides the
 * winner, not which probe resolves first.
 */
export async function findFirstExistingFile(
  fs: StatCapableFs,
  paths: string[],
): Promise<string | null> {
  const probes = paths.map(async (path) => {
    try {
      const stat = await fs.stat(path);
      return { path: stat.isFile ? path : null } as const;
    } catch (error) {
      if (isNotFoundError(error) || isOutsideAllowedDirectories(error)) {
        return { path: null } as const;
      }
      return { error } as const;
    }
  });

  // Every probe starts immediately, but results are consumed in candidate
  // order. A failure matters only until a preferred file has been selected;
  // lower-priority probes cannot invalidate or delay that selection.
  for (const probe of probes) {
    const outcome = await probe;
    if ("error" in outcome) throw outcome.error;
    if (outcome.path !== null) return outcome.path;
  }
  return null;
}
