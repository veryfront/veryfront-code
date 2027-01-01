/** Request-scoped access to a project's discovered MCP definitions. */
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import { JSON_VALUE_MAX_STRING_BYTES } from "#veryfront/schemas/json-value.ts";

export const PROJECT_MCP_DISCOVERY_SERVICE = "project-mcp-discovery";

export const getWorkerMCPCallSchema = defineSchema((v) =>
  v.discriminatedUnion("op", [
    v.object({ op: v.literal("describe-resources") }).strict(),
    v.object({ op: v.literal("describe-prompts") }).strict(),
    v.object({
      op: v.literal("read-resource"),
      id: v.string().min(1).max(4096),
      params: getJsonValueSchema(),
    }).strict(),
    v.object({
      op: v.literal("render-prompt"),
      id: v.string().min(1).max(4096),
      variables: v.record(v.string(), getJsonValueSchema()).optional(),
    }).strict(),
  ])
);

export const getWorkerMCPResourcesSchema = defineSchema((v) =>
  v.array(
    v.object({
      id: v.string().min(1).max(4096),
      description: v.string().max(JSON_VALUE_MAX_STRING_BYTES),
      title: v.string().max(JSON_VALUE_MAX_STRING_BYTES).optional(),
      pattern: v.string().max(4096),
      declaredPattern: v.string().max(4096).optional(),
      filePattern: v.string().max(4096).optional(),
    }).strict(),
  ).max(4096)
);

export const getWorkerMCPPromptsSchema = defineSchema((v) =>
  v.array(
    v.object({
      id: v.string().min(1).max(4096),
      description: v.string().max(JSON_VALUE_MAX_STRING_BYTES),
    }).strict(),
  ).max(4096)
);
