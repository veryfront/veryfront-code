import "#veryfront/schemas/_test-setup.ts";
import { createInMemoryHostRuntime } from "#veryfront/platform/compat/process.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runTaskDefinition } from "./run-definition.ts";
import { runTask } from "./runner.ts";

describe("captured task lifecycle settlement", () => {
  for (
    const outcome of [
      "valid",
      "invalid",
      "uncompilable",
      "throws",
      "rejected",
      "cancelled",
    ] as const
  ) {
    it(`settles ${outcome} after contract validation`, async () => {
      const abort = new AbortController();
      const events: unknown[] = [];
      const result = await runTaskDefinition({
        signal: abort.signal,
        task: {
          id: "contract",
          name: "contract",
          definition: {
            ...(outcome === "rejected" ? { inputSchema: { type: "string" } } : {}),
            outputSchema: outcome === "uncompilable" ? { type: "unknown" } : { type: "number" },
            run: () => {
              assertEquals(events, ["started"]);
              if (outcome === "throws") throw new Error("business failure");
              if (outcome === "cancelled") abort.abort();
              return outcome === "invalid" ? "wrong" : 1;
            },
          },
        },
      }, {
        runTask: (options) => runTask(options, createInMemoryHostRuntime()),
        lifecycle: {
          started: async () => {
            events.push("started");
          },
          finished: async (success) => {
            events.push(success);
          },
        },
      });
      let expectedEvents: unknown[] = ["started", outcome === "valid"];
      if (outcome === "rejected") expectedEvents = [];
      if (outcome === "cancelled") expectedEvents = ["started"];
      assertEquals(events, expectedEvents);
      if (outcome !== "cancelled") assertEquals(result.success, outcome === "valid");
    });
  }
});
