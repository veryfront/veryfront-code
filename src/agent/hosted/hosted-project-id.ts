/**
 * The one form of "no project" in hosted runs. An account chat has no current
 * project, and the paths that carry one spell that as `null`, `undefined` or
 * the `""` a task context uses. Compare and test project ids only after
 * `hostedProjectIdOrNull`, so every spelling of "no project" is `null`.
 *
 * @module agent/hosted/hosted-project-id
 */

import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";

/** A project id, or `null` for every spelling of "no project". */
export function hostedProjectIdOrNull(projectId: string | null | undefined): string | null {
  return typeof projectId === "string" && projectId.length > 0 ? projectId : null;
}

/**
 * The project a run's credentials bind to: the request's current project, or,
 * for a request with none (an account chat), the run's own project that its
 * writer token verified for.
 */
export function hostedRunProjectId(
  request: Pick<ParsedHostedChatRequest, "projectId" | "serverResolvedRunProjectId">,
): string | null {
  return hostedProjectIdOrNull(request.projectId) ??
    hostedProjectIdOrNull(request.serverResolvedRunProjectId);
}
