/**
 * Knowledge search and sandbox requests of project code in a project worker.
 *
 * The server sends them with the credential of the run that made the tool
 * call. The worker never sees that credential, and a call without one is
 * refused: nothing here falls back to a credential of the server itself.
 *
 * @module agent/hosted/worker-agent-project-services
 */

import { INVALID_ARGUMENT, PERMISSION_DENIED } from "#veryfront/errors";
import { resolveHostOwnedApiBaseUrl } from "#veryfront/config/host-api-base.ts";
import {
  type ProjectKnowledgeLookupInput,
  type ProjectKnowledgeScopeSelector,
  searchProjectKnowledge,
} from "#veryfront/knowledge/index.ts";
import {
  fetchSandboxUrl,
  type HostSandboxResponse,
  resolveSandboxAuthToken,
} from "#veryfront/sandbox/config.ts";
import { MAX_PROJECT_WORK_JSON_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import {
  getWorkerKnowledgeSearchSchema,
  getWorkerSandboxRequestSchema,
} from "./worker-agent-work-protocol.ts";

function requireRunCredential(context: ToolExecutionContext | undefined): string {
  if (typeof context?.authToken === "string" && context.authToken) return context.authToken;
  throw PERMISSION_DENIED.create({ detail: "This tool call has no credential for the project" });
}

/** Search the knowledge of the run's project, whatever project the worker names. */
export async function runWorkerKnowledgeSearch(
  payload: unknown,
  context: ToolExecutionContext | undefined,
): Promise<unknown> {
  const search = getWorkerKnowledgeSearchSchema().safeParse(payload);
  if (!search.success) throw INVALID_ARGUMENT.create({ detail: "Invalid knowledge search" });
  requireRunCredential(context);
  const { input, config } = search.data;
  return await searchProjectKnowledge(input as ProjectKnowledgeLookupInput, {
    contentDir: config.contentDir,
    scope: config.scope as ProjectKnowledgeScopeSelector | undefined,
  }, context);
}

/** The API address of a sandbox request, which stays below `/sandboxes`. */
function resolveSandboxRequestUrl(path: string): string {
  const base = resolveHostOwnedApiBaseUrl().replace(/\/+$/, "");
  const root = new URL(`${base}/sandboxes`);
  const url = new URL(`${base}${path}`);
  if (
    !path.startsWith("/sandboxes") || url.origin !== root.origin || url.username || url.password ||
    (url.pathname !== root.pathname && !url.pathname.startsWith(`${root.pathname}/`)) ||
    // An API may decode these after it matched the route.
    /%2f|%5c|%2e|\\/i.test(url.pathname)
  ) {
    throw INVALID_ARGUMENT.create({ detail: "Invalid sandbox request path" });
  }
  return url.href;
}

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  // Leaving the loop early cancels the body.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_PROJECT_WORK_JSON_BYTES) {
      throw INVALID_ARGUMENT.create({ detail: "The sandbox response is too large" });
    }
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** Send one sandbox API request as the run. */
export async function runWorkerSandboxRequest(
  payload: unknown,
  context: ToolExecutionContext | undefined,
  signal: AbortSignal,
): Promise<HostSandboxResponse> {
  const request = getWorkerSandboxRequestSchema().safeParse(payload);
  if (!request.success) throw INVALID_ARGUMENT.create({ detail: "Invalid sandbox request" });
  const { method, path, body } = request.data;
  const authToken = requireRunCredential(context);
  const response = await fetchSandboxUrl(resolveSandboxRequestUrl(path), {
    method,
    headers: {
      Authorization: `Bearer ${resolveSandboxAuthToken({ authToken })}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body,
    signal,
  });
  return {
    status: response.status,
    contentType: response.headers.get("Content-Type"),
    body: await readBoundedText(response),
  };
}
