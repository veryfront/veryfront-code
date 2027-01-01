/**
 * Structured error system with slug-based registry, RFC 9457 HTTP problem
 * details, error boundaries for HTTP and CLI, and user-friendly formatting.
 *
 * @module errors
 * @example Define and create a structured framework error
 * ```ts
 * import { defineError } from "veryfront/errors";
 *
 * const INVALID_WIDGET = defineError({
 *   slug: "invalid-widget",
 *   category: "GENERAL",
 *   title: "Invalid widget",
 *   status: 400,
 * });
 * throw INVALID_WIDGET.create({ detail: "The widget id is malformed." });
 * ```
 */

export { defineError, VeryfrontError } from "./types.ts";

export type {
  ErrorCategory,
  ErrorCreateOptions,
  ErrorDefinition,
  RegisteredError,
  RFC9457Response,
  VeryfrontErrorOptions,
} from "./types.ts";

export {
  AGENT_CONTEXT_WINDOW_EXCEEDED,
  AGENT_ERROR,
  AGENT_NOT_FOUND,
  AGENT_TIMEOUT,
  ALREADY_EXISTS,
  AUTHENTICATION_REQUIRED,
  COST_LIMIT_EXCEEDED,
  type ErrorSlug,
  INPUT_VALIDATION_FAILED,
  INVALID_ARGUMENT,
  NETWORK_ERROR,
  NOT_SUPPORTED,
  PERMISSION_DENIED,
  RESOURCE_NOT_FOUND,
  SERVICE_OVERLOADED,
  TIMEOUT_ERROR,
  UNKNOWN_ERROR,
} from "./error-registry.ts";

export {
  createErrorResponse,
  createProblemResponse,
  errorToResponse,
  isVeryfrontError,
  PROBLEM_JSON_CONTENT_TYPE,
} from "./http-error.ts";

export { retryWithBackoff, type RetryWithBackoffOptions } from "./error-handlers.ts";

export { getErrorMessage } from "./veryfront-error.ts";
