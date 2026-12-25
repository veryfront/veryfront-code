import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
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

// Current argument names from a hosted project greeting, without values or deprecated aliases.
const startupFields = {
  create_file: "path branch content project_reference",
  get_agent: "branch agent_id environment project_reference",
  get_file:
    "branch offset page_to release file_path max_chars page_from environment project_reference",
  get_run: "run_id",
  ingest_knowledge: "paths upload_ids idempotency_key project_reference",
  list_agents: "branch environment project_reference",
  list_files:
    "limit branch cursor pattern release sort_by sort_order environment project_reference",
  list_project_members: "limit cursor project_reference",
  list_uploads:
    "path limit query cursor sort_by recursive sort_order content_type project_reference",
  search_integrations: "query project_reference",
  update_file:
    "branch content file_path str_replace expected_checksum project_reference expected_version_id",
};

for (const [id, fields] of Object.entries(startupFields)) {
  it(`compacts the hosted ${id} arguments and preserves usage guidance`, () => {
    const name = `veryfront__${id}`;
    const properties = Object.fromEntries(
      fields.split(" ").map((field) => [field, { description: "Full catalog prose" }]),
    );
    const full = markTrustedPlatformPolicyToolDefinition({
      name,
      description: "Full catalog description",
      parameters: { type: "object", properties, additionalProperties: false },
    });
    const [model] = startupModelTools([full], new Set([name]));
    assert(model && model.description !== full.description);
    assertEquals(Object.keys(model.parameters.properties!), Object.keys(properties));
    if (id === "list_uploads") assert(model.description?.includes("image/*"));
    if (id === "ingest_knowledge") {
      assert(model.description?.includes("project-visible"));
      assert(model.description?.includes("20 saved knowledge Markdown"));
    }
  });
}
