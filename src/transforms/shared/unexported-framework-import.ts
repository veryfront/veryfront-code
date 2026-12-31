/**
 * Refuse a framework import that looks public but is not a package export.
 *
 * `veryfront/react` is an alias the framework's own source uses. It names a
 * module with server code, so a project that imports it cannot load.
 *
 * @module transforms/shared/unexported-framework-import
 */

import { COMPILATION_ERROR, type VeryfrontError } from "#veryfront/errors";

const UNEXPORTED_SPECIFIER = "veryfront/react";

/** Whether a project's import names a framework module that has no export. */
export function isUnexportedFrameworkImport(specifier: string): boolean {
  return specifier === UNEXPORTED_SPECIFIER;
}

/** What to tell the author of such an import. */
export function unexportedFrameworkImportMessage(importer?: string): string {
  const where = importer ? ` (in ${importer})` : "";
  return `Cannot import "${UNEXPORTED_SPECIFIER}"${where}. ` +
    `Veryfront does not export this path. Import each name from the path that exports it, ` +
    `for example "veryfront/head", "veryfront/router", "veryfront/chat" or "veryfront/mdx".`;
}

/** The import as a problem in the project's own source. */
export function unexportedFrameworkImportError(importer?: string): VeryfrontError {
  return COMPILATION_ERROR.create({
    detail: unexportedFrameworkImportMessage(importer),
    context: { tenantBuildFailure: true },
  });
}
