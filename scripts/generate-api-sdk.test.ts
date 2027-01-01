import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  collectOperations,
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
          "x-canonical-documentation": { domain: "projects" },
        },
      },
    },
  };
}

describe("API SDK generation", () => {
  it("groups public methods by the reference area instead of the legacy SDK module", () => {
    const input = kit();
    input.paths["/widgets/{id}"].get!["x-veryfront-operation"]!.domain =
      "runtime";
    input.paths["/widgets/{id}"].get!["x-canonical-documentation"]!.domain =
      "runs-automation";
    const operations = collectOperations(input);
    assertEquals(operations[0].domain, "runs-automation");
    assertStringIncludes(
      renderDomain("runs-automation", operations),
      "createRunsAutomationApi",
    );
    assertStringIncludes(
      renderDomain("runs-automation", operations),
      "getWidget:",
    );
    assertEquals(
      renderDomain("runtime", operations).includes("getWidget:"),
      false,
    );
  });

  it("rejects a public operation without a valid reference area", () => {
    for (const domain of [undefined, "", "Runs and automation"]) {
      const input = kit();
      input.paths["/widgets/{id}"].get!["x-canonical-documentation"] = {
        domain,
      };
      assertThrows(() => collectOperations(input), Error, "reference area");
    }
  });

  it("keeps internal operations separate without requiring public reference metadata", () => {
    const input = kit();
    input["x-veryfront-internal"] = {
      paths: {
        "/internal": {
          post: {
            operationId: "createInternalWidget",
            "x-veryfront-operation": {
              domain: "runtime",
              audience: "internal",
            },
          },
        },
      },
    };
    const operation = collectOperations(input).find((op) => op.internal)!;
    assertEquals(operation.domain, "runtime");
    assertEquals(operation.id, "createInternalWidget");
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

  it("marks a deprecated operation with the replacement the contract names", () => {
    const input = kit();
    const operation = input.paths["/widgets/{id}"].get!;
    operation.deprecated = true;
    operation.description =
      "List widgets.\n\n**Deprecated.** Renamed by the widgets domain contract.\nUse List gadgets (`listGadgets`) instead.";
    const operations = collectOperations(input);
    assertEquals(
      operations[0].deprecated,
      "Renamed by the widgets domain contract. Use List gadgets (`listGadgets`) instead.",
    );
    assertStringIncludes(
      renderDomain("projects", operations),
      "/** @deprecated Renamed by the widgets domain contract. Use List gadgets (`listGadgets`) instead. */",
    );
  });

  it("still tags a deprecated operation whose description omits the note", () => {
    const input = kit();
    input.paths["/widgets/{id}"].get!.deprecated = true;
    const operations = collectOperations(input);
    assertEquals(operations[0].deprecated, "This operation is deprecated.");
    assertStringIncludes(renderDomain("projects", operations), "@deprecated");
  });

  it("leaves a supported operation untagged", () => {
    const operations = collectOperations(kit());
    assertEquals(operations[0].deprecated, undefined);
    assertEquals(
      renderDomain("projects", operations).includes("@deprecated"),
      false,
    );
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

it("rejects parameter locations and styles the transport cannot serialize", () => {
  for (
    const parameter of [
      { in: "cookie", name: "session" },
      { in: "query", name: "filter", style: "deepObject" },
      { in: "path", name: "id", style: "matrix" },
      { in: "header", name: "tags", style: "form" },
    ]
  ) {
    const input = kit();
    input.paths["/widgets/{id}"].get!.parameters = [parameter];
    assertThrows(
      () => collectOperations(input),
      Error,
      "Unsupported parameter",
    );
  }
});

it("retains response representations and REST explicit-main query mappings", () => {
  const input = kit();
  const operation = input.paths["/widgets/{id}"].get!;
  operation.operationId = "listEmbeddings";
  operation.responses = {
    "200": {
      content: { "application/json": {}, "application/octet-stream": {} },
    },
  };
  const operations = collectOperations(input);
  assertEquals(operations[0].responseMedia, [
    "application/json",
    "application/octet-stream",
  ]);
  assertEquals(operations[0].nullQueryDefaults, {
    branch_id: { environment: "PREVIEW" },
  });
  assertStringIncludes(renderDomain("projects", operations), '"responseMedia"');
  assertStringIncludes(
    renderDomain("projects", operations),
    '"nullQueryDefaults"',
  );
  operation.operationId = "getChunkEmbedding";
  assertEquals(collectOperations(input)[0].nullQueryDefaults, {
    branch_id: { environment: "PREVIEW" },
  });
});
