/** MCP discovery and invocation for the project source admitted for one route. */
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import {
  isRegistryScopeForProject,
  tryGetRegistryScopeId,
} from "#veryfront/cache/cache-key-builder.ts";
import { INITIALIZATION_ERROR, INVALID_ARGUMENT } from "#veryfront/errors";
import { assertMCPDiscoveryAvailable } from "#veryfront/mcp/registry.ts";
import { getWorkerMCPCallSchema } from "#veryfront/mcp/worker-registry-protocol.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { resourcePaths } from "#veryfront/resource/registry.ts";
import type { Resource } from "#veryfront/resource";
import { readWorkerResource } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import {
  isAgentIsolationEnabled,
  runWithImmediateWorkerAdmission,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import type { HandlerContext } from "../../types.ts";
import { ensureProjectDiscovery } from "./project-discovery.ts";

function describeResource([id, resource]: [string, Resource]) {
  const paths = (resource as Resource & {
    [resourcePaths]?: { declared?: string; file: string };
  })[resourcePaths];
  return {
    id,
    description: resource.description,
    pattern: resource.pattern,
    ...(resource.title === undefined ? {} : { title: resource.title }),
    ...(paths?.declared === undefined ? {} : { declaredPattern: paths.declared }),
    ...(paths === undefined ? {} : { filePattern: paths.file }),
  };
}

function boundedInventory(value: unknown) {
  const snapshot = snapshotBoundedJsonValue(value);
  if (!snapshot.success) {
    throw INVALID_ARGUMENT.create({ detail: "MCP inventory exceeds the size limit" });
  }
  return snapshot.value;
}

/** Bind the service to the request's source scope, never to an identity supplied by its worker. */
export function createProjectMCPDiscoveryService(
  ctx: HandlerContext,
): WorkerHostServices[string] | undefined {
  if (!isAgentIsolationEnabled()) return undefined;
  const scope = tryGetRegistryScopeId();
  const projectId = ctx.projectId ?? ctx.projectSlug;
  const runInRequestContext = AsyncLocalStorage.snapshot();
  let requestedDiscovery: ReturnType<typeof ensureProjectDiscovery> | undefined;
  return (payload, { signal }) =>
    runInRequestContext(runWithImmediateWorkerAdmission, async () => {
      if (
        tryGetRegistryScopeId() !== scope ||
        (scope === null
          ? ctx.isLocalProject !== true
          : !projectId || !isRegistryScopeForProject(scope, projectId))
      ) {
        throw INITIALIZATION_ERROR.create({
          detail: "MCP discovery requires the project's source scope",
        });
      }
      const input = snapshotBoundedJsonValue(payload);
      if (!input.success) {
        throw INVALID_ARGUMENT.create({ detail: "Invalid MCP discovery request" });
      }
      const parsed = getWorkerMCPCallSchema().safeParse(input.value);
      if (!parsed.success) {
        throw INVALID_ARGUMENT.create({ detail: "Invalid MCP discovery request" });
      }
      signal.throwIfAborted();
      // Inventory and subsequent reads of one request must use the same source snapshot.
      requestedDiscovery ??= ensureProjectDiscovery(ctx, () => {
        signal.throwIfAborted();
        return Promise.resolve();
      });
      const discovery = await requestedDiscovery;
      signal.throwIfAborted();
      const call = parsed.data;
      switch (call.op) {
        case "describe-resources":
          assertMCPDiscoveryAvailable("resource", discovery);
          return boundedInventory(
            [...discovery.resources].filter(([, value]) => value.mcp?.enabled !== false).map(
              describeResource,
            ),
          );
        case "describe-prompts":
          assertMCPDiscoveryAvailable("prompt", discovery);
          return boundedInventory(
            [...discovery.prompts].filter(([, value]) => value.mcp?.enabled !== false).map((
              [id, value],
            ) => ({ id, description: value.description })),
          );
        case "read-resource": {
          assertMCPDiscoveryAvailable("resource", discovery);
          const resource = discovery.resources.get(call.id);
          if (!resource || resource.mcp?.enabled === false) {
            throw INVALID_ARGUMENT.create({ detail: "Resource not found" });
          }
          return { result: await readWorkerResource(resource, call.params, signal) };
        }
        case "render-prompt": {
          assertMCPDiscoveryAvailable("prompt", discovery);
          const prompt = discovery.prompts.get(call.id);
          if (!prompt || prompt.mcp?.enabled === false) {
            throw INVALID_ARGUMENT.create({ detail: "Prompt not found" });
          }
          return { content: await prompt.getContent(call.variables, { signal }) };
        }
      }
    });
}
