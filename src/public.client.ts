/**
 * Browser- and SSR-safe helpers from the `veryfront` package.
 *
 * This entrypoint exposes the root package's client-safe configuration,
 * platform, routing, data, and security helpers without server bootstrap
 * functions. Most app code can import these helpers from `veryfront`; use this
 * explicit entrypoint when a browser or SSR module needs to declare that
 * boundary directly.
 *
 * @example
 * ```ts
 * import { getEnv, json } from "veryfront/index.client";
 *
 * export function GET() {
 *   return json({ mode: getEnv("MODE") ?? "development" });
 * }
 * ```
 *
 * @module veryfront
 */

export {
  apiNotFound,
  apiRedirect,
  badRequest,
  CommonSchemas,
  createValidatedHandler,
  createValidationError,
  csrfMutationHeaders,
  defineConfig,
  defineConfigWithEnv,
  forbidden,
  getEnv,
  INPUT_VALIDATION_FAILED,
  json,
  mergeConfigs,
  notFound,
  parseFormData,
  parseJsonBody,
  parseQueryParams,
  redirect,
  serverError,
  unauthorized,
} from "./index.client.ts";
export type {
  APIContext,
  APIHandler,
  APIResponse,
  APIRoute,
  CsrfMutationHeadersOptions,
  DataContext,
  DataResponseMetadata,
  DataResult,
  InferGetServerDataProps,
  MDXFrontmatter,
  PageContext,
  PageWithData,
  ResponseCookie,
  StartServerOptions,
  StaticDataResult,
  StaticPathsResult,
  ValidatedHandlerConfig,
  ValidatedHandlerFunction,
  VeryfrontConfig,
  VeryfrontHandler,
  VeryfrontServer,
} from "./index.client.ts";
