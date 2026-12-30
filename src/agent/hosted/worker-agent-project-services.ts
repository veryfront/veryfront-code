/**
 * Knowledge search and sandbox requests of project code in a project worker.
 *
 * The server sends them with the credential of the run that made the tool
 * call. The worker never sees that credential, and a call without one is
 * refused: nothing here falls back to a credential of the server itself.
 *
 * @module agent/hosted/worker-agent-project-services
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { INVALID_ARGUMENT, PERMISSION_DENIED } from "#veryfront/errors";
import { resolveHostOwnedApiBaseUrl } from "#veryfront/config/host-api-base.ts";
import {
  type ProjectKnowledgeLookupInput,
  type ProjectKnowledgeScopeSelector,
  searchRunProjectKnowledge,
} from "#veryfront/knowledge/index.ts";
import {
  fetchSandboxUrl,
  type HostSandboxResponse,
  resolveSandboxAuthToken,
} from "#veryfront/sandbox/config.ts";
import { getTrustedProjectEnvIdentity } from "#veryfront/server/project-env/storage.ts";
import {
  MAX_PROJECT_WORK_JSON_BYTES,
  type WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { createAgentHostService } from "./worker-agent-host-service.ts";
import {
  AGENT_KNOWLEDGE_SEARCH_SERVICE,
  AGENT_SANDBOX_CANCEL_SERVICE,
  AGENT_SANDBOX_REQUEST_SERVICE,
  getWorkerKnowledgeSearchSchema,
  getWorkerSandboxRequestIdSchema,
  getWorkerSandboxRequestSchema,
} from "./worker-agent-work-protocol.ts";

const runCredential = new AsyncLocalStorage<string | undefined>();
const apply = Reflect.apply;
const run = AsyncLocalStorage.prototype.run;
const getStore = AsyncLocalStorage.prototype.getStore;

/** Bind host service authority without adding it to the authored tool context. */
export function runWithWorkerProjectCredential<T>(token: string | undefined, fn: () => T): T {
  return apply(run, runCredential, [token, fn]) as T;
}

function requireRunCredential(context: ToolExecutionContext | undefined): string {
  const token = apply(getStore, runCredential, []) ?? context?.authToken; // NOSONAR: host-only legacy context read.
  if (typeof token === "string" && token) return token;
  throw PERMISSION_DENIED.create({ detail: "This call has no credential for the project" });
}

/** Search the knowledge of the run's project, whatever project the worker names. */
export async function runWorkerKnowledgeSearch(
  payload: unknown,
  context: ToolExecutionContext | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  const search = getWorkerKnowledgeSearchSchema().safeParse(payload);
  if (!search.success) throw INVALID_ARGUMENT.create({ detail: "Invalid knowledge search" });
  const authToken = requireRunCredential(context);
  const { input, config } = search.data;
  return await searchRunProjectKnowledge(
    {
      input: input as ProjectKnowledgeLookupInput,
      config: {
        contentDir: config.contentDir,
        scope: config.scope as ProjectKnowledgeScopeSelector | undefined,
      },
    },
    { ...context, authToken },
    signal,
  );
}

/** The API address of a sandbox request, which stays below `/sandboxes`. */
function resolveSandboxRequestUrl(path: string): URL {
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
  return url;
}

/** A request may name the run's own project or none. */
function assertOwnProject(url: URL, body: string | undefined, context: ToolExecutionContext): void {
  const named: unknown[] = url.searchParams.getAll("project_reference");
  if (body !== undefined) {
    let fields: unknown;
    try {
      fields = JSON.parse(body);
    } catch {
      throw INVALID_ARGUMENT.create({ detail: "The sandbox request body is not JSON" });
    }
    if (fields !== null && typeof fields === "object" && "project_reference" in fields) {
      named.push(fields.project_reference);
    }
  }
  const identity = getTrustedProjectEnvIdentity();
  const own: unknown[] = [
    context.projectId,
    context.projectSlug,
    // The run's context may have the project's id only.
    identity?.projectId === context.projectId ? identity?.projectSlug : undefined,
  ].filter(Boolean);
  if (named.some((reference) => !own.includes(reference))) {
    throw PERMISSION_DENIED.create({
      detail: "Code in the project worker can only use sandboxes of its own project",
    });
  }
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

/** Requests of one tool call that may be open or cancelled ahead of their start. */
const MAX_SANDBOX_REQUESTS = 10_000;

/** The sandbox services of one tool call. */
export function createWorkerSandboxServices(context: ToolExecutionContext | undefined) {
  // A cancel may arrive before the request it is for.
  const requests = new Map<string, AbortController>();
  const controllerOf = (payload: unknown): AbortController => {
    const id = getWorkerSandboxRequestIdSchema().safeParse(payload);
    if (!id.success || requests.size >= MAX_SANDBOX_REQUESTS) {
      throw INVALID_ARGUMENT.create({ detail: "Invalid sandbox request" });
    }
    const controller = requests.get(id.data.id) ?? new AbortController();
    requests.set(id.data.id, controller);
    return controller;
  };
  return {
    send: async ({ id, request }: { id?: unknown; request?: unknown }, signal: AbortSignal) => {
      const cancelled = controllerOf({ id }).signal;
      try {
        return await runWorkerSandboxRequest(
          request,
          context,
          AbortSignal.any([signal, cancelled]),
        );
      } finally {
        requests.delete(id as string);
      }
    },
    cancel: (payload: unknown) => {
      controllerOf(payload).abort();
      return Promise.resolve(null);
    },
  };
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
  const url = resolveSandboxRequestUrl(path);
  assertOwnProject(url, body, context!);
  const response = await fetchSandboxUrl(url.href, {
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

/**
 * The host services behind knowledge search and the sandbox API. Create them
 * inside the call or run whose private execution authority is bound.
 */
export function createProjectApiServices(
  context: ToolExecutionContext | undefined,
): WorkerHostServices {
  const sandbox = createWorkerSandboxServices(context);
  return {
    [AGENT_KNOWLEDGE_SEARCH_SERVICE]: createAgentHostService((input, signal) =>
      runWorkerKnowledgeSearch(input, context, signal)
    ),
    [AGENT_SANDBOX_REQUEST_SERVICE]: createAgentHostService((input, signal) =>
      sandbox.send(input as Record<string, unknown>, signal)
    ),
    [AGENT_SANDBOX_CANCEL_SERVICE]: createAgentHostService(sandbox.cancel),
  };
}
