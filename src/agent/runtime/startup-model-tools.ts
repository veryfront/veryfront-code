import { mapPrivateArray, somePrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { privateTextStartsWith } from "#veryfront/security/private-text.ts";
import type { ToolDefinition } from "#veryfront/tool";
import type { JsonSchema } from "#veryfront/tool/schema";
import { hasTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";

// Keep cross-field rules here. Types, bounds, defaults and nested inputs come from the API.
const guides: Record<string, { description: string; fields: string[] }> = {
  veryfront__list_files: {
    description: "List project files by glob pattern on one branch, environment or release.",
    fields: [
      "branch",
      "environment",
      "release",
      "pattern",
      "cursor",
      "limit",
      "sort_by",
      "sort_order",
      "project_reference",
    ],
  },
  veryfront__get_file: {
    description:
      "Read file_path on one branch, environment or release. Use offset and max_chars or page_from through page_to (up to 20 pages).",
    fields: [
      "branch",
      "environment",
      "release",
      "file_path",
      "offset",
      "max_chars",
      "page_from",
      "page_to",
      "project_reference",
    ],
  },
  veryfront__create_file: {
    description: "Create a project file on a branch. Fails if the path exists.",
    fields: ["branch", "path", "content", "project_reference"],
  },
  veryfront__update_file: {
    description:
      "Save file_path on a branch with content or one exact str_replace. Use the current checksum or version to guard a full rewrite.",
    fields: [
      "branch",
      "file_path",
      "content",
      "str_replace",
      "expected_checksum",
      "expected_version_id",
      "project_reference",
    ],
  },
  veryfront__list_agents: {
    description: "List agents defined in this project on a branch or environment.",
    fields: ["branch", "environment", "project_reference"],
  },
  veryfront__get_agent: {
    description:
      "Read an agent card by ID from list_agents on a branch or environment. Use get_agent_source for instructions.",
    fields: ["branch", "environment", "agent_id", "project_reference"],
  },
  veryfront__get_run: {
    description: "Get status, errors, timing, cumulative usage and cost by run ID.",
    fields: ["run_id"],
  },
  veryfront__list_project_members: {
    description:
      "List project members and account owners and admins with effective roles and capabilities.",
    fields: ["limit", "cursor", "project_reference"],
  },
  veryfront__list_uploads: {
    description:
      'List uploads and folders by path and query. Recursive expands folders. Filter files with content_type, e.g. ["image/*"].',
    fields: [
      "path",
      "query",
      "recursive",
      "content_type",
      "cursor",
      "limit",
      "sort_by",
      "sort_order",
      "project_reference",
    ],
  },
  veryfront__ingest_knowledge: {
    description:
      "Index uploads from project-visible folders or up to 20 saved knowledge Markdown files. Send upload_ids or paths, never both. Reuse an idempotency key for retries.",
    fields: ["upload_ids", "paths", "idempotency_key", "project_reference"],
  },
  veryfront__search_integrations: {
    description:
      "Find an app by name or task. Returns connected tools or a Connect card for an unconnected app.",
    fields: ["query", "project_reference"],
  },
};

const rootKeys = createPrivateSet([
  "type",
  "$schema",
  "description",
  "properties",
  "required",
  "additionalProperties",
]);
const hasOwn = Object.hasOwn;
const keys = Object.keys;
const apply = Reflect.apply;
const setHas = Set.prototype.has;

function compactProperty(key: string, field: JsonSchema): JsonSchema {
  const compact = { ...field };
  delete compact.description;
  if (key === "project_reference") compact.description = "Project ID or slug unless scoped.";
  if (key === "cursor") compact.description = "Copy page_info.next unchanged.";
  return compact;
}

function currentProperties(
  schema: JsonSchema,
  expected: readonly string[],
): Record<string, JsonSchema> | undefined {
  const fields = schema.properties;
  if (schema.type !== "object" || !fields || schema.additionalProperties !== false) return;
  if (somePrivateArray(keys(schema), (key) => !rootKeys.has(key))) return;

  // Keep the full schema if the catalog changed which arguments are current.
  const properties: Record<string, JsonSchema> = Object.create(null);
  for (const key of keys(fields)) {
    const field = fields[key];
    if (!field || typeof field !== "object") return;
    if (
      typeof field.description === "string" &&
      privateTextStartsWith(field.description, "Deprecated:")
    ) {
      if (schema.required && somePrivateArray(schema.required, (name) => name === key)) return;
      continue;
    }
    properties[key] = compactProperty(key, field);
  }
  if (
    keys(properties).length !== expected.length ||
    somePrivateArray(expected, (key) => !hasOwn(properties, key))
  ) return;
  return properties;
}

function startupModelTool(tool: ToolDefinition): ToolDefinition {
  if (!hasOwn(guides, tool.name) || !hasTrustedPlatformPolicyToolDefinition(tool)) return tool;
  const guide = guides[tool.name]!;
  const schema = tool.parameters;
  const properties = currentProperties(schema, guide.fields);
  if (!properties) return tool;
  const parameters = { ...schema, properties };
  delete parameters.description;
  return { ...tool, description: guide.description, parameters };
}

/** Project startup tools only for the provider. Keep the original definitions for execution. */
export function startupModelTools(
  tools: ToolDefinition[],
  startup: ReadonlySet<string> | undefined,
): ToolDefinition[] {
  return startup
    ? mapPrivateArray(
      tools,
      (tool) => apply(setHas, startup, [tool.name]) ? startupModelTool(tool) : tool,
    )
    : tools;
}
