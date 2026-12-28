import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { generate, type KitDocument } from "../../../scripts/generate-api-sdk.ts";

function kit(): KitDocument {
  return {
    openapi: "3.1.0",
    info: { title: "SDK fixture", version: "1" },
    "x-veryfront-kit": { format: 2 },
    paths: {
      "/widgets/{id}": {
        parameters: [{ in: "path", name: "id", required: true }],
        get: {
          operationId: "getWidget",
          "x-veryfront-operation": { domain: "projects", audience: "public" },
        },
      },
    },
  };
}

describe("SDK reference", () => {
  it("lists every public API module and its client entry points", async () => {
    const root = new URL("../../../", import.meta.url);
    const config = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    const reference = await Deno.readTextFile(
      new URL("docs/api-reference/veryfront/api.md", root),
    );
    for (const path of Object.keys(config.exports)) {
      if (path.startsWith("./api/")) {
        assertStringIncludes(reference, `### \`veryfront${path.slice(1)}\``);
      }
    }
    assertStringIncludes(reference, 'import { createAgentsApi } from "veryfront/api/agents"');
    assertStringIncludes(reference, "| `createApiConfig`");
    assertStringIncludes(reference, "| `readVeryfrontApiProblem`");
  });
});

describe("SDK formatter integration", () => {
  it("emits formatter-stable types for arrays of contract enum unions", async () => {
    const input = kit();
    input.paths["/widgets/{id}"]!.get!.responses = {
      "200": {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                capabilities: {
                  type: "array",
                  items: {
                    type: "string",
                    enum: Array.from(
                      { length: 40 },
                      (_, i) => `project.capability${i}`,
                    ),
                  },
                },
              },
            },
          },
        },
      },
    };
    const source = (await generate(input)).get("contract/api.generated.ts")!;
    const child = new Deno.Command(Deno.execPath(), {
      args: ["fmt", "--ext=ts", "-"],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(source));
    await writer.close();
    const result = await child.output();
    assertEquals(result.success, true);
    assertEquals(new TextDecoder().decode(result.stdout), source);
  });
});

describe("pinned SDK schedule contract", () => {
  it("keeps source schedule linkage, cron and health in the pinned contract", async () => {
    const kit = JSON.parse(
      await Deno.readTextFile(
        new URL("../../../src/api/contract/openapi.sdk.json", import.meta.url),
      ),
    );
    const item = kit.paths["/projects/{project_reference}/source-schedules"].get
      .responses[200].content["application/json"].schema.properties.data.items;
    assertEquals(item.properties.materialized_schedule_id.type, ["string", "null"]);
    assert(!item.required.includes("materialized_schedule_id"));
    assertEquals(item.properties.cron.type, "string");
    assertEquals(item.properties.health.properties.max_staleness_seconds.type, "integer");
    const responses = kit.paths["/projects/{project_reference}/schedules"].post.responses;
    assertEquals(
      responses[200].content["application/json"].schema,
      responses[201].content["application/json"].schema,
    );
  });
});

describe("pinned SDK worker snapshots", () => {
  it("keeps all snapshot aliases optional on numeric and exact claims and renewals", async () => {
    const kit = JSON.parse(
      await Deno.readTextFile(
        new URL("../../../src/api/contract/openapi.sdk.json", import.meta.url),
      ),
    );
    for (
      const route of ["claim", "claim/exact", "runs/{run_id}/lease", "runs/{run_id}/lease/exact"]
    ) {
      const response = kit.paths[`/agent-workers/workers/{worker_id}/${route}`].post.responses[200];
      const snapshot =
        response.content["application/json"].schema.properties.run.properties.request_snapshot;
      assertEquals(snapshot.required, ["messages", "agentSource"]);
      const legacy = Object.keys(snapshot.properties).filter((key) => /[A-Z]/.test(key));
      assertEquals(legacy.length, 16);
      for (const key of legacy) {
        const alias = key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
        assert(Object.hasOwn(snapshot.properties, alias), `${route} is missing ${alias}`);
        // openapi-typescript treats a defaulted response property as required.
        assert(!Object.hasOwn(snapshot.properties[alias], "default"), `${route} defaults ${alias}`);
        const expected = structuredClone(snapshot.properties[key]);
        if (key === "integrationConnectionBindings") {
          assertEquals(expected.default, []);
          delete expected.default;
        }
        if (key === "agentConfig") {
          // The alias comes from a newer API schema than the pinned camelCase field.
          const approval = snapshot.properties[alias].properties.toolApproval;
          assertEquals(approval.type, "array");
          assertEquals(approval.items.required, ["approvers"]);
          expected.properties.toolApproval = approval;
        }
        assertEquals(snapshot.properties[alias], expected, `${route} schema for ${alias}`);
      }
    }
  });
});
