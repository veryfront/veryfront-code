/**
 * The vendored Runs target contract types retain their
 * maintained API source, with every artifact hash verified.
 */
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import type { components } from "../../../src/runs/contract/runs-api.generated.ts";
import { RUNS_OPERATIONS } from "../../../src/runs/target/operations.ts";
import { RUNS_OPERATION_FIXTURES } from "../../../src/runs/contract/runs-fixtures.generated.ts";
import { RUNS_RESPONSE_SCHEMAS } from "../../../src/runs/contract/runs-response-schemas.generated.ts";
import {
  extractRunsFixtures,
  extractRunsResponseSchemas,
  generateRunsFixtures,
  RUNS_RESPONSE_SCHEMA_ROOTS,
} from "../../../scripts/generate-runs-fixtures.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { toFileUrl } from "#std/path";

const contractDir = new URL("../../../src/runs/contract/", import.meta.url);

async function sha256(file: string): Promise<string> {
  const bytes = await Deno.readFile(new URL(file, contractDir));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("Runs target contract types", () => {
  it("declares authoritative final text only for completed finalization", async () => {
    const document = JSON.parse(
      await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
    );
    const [completed, failed] = document.components.schemas.FinalizeRunRequest.oneOf;
    const request = {
      status: "completed",
      final_text: "",
    } satisfies components["schemas"]["FinalizeRunRequest"];
    assertEquals(request.final_text, "");
    assertEquals(completed.properties.final_text?.type, "string");
    assertEquals(completed.required.includes("final_text"), false);
    assertEquals(failed.properties.final_text, undefined);
    assertEquals(completed.additionalProperties, false);
  });

  it("generates the SDK's response validation schemas from the pinned document", async () => {
    const document = JSON.parse(
      await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
    );
    assertEquals<unknown>(extractRunsResponseSchemas(document), RUNS_RESPONSE_SCHEMAS);
    const inputRequest = document.components.schemas.InputRequest.properties;
    assertEquals(inputRequest.can_respond.type, "boolean");
    assertEquals(
      inputRequest.delegated_action.$ref,
      "#/components/schemas/InputRequestDelegatedAction",
    );
    const run = document.components.schemas.Run.properties;
    assertEquals(run.runtime_completed_at.format, "date-time");
    assertEquals(run.execution.properties.runtime_instance.required, ["id", "mode"]);
    delete document.components.schemas.InputRequestDelegatedAction;
    let missing = "";
    try {
      extractRunsResponseSchemas(document);
    } catch (error) {
      missing = (error as Error).message;
    }
    assertEquals(missing, "Missing contract schema InputRequestDelegatedAction");
  });

  it("covers native and canonical event representations in the maintained contract", async () => {
    const document = JSON.parse(
      await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
    );
    for (const route of ["/runs/{run_id}/events", "/runs/{run_id}/stream"]) {
      const parameters = document.paths[route].get.parameters;
      assertEquals(
        parameters.some((parameter: { name: string }) => parameter.name === "event_representation"),
        true,
      );
    }
    assertEquals(Object.hasOwn(RUNS_RESPONSE_SCHEMAS, "ListRunEventsResponse"), true);
    assertEquals(Object.hasOwn(RUNS_RESPONSE_SCHEMAS, "TargetRunEventsResponse"), true);
  });

  it("validates the response component of every event read in the maintained contract", async () => {
    const document = JSON.parse(
      await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
    );
    const eventReads: string[] = [];
    for (const [route, item] of Object.entries<Record<string, unknown>>(document.paths)) {
      if (!/\/(?:events|snapshot|event-types)(?:\/|$)/.test(route)) continue;
      const operation = item.get as
        | { responses: Record<string, { content?: Record<string, { schema: unknown }> }> }
        | undefined;
      const schema = operation?.responses["200"]?.content?.["application/json"]?.schema;
      if (schema === undefined) continue;
      const references = JSON.stringify(schema).match(/#\/components\/schemas\/\w+/g) ?? [];
      eventReads.push(...references.map((reference) => reference.split("/").pop()!));
    }
    assertEquals(eventReads.toSorted(), [
      "ExactRunEvent",
      "ExactRunEventsResponse",
      "ListRunEventTypesResponse",
      "ListRunEventsResponse",
      "RunEvent",
      "RunEventSnapshot",
      "RunEventSummary",
      "TargetRunEvent",
      "TargetRunEventsResponse",
    ]);
    for (const name of eventReads) {
      assertEquals(RUNS_RESPONSE_SCHEMA_ROOTS.includes(name as never), true, name);
    }
  });

  it("keeps contract examples out of the handwritten SDK helper", async () => {
    const helper = await Deno.readTextFile(
      new URL("../../../src/runs/target/client.test-helpers.ts", import.meta.url),
    );
    assertEquals((helper.match(/"title": "Summarize text"/g) ?? []).length, 0);
  });
  it("regenerates the fixtures the SDK consumes from the pinned examples", async () => {
    const document = JSON.parse(
      await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
    );
    assertEquals<unknown>(
      extractRunsFixtures(document, new Set(Object.keys(RUNS_OPERATIONS))),
      RUNS_OPERATION_FIXTURES,
    );
    document.paths["/runs/{run_id}"].get.responses["200"].content["application/json"]
      .examples.example.value.title = "Updated contract example";
    const regenerated = extractRunsFixtures(document, new Set(Object.keys(RUNS_OPERATIONS)));
    assertEquals(
      (regenerated.getRun!.response.body as { title: string }).title,
      "Updated contract example",
    );
  });

  it("refreshes every artifact hash when regenerating an upgraded contract", async () => {
    await withTempDir(async (path) => {
      const directory = new URL("./", toFileUrl(`${path}/`));
      const document = JSON.parse(
        await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
      );
      document.paths["/runs/{run_id}"].get.responses["200"].content["application/json"]
        .examples.example.value.title = "Regenerated example from upgraded contract";
      await Deno.writeTextFile(new URL("openapi.target.json", directory), JSON.stringify(document));
      await Deno.writeTextFile(
        new URL("runs-api.generated.ts", directory),
        "export type UpgradedContract = string;\n",
      );
      await Deno.writeTextFile(
        new URL("pin.json", directory),
        JSON.stringify({ files: { "runs-api.generated.ts": "old-type-hash" } }),
      );
      await generateRunsFixtures(directory);
      const pin = JSON.parse(await Deno.readTextFile(new URL("pin.json", directory)));
      for (
        const file of [
          "runs-api.generated.ts",
          "openapi.target.json",
          "runs-fixtures.generated.ts",
          "runs-response-schemas.generated.ts",
        ]
      ) {
        const bytes = await Deno.readFile(new URL(file, directory));
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
        assertEquals(pin.files[file], expected, file);
      }
      assertStringIncludes(
        await Deno.readTextFile(new URL("runs-fixtures.generated.ts", directory)),
        "Regenerated example from upgraded contract",
      );
    });
  });

  it("keeps en and em dashes out of the vendored contract copy", async () => {
    // Public API copy writes ranges in ASCII ("1 to 500"). Check the raw bytes so a
    // JSON or TypeScript escape of either dash fails as well as the character itself.
    const dash = /[–—]|\\u201[34]/i;
    const offenders: string[] = [];
    const scanned: string[] = [];
    async function scan(directory: URL, prefix: string): Promise<void> {
      for await (const entry of Deno.readDir(directory)) {
        const name = `${prefix}${entry.name}`;
        if (entry.isDirectory) {
          await scan(new URL(`${entry.name}/`, directory), `${name}/`);
          continue;
        }
        if (!entry.isFile) continue;
        scanned.push(name);
        const text = await Deno.readTextFile(new URL(entry.name, directory));
        text.split("\n").forEach((line, index) => {
          if (dash.test(line)) offenders.push(`${name}:${index + 1}`);
        });
      }
    }
    await scan(contractDir, "");
    assertEquals(scanned.includes("openapi.target.json"), true);
    assertEquals(offenders, []);
  });

  it("matches the maintained API source and generated artifact hashes, byte for byte", async () => {
    const pin = JSON.parse(await Deno.readTextFile(new URL("pin.json", contractDir))) as {
      contract: string;
      source: { commit: string; sourceSha256: string; typesSha256: string };
      files: Record<string, string>;
    };
    const document = JSON.parse(
      await Deno.readTextFile(new URL("openapi.target.json", contractDir)),
    );
    assertEquals(pin.contract, document.info.version);
    assertEquals(/^[0-9a-f]{40}$/.test(pin.source.commit), true);
    assertEquals(pin.source.sourceSha256, await sha256("openapi.target.json"));
    assertEquals(pin.source.typesSha256, await sha256("runs-api.generated.ts"));
    assertEquals(Object.keys(pin.files), [
      "runs-api.generated.ts",
      "openapi.target.json",
      "runs-fixtures.generated.ts",
      "runs-response-schemas.generated.ts",
    ]);
    for (const [file, hash] of Object.entries(pin.files)) {
      assertEquals(await sha256(file), hash, file);
    }
  });
});
