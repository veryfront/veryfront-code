import type { SourceFile } from "../deployment-provenance.ts";

/**
 * The dependency lockfile the API writes beside the manifest when it resolves a
 * branch's npm declarations.
 *
 * Mirrors `DEPENDENCY_LOCKFILE_NAME` in
 * `src/transforms/esm/dependency-lockfile.ts`, which the renderer reads its pins
 * from, and `LOCK_PATH` in the API's `resolve-dependencies` use case, which
 * writes it. The CLI keeps its own copy because `cli/` may only reach framework
 * code through published `veryfront/*` surfaces, and this path is not on one.
 */
export const DEPENDENCY_LOCKFILE_PATH = "veryfront.dependencies.lock";

/** The same list with every server-owned file removed. */
export function withoutServerOwnedSourceFiles<T extends SourceFile>(files: readonly T[]): T[] {
  return files.filter((file) => file.path !== DEPENDENCY_LOCKFILE_PATH);
}

/**
 * The digest a branch presents once its server-owned files are set aside, or
 * `undefined` when it lists none.
 *
 * One path is server-owned: the dependency lockfile. `.lock` is not a syncable
 * extension, so a push never uploads one; the API creates it on the first
 * render of a project with unresolved declarations, which can land after the
 * push being confirmed. A receipt written before that write names this digest
 * and not the one over the list as it stands, so a comparison that accepts only
 * the latter reads the API's own write as drift.
 *
 * Removing the file, rather than accepting whatever the branch now hashes to,
 * is what keeps every other difference a mismatch: a foreign edit produces no
 * digest here that the receipt names.
 *
 * A push that preserved an existing lockfile records this digest too, so the
 * API rewriting that file — what any change to a declaration asks it to do —
 * leaves both sides agreeing on the omission. Comparing the two omissions is
 * the only way that rewrite is accepted; the receipt's own digest still names
 * the lockfile it was written with.
 */
export async function serverOwnedOmittedSourceDigest(
  files: readonly SourceFile[],
  digest: (files: SourceFile[]) => Promise<string>,
): Promise<string | undefined> {
  const remaining = withoutServerOwnedSourceFiles(files);
  if (remaining.length === files.length) return undefined;
  return await digest(remaining);
}
