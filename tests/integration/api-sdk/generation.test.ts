import { assertEquals } from "#veryfront/testing/assert.ts";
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
