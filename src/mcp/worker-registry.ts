/** MCP definitions discovered for the source of the current isolated route. */
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import { resource } from "#veryfront/resource/factory.ts";
import { resourcePaths } from "#veryfront/resource/registry.ts";
import { prompt } from "#veryfront/prompt/factory.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  callWorkerHost,
  hasWorkerMCPDiscovery,
} from "#veryfront/security/sandbox/worker-host-call.ts";
import {
  getWorkerPromptRenderResultSchema,
  getWorkerResourceReadResultSchema,
} from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";
import {
  getWorkerMCPPromptsSchema,
  getWorkerMCPResourcesSchema,
  PROJECT_MCP_DISCOVERY_SERVICE,
} from "./worker-registry-protocol.ts";

const getParamsSchema = defineSchema((v) => v.unknown());

/** Request the project's inventory only for routes whose host supplies discovery. */
export async function getWorkerMCPResources() {
  if (!hasWorkerMCPDiscovery()) return [];
  ensureBuiltinSchemaValidator();
  const parsed = getWorkerMCPResourcesSchema().safeParse(
    await callWorkerHost(
      PROJECT_MCP_DISCOVERY_SERVICE,
      { op: "describe-resources" },
    ),
  );
  if (!parsed.success) throw INVALID_ARGUMENT.create({ detail: "Invalid MCP resource inventory" });
  return parsed.data.map(({ id, declaredPattern, filePattern, ...description }) => {
    const definition = resource({
      ...description,
      paramsSchema: getParamsSchema(),
      load: async (params) => {
        const result = getWorkerResourceReadResultSchema().safeParse(
          await callWorkerHost(
            PROJECT_MCP_DISCOVERY_SERVICE,
            { op: "read-resource", id, params },
          ),
        );
        if (!result.success) throw INVALID_ARGUMENT.create({ detail: "Invalid resource result" });
        return result.data.result;
      },
    });
    return [id, {
      ...definition,
      id,
      ...(filePattern === undefined ? {} : {
        [resourcePaths]: { declared: declaredPattern, file: filePattern },
      }),
    }] as const;
  });
}

export async function getWorkerMCPPrompts() {
  if (!hasWorkerMCPDiscovery()) return [];
  ensureBuiltinSchemaValidator();
  const parsed = getWorkerMCPPromptsSchema().safeParse(
    await callWorkerHost(
      PROJECT_MCP_DISCOVERY_SERVICE,
      { op: "describe-prompts" },
    ),
  );
  if (!parsed.success) throw INVALID_ARGUMENT.create({ detail: "Invalid MCP prompt inventory" });
  return parsed.data.map(({ id, description }) =>
    [
      id,
      prompt({
        id,
        description,
        generate: async (variables) => {
          const result = getWorkerPromptRenderResultSchema().safeParse(
            await callWorkerHost(
              PROJECT_MCP_DISCOVERY_SERVICE,
              { op: "render-prompt", id, variables },
            ),
          );
          if (!result.success) throw INVALID_ARGUMENT.create({ detail: "Invalid prompt result" });
          return result.data.content;
        },
      }),
    ] as const
  );
}
