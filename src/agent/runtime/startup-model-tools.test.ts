import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { markTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import { startupModelTools } from "./startup-model-tools.ts";

const name = "veryfront__update_file";
const startup = new Set([name]);

function updateFile(): ToolDefinition {
  return markTrustedPlatformPolicyToolDefinition({
    name,
    description: "Save a file to the selected branch.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Deprecated: use file_path." },
        project_reference: { type: "string" },
        branch: { type: "string" },
        file_path: { type: "string", minLength: 1, description: "Target file" },
        content: { type: "string" },
        str_replace: {
          type: "object",
          properties: { old: { type: "string" }, new: { type: "string" } },
          required: ["old", "new"],
          additionalProperties: false,
        },
        expected_checksum: { type: "string" },
        expected_version_id: { type: "string" },
      },
      required: ["file_path"],
    },
  });
}

it("keeps required arguments, nested constraints and write guards on the model tool", () => {
  const full = updateFile();
  const [model] = startupModelTools([full], startup);
  assertEquals(model!.parameters, {
    type: "object",
    additionalProperties: false,
    required: ["file_path"],
    properties: {
      project_reference: { type: "string", description: "Project ID or slug unless scoped." },
      branch: { type: "string" },
      file_path: { type: "string", minLength: 1 },
      content: { type: "string" },
      str_replace: {
        type: "object",
        properties: { old: { type: "string" }, new: { type: "string" } },
        required: ["old", "new"],
        additionalProperties: false,
      },
      expected_checksum: { type: "string" },
      expected_version_id: { type: "string" },
    },
  });
  assertEquals(full.parameters.properties!.path!.type, "string");
});

it("leaves eager maps, later discoveries, untrusted names and other tools alone", () => {
  const api = updateFile();
  const project = { ...api };
  const studio = markTrustedPlatformPolicyToolDefinition({
    ...api,
    name: "veryfront__studio_open_project",
  });
  assertStrictEquals(startupModelTools([api], undefined)[0], api);
  assertStrictEquals(startupModelTools([api], new Set())[0], api);
  assertStrictEquals(startupModelTools([project], startup)[0], project);
  assertStrictEquals(startupModelTools([studio], new Set([studio.name]))[0], studio);
});

it("falls back to the catalog for required aliases, alternate constraints and legacy paths", () => {
  const required = updateFile();
  required.parameters.required = ["path"];
  const conditional = updateFile();
  conditional.parameters.anyOf = [{ required: ["path"] }, { required: ["file_path"] }];
  const legacy = updateFile();
  legacy.parameters.properties = { path: { type: "string" }, content: { type: "string" } };
  legacy.parameters.required = ["path", "content"];
  const changed = updateFile();
  changed.parameters.properties!.file_path!.description = "Deprecated: use path instead.";
  const extended = updateFile();
  extended.parameters.properties!.source = { type: "string" };
  for (const tool of [required, conditional, legacy, changed, extended]) {
    assertStrictEquals(startupModelTools([tool], startup)[0], tool);
  }
});
