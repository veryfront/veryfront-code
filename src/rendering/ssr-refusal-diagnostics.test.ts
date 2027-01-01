import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { PROJECT_EXECUTION_UNAVAILABLE, SERVICE_OVERLOADED } from "#veryfront/errors/internal.ts";
import { RenderPipelineTimeoutError } from "./utils/stream-utils.ts";
import { ssrRefusalLogFields } from "./ssr-refusal-diagnostics.ts";

describe("ssrRefusalLogFields", () => {
  it("identifies a render deadline without its project or route", () => {
    const error = new RenderPipelineTimeoutError("Render pipeline for private-id:table", 60_000);
    assertEquals(ssrRefusalLogFields(error), { errorSlug: "render-pipeline-timeout" });
  });

  it("names the refusal by slug and framework detail", () => {
    assertEquals(
      ssrRefusalLogFields(SERVICE_OVERLOADED.create({ detail: "Render generation is draining" })),
      { errorSlug: "service-overloaded", detail: "Render generation is draining" },
    );
    assertEquals(
      ssrRefusalLogFields(
        PROJECT_EXECUTION_UNAVAILABLE.create({ detail: "Source records are unavailable" }),
      ),
      { errorSlug: "project-execution-unavailable", detail: "Source records are unavailable" },
    );
  });

  it("copies only known configuration evaluation enum values", () => {
    const error = SERVICE_OVERLOADED.create({
      detail: "Hosted configuration evaluation is temporarily unavailable",
      context: {
        configFile: "/private/project/veryfront.config.ts",
        code: "evaluator-unavailable",
        phase: "worker",
        reason: "worker-memory-limit-unavailable",
        retryable: true,
        location: { line: 3, column: 1, offset: 20, fileName: "veryfront.config.ts" },
      },
    });
    assertEquals(ssrRefusalLogFields(error), {
      errorSlug: "service-overloaded",
      detail: "Hosted configuration evaluation is temporarily unavailable",
      configEvaluation: {
        code: "evaluator-unavailable",
        phase: "worker",
        reason: "worker-memory-limit-unavailable",
        retryable: true,
      },
    });
  });

  it("drops configuration fields that are not known enum values", () => {
    for (
      const context of [
        { code: "syntax-error", phase: "parse", reason: "parser-load" },
        { code: "evaluator-unavailable", phase: "worker", reason: "secret value" },
        { code: "evaluator-unavailable", reason: "worker-timeout" },
        "evaluator-unavailable",
      ]
    ) {
      assertEquals(
        ssrRefusalLogFields(SERVICE_OVERLOADED.create({ detail: "x", context })),
        { errorSlug: "service-overloaded", detail: "x" },
      );
    }
  });

  it("bounds the detail and marks errors that are not framework errors", () => {
    const fields = ssrRefusalLogFields(SERVICE_OVERLOADED.create({ detail: "d".repeat(500) }));
    assertEquals(fields.detail?.length, 200);
    assertEquals(ssrRefusalLogFields(new Error("project text")), { errorSlug: "unknown" });
  });
});
