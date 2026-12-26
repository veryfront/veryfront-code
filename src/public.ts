/**
 * Configuration, server bootstrap, routing, data fetching, and input validation.
 *
 * @module veryfront
 *
 * @example Configuration
 * ```ts
 * import { defineConfig } from "veryfront";
 *
 * export default defineConfig({
 *   // your project config
 * });
 * ```
 *
 * @example API routes
 * ```ts
 * import { json } from "veryfront";
 * import type { APIContext, APIResponse } from "veryfront";
 *
 * export function GET(ctx: APIContext): APIResponse {
 *   return json({ message: "Hello" });
 * }
 * ```
 *
 * @example Data loading
 * ```ts
 * import { notFound } from "veryfront";
 * import type { DataContext } from "veryfront";
 *
 * export function getServerData(ctx: DataContext) {
 *   if (!ctx.params.id) throw notFound();
 *   return { title: "Page" };
 * }
 * ```
 */
export {
  apiNotFound,
  apiRedirect,
  badRequest,
  CommonSchemas,
  createHandler,
  createValidatedHandler,
  createValidationError,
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
  startServer,
  toNodeHandler,
  unauthorized,
} from "./index.ts";
export type {
  APIContext,
  APIHandler,
  APIResponse,
  APIRoute,
  ApplicationIdentity,
  AuthClaimPrimitive,
  AuthClaimValue,
  DataContext,
  DataResponseMetadata,
  DataResult,
  InferGetServerDataProps,
  MDXFrontmatter,
  PageContext,
  PageWithData,
  ResponseCookie,
  SerializedApplicationIdentity,
  SerializedAuthClaims,
  StartServerOptions,
  StaticDataResult,
  StaticPathsResult,
  ValidatedHandlerConfig,
  ValidatedHandlerFunction,
  VeryfrontConfig,
  VeryfrontHandler,
  VeryfrontServer,
} from "./index.ts";
