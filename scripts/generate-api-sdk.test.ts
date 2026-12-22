import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  collectOperations,
  generate,
  type KitDocument,
  renderDomain,
} from "./generate-api-sdk.ts";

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

describe("API SDK generation", () => {
  it("emits formatter-stable types for arrays of contract enum unions", async () => {
    const input = kit();
    input.paths["/widgets/{id}"].get!.responses = {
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

  it("generates a method for a newly contracted operation and inherits path parameters", () => {
    const operations = collectOperations(kit());
    assertEquals(operations.length, 1);
    assertEquals(operations[0].parameters[0].name, "id");
    assertStringIncludes(renderDomain("projects", operations), "getWidget:");
    assertStringIncludes(
      renderDomain("projects", operations),
      '"/widgets/{id}"',
    );
  });

  it("rejects missing metadata and unsupported kit versions", () => {
    const input = kit();
    delete input.paths["/widgets/{id}"].get!["x-veryfront-operation"];
    assertThrows(() => collectOperations(input), Error, "metadata");
    input["x-veryfront-kit"].format = 3;
    assertThrows(() => collectOperations(input), Error, "format");
  });

  it("rejects duplicate IDs instead of overwriting methods", () => {
    const input = kit();
    input.paths["/other"] = { get: input.paths["/widgets/{id}"].get };
    assertThrows(() => collectOperations(input), Error, "Duplicate");
  });

  it("accounts for exclusions without exporting them", () => {
    const input = kit();
    input.paths["/widgets/{id}"].get!["x-veryfront-operation"]!.sdk = {
      exclude: "redirect",
      reason: "Browser only",
    };
    const operations = collectOperations(input);
    assertEquals(operations[0].excluded, "Browser only");
    assertEquals(
      renderDomain("projects", operations).includes("getWidget:"),
      false,
    );
  });
});
