import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { PROJECT_WORKER_RESTARTED } from "#veryfront/errors";
import { requestModuleDescription } from "./project-work-runner.ts";

describe("requestModuleDescription", () => {
  it("reissues a description once after a shared worker restart", async () => {
    let calls = 0;
    const result = await requestModuleDescription((input, options) => {
      assertEquals(input, { op: "describe-module" });
      assertEquals(options.describes, true);
      if (++calls === 1) {
        throw PROJECT_WORKER_RESTARTED.create({ detail: "restart" });
      }
      return Promise.resolve({ tasks: [] });
    });
    assertEquals(result, { tasks: [] });
    assertEquals(calls, 2);
  });

  it("propagates repeated restarts and never retries a module error", async () => {
    for (
      const [error, expected] of [[PROJECT_WORKER_RESTARTED.create({ detail: "restart" }), 2], [
        new Error("module"),
        1,
      ]] as const
    ) {
      let calls = 0;
      const failure = await assertRejects(() =>
        requestModuleDescription(() => {
          calls++;
          throw error;
        })
      );
      assertStrictEquals(failure, error);
      assertEquals(calls, expected);
    }
  });
});
