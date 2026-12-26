---
title: "veryfront"
description: "Configuration, server bootstrap, routing, data fetching, and input validation."
order: 1
status: stable
---

## Import

```ts
import { createValidatedHandler, defineConfig, getEnv, json, notFound, redirect } from "veryfront";
```

## Examples

### Configuration

```ts
import { defineConfig } from "veryfront";

export default defineConfig({
  // your project config
});
```

### API routes

```ts
import { json } from "veryfront";
import type { APIContext, APIResponse } from "veryfront";

export function GET(ctx: APIContext): APIResponse {
  return json({ message: "Hello" });
}
```

### Data loading

```ts
import { notFound } from "veryfront";
import type { DataContext } from "veryfront";

export function getServerData(ctx: DataContext) {
  if (!ctx.params.id) throw notFound();
  return { title: "Page" };
}
```

## Exports

### Components

| Name                      | Description                                                                                                                                                                                                               | Source                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `CommonSchemas`           | Lazy-getter object that preserves the `CommonSchemas.email` call shape. Each access returns the cached `Schema<T>` (memoized inside `defineSchema`), so chained calls like `CommonSchemas.email.parse(x)` work as before. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schemas/common.ts)                |
| `INPUT_VALIDATION_FAILED` | HTTP request input validation failures (replaces ValidationError)                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |

### Functions

| Name                     | Description                                                                                                                                                                                                        | Source                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `apiNotFound`            | Create a 404 Not Found response.                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |
| `apiRedirect`            | Create an HTTP redirect response.                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |
| `badRequest`             | Create a 400 Bad Request response.                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |
| `createHandler`          | Create a Veryfront request handler for development or production.                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                         |
| `createValidatedHandler` | Create a validated API handler with bounded body/query validation. Bodies without a schema are preflighted through a clone, leaving the original request body available to the handler after its size is verified. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts)    |
| `createValidationError`  | Create an input validation error. Convenience wrapper around INPUT_VALIDATION_FAILED.create().                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/errors.ts)     |
| `defineConfig`           | Define a Veryfront project configuration object.                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/define-config-core.ts)            |
| `defineConfigWithEnv`    | Define a Veryfront project configuration from the current environment name.                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/define-config.ts)                 |
| `forbidden`              | Create a 403 Forbidden response.                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |
| `getEnv`                 | Read an environment variable from the active project scope.                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/process/env.ts)          |
| `json`                   | Create a JSON response with the correct content type.                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |
| `mergeConfigs`           | Merge multiple partial Veryfront configuration objects into one config object.                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/define-config-core.ts)            |
| `notFound`               | Render the 404 page from a data loader.                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/helpers.ts)                         |
| `parseFormData`          | Parse and validate multipart or URL-encoded form data.                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)    |
| `parseJsonBody`          | Parse and validate a JSON request body.                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)    |
| `parseQueryParams`       | Parse and validate query parameters from a bounded request URL.                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/parsers.ts)    |
| `redirect`               | Redirect the request from a data loader.                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/helpers.ts)                         |
| `sanitizeData`           | Sanitize JSON-like data by HTML-encoding string values and removing keys that can mutate an object's prototype chain.                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/sanitizers.ts) |
| `serverError`            | Create a 500 Internal Server Error response.                                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |
| `startServer`            | Start a Veryfront server in development or production mode.                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                         |
| `toNodeHandler`          | Convert a Web API request handler into a Node.js HTTP listener.                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/node-handler.ts)                  |
| `unauthorized`           | Create a 401 Unauthorized response.                                                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/compat/http/responses.ts)       |

### Types

| Name                            | Description                                                                                                                                                                                 | Source                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `APIContext`                    | Context object passed to API route handlers.                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/context-builder.ts)       |
| `APIHandler`                    | Function signature for API route handlers.                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/handler.ts)               |
| `APIResponse`                   | Structured response shape for API route helpers.                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/handler.ts)               |
| `APIRoute`                      | Route module shape with method handlers and an optional default handler.                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/routing/api/module-loader/types.ts)   |
| `ApplicationIdentity`           | Authenticated application user context exposed during a request.                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `AuthClaimPrimitive`            | A scalar value retained from authenticated provider claims.                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `AuthClaimValue`                | A JSON-safe value retained from authenticated provider claims.                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `DataContext`                   | Context passed to `getServerData()`.                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)          |
| `DataResponseMetadata`          | Custom document response metadata returned from `getServerData()`.                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)          |
| `DataResult`                    | Props, routing control, caching, and response metadata returned from `getServerData()`.                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)          |
| `InferGetServerDataProps`       | Utility type to infer props from a page with data                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/types.ts)                        |
| `MDXFrontmatter`                | Parsed frontmatter values from an MDX page.                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/types/index.ts)                       |
| `PageContext`                   | Runtime page context passed to page components.                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/types/index.ts)                       |
| `PageWithData`                  | Page with data fetching capabilities                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/types.ts)                        |
| `ResponseCookie`                | One cookie emitted as a distinct Set-Cookie response field.                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)          |
| `SerializedApplicationIdentity` | Serializable authenticated application user context.                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `SerializedAuthClaims`          | An immutable snapshot of authenticated provider claims.                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/application-auth/types.ts)   |
| `StartServerOptions`            | Server options. Defaults to development mode with HMR. Set `mode: "production"` for a production server.                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                      |
| `StaticDataResult`              | Cache-safe result returned from `getStaticData()`.                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)          |
| `StaticPathsResult`             | Return type for `getStaticPaths()`.                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/data/schemas/data.schema.ts)          |
| `ValidatedHandlerConfig`        | Configuration for `createValidatedHandler()`.                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts) |
| `ValidatedHandlerFunction`      | Handler signature that receives validated request data.                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/security/input-validation/handler.ts) |
| `VeryfrontConfig`               | Project configuration. The underlying runtime schema stores `extensions` as `unknown[]`; this tightened alias surfaces the expected `ExtensionConfigEntry[]` shape to TypeScript consumers. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/config/schemas/index.ts)              |
| `VeryfrontHandler`              | Web API request handler with WebSocket upgrade and HMR helpers.                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                      |
| `VeryfrontServer`               | Running server instance with lifecycle controls.                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/server/index.ts)                      |
