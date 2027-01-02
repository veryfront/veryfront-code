import { defineError } from "../types.ts";

export const MODULE_NOT_FOUND = defineError({
  slug: "module-not-found",
  category: "MODULE",
  status: 404,
  title: "Module could not be resolved",
  suggestion: "Check the import path and ensure the module is installed",
});

export const IMPORT_RESOLUTION_ERROR = defineError({
  slug: "import-resolution-error",
  category: "MODULE",
  status: 500,
  title: "Import path resolution failed",
  suggestion: "Verify import paths and module configuration",
});

export const CIRCULAR_DEPENDENCY = defineError({
  slug: "circular-dependency",
  category: "MODULE",
  status: 500,
  title: "Circular dependency detected",
  suggestion: "Refactor imports to break the circular dependency",
});

export const INVALID_IMPORT = defineError({
  slug: "invalid-import",
  category: "MODULE",
  status: 400,
  title: "Invalid import statement",
  suggestion: "Fix import syntax or path",
});

export const DEPENDENCY_MISSING = defineError({
  slug: "dependency-missing",
  category: "MODULE",
  status: 404,
  title: "Required dependency not installed",
  suggestion: "Install the missing dependency with your package manager",
});

export const VERSION_MISMATCH = defineError({
  slug: "version-mismatch",
  category: "MODULE",
  status: 409,
  title: "Dependency version mismatch",
  suggestion: "Update dependencies to compatible versions",
});

export const LOCKFILE_FORMAT_MISMATCH = defineError({
  slug: "lockfile-format-mismatch",
  category: "MODULE",
  status: 409,
  title: "Lockfile format is not supported",
  suggestion: "Upgrade Veryfront or migrate the lockfile before modifying it",
});

export const LOCKFILE_READ_ERROR = defineError({
  slug: "lockfile-read-error",
  category: "MODULE",
  status: 500,
  title: "Lockfile could not be read safely",
  suggestion: "Check file access or restore a valid lockfile before retrying",
});

export const MDX_SOURCE_LIMIT = defineError({
  slug: "mdx-source-limit",
  category: "MODULE",
  status: 500,
  title: "MDX source exceeds 262144 characters",
  suggestion: "Split the content into smaller documents",
});

export const MDX_DOCUMENT_LIMIT = defineError({
  slug: "mdx-document-limit",
  category: "MODULE",
  status: 500,
  title: "MDX document exceeds 25000 nodes",
  suggestion: "Split the content into smaller documents",
});

export const IMPORT_SPECIFIER_LIMIT = defineError({
  slug: "import-specifier-limit",
  category: "MODULE",
  status: 500,
  title: "Import specifier exceeds 8192 characters",
});

/** A stored module does not match the hash recorded for it. */
export const DEPENDENCY_INTEGRITY_ERROR = defineError({
  slug: "dependency-integrity-mismatch",
  category: "MODULE",
  status: 500,
  title: "A stored dependency does not match its recorded hash",
  suggestion: "The stored module was changed after it was written. Remove it from the store.",
});

/** A dependency is not stored and its build source could not provide it. */
export const DEPENDENCY_UNAVAILABLE_ERROR = defineError({
  slug: "dependency-unavailable",
  category: "MODULE",
  status: 503,
  title: "A dependency is not in the store and could not be built",
  suggestion: "Check the package name and version, then build again.",
});

/** Registry fragment for MODULE errors (slug → definition). */
export const MODULE_REGISTRY = {
  "mdx-source-limit": MDX_SOURCE_LIMIT,
  "mdx-document-limit": MDX_DOCUMENT_LIMIT,
  "import-specifier-limit": IMPORT_SPECIFIER_LIMIT,

  "module-not-found": MODULE_NOT_FOUND,
  "import-resolution-error": IMPORT_RESOLUTION_ERROR,
  "circular-dependency": CIRCULAR_DEPENDENCY,
  "invalid-import": INVALID_IMPORT,
  "dependency-missing": DEPENDENCY_MISSING,
  "version-mismatch": VERSION_MISMATCH,
  "lockfile-format-mismatch": LOCKFILE_FORMAT_MISMATCH,
  "lockfile-read-error": LOCKFILE_READ_ERROR,
  "dependency-integrity-mismatch": DEPENDENCY_INTEGRITY_ERROR,
  "dependency-unavailable": DEPENDENCY_UNAVAILABLE_ERROR,
} as const;
