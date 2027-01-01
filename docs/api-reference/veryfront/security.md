---
title: "veryfront/security"
description: "Security layer for input validation with size limits, application authentication, CORS configuration, CSP and security headers, path traversal prevention, and secure filesystem access."
order: 37
status: stable
---

## Import

```ts
import {
  applyCsrfCookie,
  applySecurityHeaders,
  cors,
  corsSimple,
  createValidatedHandler,
  createValidationError,
} from "veryfront/security";
```

## Examples

### Apply response security headers

```ts
import { applySecurityHeaders, generateNonce } from "veryfront/security";

const response = new Response("Ready");
applySecurityHeaders(response.headers, false, generateNonce(), null);
```

## Exports

### Components

| Name                      | Description                                                       | Source                                                                                               |
| ------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `INPUT_VALIDATION_FAILED` | HTTP request input validation failures (replaces ValidationError) | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |

### Functions

| Name                         | Description                                                                                                                                                                                                        | Source                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `applyCsrfCookie`            | Set or refresh browser-readable CSRF token and name-advertisement cookies on GET/HEAD responses. Existing tokens stay in place while stale or missing current and sibling advertisements are synchronized.         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/helpers.ts)                   |
| `applySecurityHeaders`       |                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/response/security-handler.ts) |
| `cors`                       | Create CORS middleware.                                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/cors/middleware.ts)           |
| `corsSimple`                 |                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/cors/middleware.ts)           |
| `createValidatedHandler`     | Create a validated API handler with bounded body/query validation. Bodies without a schema are preflighted through a clone, leaving the original request body available to the handler after its size is verified. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts)       |
| `createValidationError`      | Create an input validation error. Convenience wrapper around INPUT_VALIDATION_FAILED.create().                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/errors.ts)        |
| `createValidator`            |                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/index.ts)          |
| `generateCsrfToken`          | Generate a CSRF token and return value + Set-Cookie header string                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/helpers.ts)                   |
| `generateNonce`              |                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/response/security-handler.ts) |
| `isRequestBodyTooLargeError` |                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/limits.ts)        |
| `parseFormData`              | Parse and validate multipart or URL-encoded form data.                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)       |
| `parseJsonBody`              | Parse and validate a JSON request body.                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)       |
| `parseQueryParams`           | Parse and validate query parameters from a bounded request URL.                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)       |
| `readBodyWithLimit`          |                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/limits.ts)        |
| `validateCsrf`               | Validate CSRF token by comparing header and cookie                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/helpers.ts)                   |
| `validateLexicalPath`        | Validate lexical path containment without consulting a filesystem.                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/index.ts)          |

### Types

| Name                            | Description                                                                          | Source                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `ApplicationIdentity`           | Authenticated application user context exposed during a request.                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `AuthClaimPrimitive`            | A scalar value retained from authenticated provider claims.                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `AuthClaimValue`                | A JSON-safe value retained from authenticated provider claims.                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `AuthConfig`                    | Application authentication. Runtime validation requires exactly one configured mode. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `BasicAuthConfig`               |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `BearerAuthConfig`              |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `CORSConfig`                    |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `CORSOptions`                   | CORS policy accepted by asynchronous middleware and preflight APIs.                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/cors/types.ts)          |
| `CSPDirectives`                 |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `CsrfConfig`                    |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/helpers.ts)             |
| `CsrfTokenOptions`              |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/helpers.ts)             |
| `LexicalPathValidationOptions`  | Options for lexical containment checks that never inspect a filesystem.              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/types.ts)    |
| `OidcAuthConfig`                | OpenID Connect authentication configured through environment-backed credentials.     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `OriginValidator`               |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/cors/types.ts)          |
| `ParseFormOptions`              |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/types.ts)   |
| `ParseJsonOptions`              |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/types.ts)   |
| `ParseQueryOptions`             |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/types.ts)   |
| `PathValidationPolicyOptions`   | Filesystem-independent policy fields shared by physical path presets.                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/types.ts)    |
| `RequestLimits`                 |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/types.ts)   |
| `SecurityConfig`                |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/types/server.ts)                      |
| `SerializedApplicationIdentity` | Serializable authenticated application user context.                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `SerializedAuthClaims`          | An immutable snapshot of authenticated provider claims.                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `TrustedProxyAuthConfig`        | Identity headers accepted from explicitly trusted reverse-proxy peers.               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/http/middleware/types.ts)    |
| `ValidatedData`                 |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/types.ts)   |
| `ValidatedHandlerConfig`        | Configuration for `createValidatedHandler()`.                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts) |
| `ValidatedHandlerFunction`      | Handler signature that receives validated request data.                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts) |
| `ValidationLevel`               |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/types.ts)    |
| `ValidationOptions`             | Options for physical filesystem admission.                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/types.ts)    |
| `ValidationResult`              |                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/path-validation/types.ts)    |
