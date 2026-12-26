import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic rows follow Persona's importer-shared-attributes and batch-job schemas.
// https://docs.withpersona.com/openapi/api-reference.json
// https://docs.withpersona.com/api-reference/batch-jobs/retrieve-batch-job-errors
const importer = {
  type: "importer/account",
  id: "mprt_ABC123",
  attributes: { status: "ready", "successful-count": 8, "duplicate-count": 1, "error-count": 2 },
};
const batchJobId = "mprtpr_XYZ789";

async function read(
  id: string,
  args: Record<string, unknown>,
  path: string,
  payload: unknown,
  status = 200,
) {
  const persona = connectors.find((connector) => connector.name === "persona");
  const tool = persona?.tools.find((candidate) => candidate.id === id);
  assert(tool?.endpoint, `Missing Persona endpoint for ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "persona",
    toolId: id,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.withpersona.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(url.href, `https://api.withpersona.com/api/v1/${path}`);
      return Promise.resolve(Response.json(payload, { status }));
    },
  });
  assertEquals(result, payload);
}

describe("Persona importer and batch job reads", () => {
  it("lists importer counts and pages by importer ID", async () => {
    const id = "persona__list_importers";
    const next = "importers?page%5Bsize%5D=1&page%5Bafter%5D=mprt_ABC123";
    await read(id, {}, "importers", {
      data: [importer],
      links: { prev: null, next: `/api/v1/${next}` },
    });
    await read(id, { pageSize: 1, pageAfter: importer.id }, next, {
      data: [],
      links: { prev: null, next: null },
    });
    await read(id, { pageBefore: importer.id }, "importers?page%5Bbefore%5D=mprt_ABC123", {
      data: [],
      links: { prev: null, next: null },
    });
  });

  it("retrieves an importer with its status and counts", async () => {
    await read("persona__get_importer", { importerId: importer.id }, "importers/mprt_ABC123", {
      data: importer,
    });
  });

  it("preserves batch job status and nested run counts", async () => {
    await read("persona__get_batch_job", { batchJobId }, "batch-jobs/mprtpr_XYZ789", {
      data: {
        type: "batch-job",
        id: batchJobId,
        attributes: {
          status: "completed",
          "run-count": 1,
          "run-data": { "row-count": 10, "success-count": 8, "error-count": 2 },
        },
      },
    });
  });

  it("pages errors by row number within the same job and preserves global errors", async () => {
    const id = "persona__list_batch_job_errors";
    const path = "batch-jobs/mprtpr_XYZ789/errors";
    const row = (number: number) => ({
      type: "batch-job-row-error",
      id: `${batchJobId}:${number}`,
      attributes: {
        "row-number": number,
        "error-message": "Invalid field",
        row: { reference_id: `test-${number}` },
      },
    });
    const meta = {
      "error-count": 2,
      "global-errors": [{
        "error-type": "invalid-column",
        message: "Invalid column",
        retryable: false,
      }],
    };
    const next = `${path}?page%5Bsize%5D=1&page%5Bafter%5D=2`;
    const prev = `${path}?page%5Bsize%5D=1&page%5Bbefore%5D=9`;
    const first = { data: [row(2)], meta, links: { prev: null, next: `/api/v1/${next}` } };
    const args = { batchJobId, pageSize: 1 };
    await read(id, args, `${path}?page%5Bsize%5D=1`, first);
    await read(id, { ...args, pageAfter: 2 }, next, {
      data: [row(9)],
      meta,
      links: { prev: `/api/v1/${prev}`, next: null },
    });
    await read(id, { ...args, pageBefore: 9 }, prev, first);
  });

  it("requires a single valid path ID for every detail request", async () => {
    for (
      const [id, key] of [
        ["persona__get_importer", "importerId"],
        ["persona__get_batch_job", "batchJobId"],
        ["persona__list_batch_job_errors", "batchJobId"],
      ] as const
    ) {
      await assertRejects(() => read(id, {}, "", {}), Error, `"${key}" is required`);
      await assertRejects(
        () => read(id, { [key]: "../other" }, "", {}),
        Error,
        `"${key}" does not match`,
      );
    }
  });

  it("reports a denied request without exposing provider details", async () => {
    const error = await assertRejects(
      () =>
        read("persona__get_batch_job", { batchJobId }, "batch-jobs/mprtpr_XYZ789", {
          errors: [{ code: "insufficient_permissions", detail: "private detail" }],
        }, 403),
      Error,
      "HTTP status 403",
    );
    assert(error instanceof Error);
    assert(!error.message.includes("private detail"));
  });
});
