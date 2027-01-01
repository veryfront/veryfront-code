/**
 * Security layer for input validation with size limits, application authentication,
 * CORS configuration, CSP and security headers, path traversal prevention, and secure
 * filesystem access.
 *
 * @module security
 *
 * @example Apply response security headers
 * ```ts
 * import { applySecurityHeaders, generateNonce } from "veryfront/security";
 *
 * const response = new Response("Ready");
 * applySecurityHeaders(response.headers, false, generateNonce(), null);
 * ```
 */
export {
  applyCsrfCookie,
  applySecurityHeaders,
  cors,
  corsSimple,
  createValidatedHandler,
  createValidationError,
  createValidator,
  generateCsrfToken,
  generateNonce,
  INPUT_VALIDATION_FAILED,
  isRequestBodyTooLargeError,
  parseFormData,
  parseJsonBody,
  parseQueryParams,
  readBodyWithLimit,
  validateCsrf,
  validateLexicalPath,
} from "./index.ts";
export type {
  ApplicationIdentity,
  AuthClaimPrimitive,
  AuthClaimValue,
  AuthConfig,
  BasicAuthConfig,
  BearerAuthConfig,
  CORSConfig,
  CORSOptions,
  CSPDirectives,
  CsrfConfig,
  CsrfTokenOptions,
  LexicalPathValidationOptions,
  OidcAuthConfig,
  OriginValidator,
  ParseFormOptions,
  ParseJsonOptions,
  ParseQueryOptions,
  PathValidationPolicyOptions,
  RequestLimits,
  SecurityConfig,
  SerializedApplicationIdentity,
  SerializedAuthClaims,
  TrustedProxyAuthConfig,
  ValidatedData,
  ValidatedHandlerConfig,
  ValidatedHandlerFunction,
  ValidationLevel,
  ValidationOptions,
  ValidationResult,
} from "./index.ts";
