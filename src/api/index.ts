/**
 * Typed REST API operations grouped by domain.
 *
 * Import a domain factory from `veryfront/api/projects`, `veryfront/api/runs-automation`
 * or another domain module. Your host supplies the API transport.
 *
 * @example
 * ```ts
 * import { createApiConfig } from "veryfront/api";
 * import { createProjectsApi } from "veryfront/api/projects";
 *
 * export async function readProject(apiUrl: string, authToken: string, id: string) {
 *   const projects = createProjectsApi(createApiConfig({ apiUrl, authToken }));
 *   return await projects.getProject({ path: { project_reference: id } });
 * }
 * ```
 *
 * @module api
 */
export type {
  ApiArgs,
  ApiConfig,
  ApiInput,
  ApiOptions,
  ApiResult,
  VeryfrontApiProblem,
} from "./client.ts";

export { createApiConfig, readVeryfrontApiProblem } from "./client.ts";
