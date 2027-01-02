import { ERROR_REGISTRY } from "./error-registry.ts";
import { composeErrorRegistry, type ErrorRegistryMap } from "./error-registry-helpers.ts";
import { DEPENDENCY_STORE_REGISTRY } from "./error-registry/dependency-store.ts";
import { INTEGRATION_TOOL_CALL_REFUSED } from "./integration-tool-call-refused.ts";

/**
 * Every error the reference page (`docs/guides/errors.md`) lists.
 *
 * `ERROR_REGISTRY` also defines the public `ErrorSlug` type, and a new slug in
 * that type is a breaking change. Errors that only the framework raises are
 * added here instead, so their docs links still have a destination.
 */
export const DOCUMENTED_ERRORS: ErrorRegistryMap = composeErrorRegistry(
  ERROR_REGISTRY,
  DEPENDENCY_STORE_REGISTRY,
  { [INTEGRATION_TOOL_CALL_REFUSED.slug]: INTEGRATION_TOOL_CALL_REFUSED },
);
