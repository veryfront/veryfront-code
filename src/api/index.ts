/**
 * Typed REST API operations grouped by domain.
 *
 * Import a domain factory from `veryfront/api/projects`, `veryfront/api/execution`
 * or another domain module. Your host supplies the API transport.
 *
 * @module api
 */
export type { ApiArgs, ApiConfig, ApiInput, ApiOptions, ApiResult } from "./client.ts";

export { createApiConfig } from "./client.ts";
