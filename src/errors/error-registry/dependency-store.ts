import { defineError } from "../types.ts";

/** A stored module does not match the hash recorded for it. */
export const DEPENDENCY_INTEGRITY_ERROR = defineError({
  slug: "dependency-integrity-mismatch",
  category: "MODULE",
  status: 500,
  title: "A stored dependency does not match its recorded hash",
  suggestion: "Remove the invalid dependency entry from the store, then build again.",
});

/** A dependency is not stored and its build source could not provide it. */
export const DEPENDENCY_UNAVAILABLE_ERROR = defineError({
  slug: "dependency-unavailable",
  category: "MODULE",
  status: 503,
  title: "A dependency is not in the store and could not be built",
  suggestion: "Check the package name and version, then build again.",
});

/** The object store's settings are incomplete or malformed. */
export const OBJECT_STORE_CONFIGURATION_ERROR = defineError({
  slug: "dependency-store-misconfigured",
  category: "CONFIG",
  status: 500,
  title: "The dependency store's object storage settings are incomplete or malformed",
  suggestion: "Set every object storage variable of the dependency store, or none of them.",
});

/** A host API build cannot link explicitly versioned stored code. */
export const HOST_STORED_DEPENDENCY_ERROR = defineError({
  slug: "host-stored-dependency-not-linked",
  category: "MODULE",
  status: 500,
  title: "Stored dependency code is not linked into the host process",
  suggestion: "Install the package and import it by name, or use a worker build.",
});

/** Registry fragment for the dependency store's errors (slug → definition). */
export const DEPENDENCY_STORE_REGISTRY = {
  "host-stored-dependency-not-linked": HOST_STORED_DEPENDENCY_ERROR,
  "dependency-integrity-mismatch": DEPENDENCY_INTEGRITY_ERROR,
  "dependency-unavailable": DEPENDENCY_UNAVAILABLE_ERROR,
  "dependency-store-misconfigured": OBJECT_STORE_CONFIGURATION_ERROR,
} as const;
