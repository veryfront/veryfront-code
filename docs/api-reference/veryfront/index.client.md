---
title: "veryfront/index.client"
description: "Browser- and SSR-safe helpers from the `veryfront` package. This entrypoint exposes the root package's client-safe configuration, platform, routing, data, and security helpers without server bootstrap functions. Most app code can import these helpers from `veryfront`; use this explicit entrypoint when a browser or SSR module needs to declare that boundary directly."
order: 16
status: stable
---

## Import

```ts
import {
  apiNotFound,
  apiRedirect,
  badRequest,
  createValidatedHandler,
  createValidationError,
  csrfMutationHeaders,
} from "veryfront/index.client";
```

## Examples

```ts
import { getEnv, json } from "veryfront/index.client";

export function GET() {
  return json({ mode: getEnv("MODE") ?? "development" });
}
```

## Exports

### Components

| Name                      | Description                                                                                                                                                                                                               | Source                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `CommonSchemas`           | Lazy-getter object that preserves the `CommonSchemas.email` call shape. Each access returns the cached `Schema<T>` (memoized inside `defineSchema`), so chained calls like `CommonSchemas.email.parse(x)` work as before. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schemas/common.ts)                |
| `INPUT_VALIDATION_FAILED` | HTTP request input validation failures (replaces ValidationError)                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |

### Functions

| Name                     | Description                                                                                                                                                                                                        | Source                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `apiNotFound`            | Create a 404 Not Found response.                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |
| `apiRedirect`            | Create an HTTP redirect response.                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |
| `badRequest`             | Create a 400 Bad Request response.                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |
| `createValidatedHandler` | Create a validated API handler with bounded body/query validation. Bodies without a schema are preflighted through a clone, leaving the original request body available to the handler after its size is verified. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts)      |
| `createValidationError`  | Create an input validation error. Convenience wrapper around INPUT_VALIDATION_FAILED.create().                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/errors.ts)       |
| `csrfMutationHeaders`    | Add the double-submit token to a browser mutation aimed at this origin.                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/browser-mutation-headers.ts) |
| `defineConfig`           | Define a Veryfront project configuration object.                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/define-config-core.ts)              |
| `defineConfigWithEnv`    | Define a Veryfront project configuration from the current environment name.                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/define-config.client.ts)            |
| `forbidden`              | Create a 403 Forbidden response.                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |
| `getEnv`                 | Read an environment variable from the active project scope.                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/process/env.ts)            |
| `json`                   | Create a JSON response with the correct content type.                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |
| `mergeConfigs`           | Merge multiple partial Veryfront configuration objects into one config object.                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/define-config-core.ts)              |
| `notFound`               | Render the 404 page from a data loader.                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/helpers.ts)                           |
| `parseFormData`          | Parse and validate multipart or URL-encoded form data.                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)      |
| `parseJsonBody`          | Parse and validate a JSON request body.                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)      |
| `parseQueryParams`       | Parse and validate query parameters from a bounded request URL.                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)      |
| `redirect`               | Redirect the request from a data loader.                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/helpers.ts)                           |
| `sanitizeData`           | Sanitize JSON-like data by HTML-encoding string values and removing keys that can mutate an object's prototype chain.                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/sanitizers.ts)   |
| `serverError`            | Create a 500 Internal Server Error response.                                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |
| `unauthorized`           | Create a 401 Unauthorized response.                                                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)         |

### Types

| Name                         | Description                                                                                                                                                                                 | Source                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `APIContext`                 | Context object passed to API route handlers.                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/context-builder.ts)            |
| `APIHandler`                 | Function signature for API route handlers.                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/handler.ts)                    |
| `APIResponse`                | Structured response shape for API route helpers.                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/handler.ts)                    |
| `APIRoute`                   | Route module shape with method handlers and an optional default handler.                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/module-loader/types.ts)        |
| `CsrfMutationHeadersOptions` | Options for adding a CSRF token while preserving existing request headers.                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/csrf/browser-mutation-headers.ts) |
| `DataContext`                | Context passed to `getServerData()`.                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)               |
| `DataResponseMetadata`       | Custom document response metadata returned from `getServerData()`.                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)               |
| `DataResult`                 | Props, routing control, caching, and response metadata returned from `getServerData()`.                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)               |
| `InferGetServerDataProps`    | Utility type to infer props from a page with data                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/types.ts)                             |
| `MDXFrontmatter`             | Parsed frontmatter values from an MDX page.                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/types/index.ts)                            |
| `PageContext`                | Runtime page context passed to page components.                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/types/index.ts)                            |
| `PageWithData`               | Page with data fetching capabilities                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/types.ts)                             |
| `ResponseCookie`             | One cookie emitted as a distinct Set-Cookie response field.                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)               |
| `StartServerOptions`         | Server options. Defaults to development mode with HMR. Set `mode: "production"` for a production server.                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                           |
| `StaticDataResult`           | Cache-safe result returned from `getStaticData()`.                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)               |
| `StaticPathsResult`          | Return type for `getStaticPaths()`.                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)               |
| `ValidatedHandlerConfig`     | Configuration for `createValidatedHandler()`.                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts)      |
| `ValidatedHandlerFunction`   | Handler signature that receives validated request data.                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts)      |
| `VeryfrontConfig`            | Project configuration. The underlying runtime schema stores `extensions` as `unknown[]`; this tightened alias surfaces the expected `ExtensionConfigEntry[]` shape to TypeScript consumers. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/schemas/index.ts)                   |
| `VeryfrontHandler`           | Web API request handler with WebSocket upgrade and HMR helpers.                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                           |
| `VeryfrontServer`            | Running server instance with lifecycle controls.                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                           |
