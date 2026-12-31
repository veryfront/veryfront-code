import { INVALID_IMPORT, type VeryfrontError } from "#veryfront/errors";

// `<project>/@/<path>` and `<project>@<version>/@/<path>`. No server resolves
// this form, so it is recognised only to refuse it with one clear error.
const CROSS_PROJECT_IMPORT_PATTERN = /^[a-z0-9-]+(?:@[\d^~x][\d.x^~-]*)?\/@\/./;

export function isCrossProjectImport(specifier: string): boolean {
  return CROSS_PROJECT_IMPORT_PATTERN.test(specifier);
}

/** Why a cross-project import cannot load, shared by the browser and SSR paths. */
export function describeUnsupportedCrossProjectImport(specifier: string, fromFile: string): string {
  return `Cross-project import "${specifier}" in ${fromFile} is not supported. ` +
    "Copy the module into this project or install it as a package.";
}

export function unsupportedCrossProjectImportError(
  specifier: string,
  fromFile: string,
): VeryfrontError {
  return INVALID_IMPORT.create({
    message: describeUnsupportedCrossProjectImport(specifier, fromFile),
    context: { specifier, fromFile },
  });
}
