import { ResponseBuilder } from "#veryfront/security";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  answerProjectUnavailable,
  checkToolInputInWorker,
  readProjectExecutionUnavailable,
} from "./project-agents.ts";
import { isProjectWorkOverload, isProjectWorkTimeout } from "./project-worker-discovery.ts";

describe("worker tool input checks", () => {
  const signal = new AbortController().signal;

  it("rejects input that exceeded its own budget", async () => {
    const overrun = new WorkerPoolLimitError("wall_time_budget", "too slow", "overran");
    assertEquals(isProjectWorkTimeout(overrun), true);
    assertEquals(isProjectWorkOverload(overrun), false);
    assertEquals(
      await checkToolInputInWorker(
        () => {
          throw overrun;
        },
        {},
        signal,
      ),
      false,
    );
  });

  it("preserves retry information when a shared worker hits the same limit", async () => {
    const restart = new WorkerPoolLimitError("wall_time_budget", "restarted", "worker-restarted");
    assertEquals(isProjectWorkOverload(restart), true);
    assertEquals(isProjectWorkTimeout(restart), false);
    assertStrictEquals(
      await assertRejects(() =>
        checkToolInputInWorker(
          () => {
            throw restart;
          },
          {},
          signal,
        )
      ),
      restart,
    );
  });

  it("returns retry guidance only for a temporary capacity failure", () => {
    const respond = (error: Error) =>
      answerProjectUnavailable(
        { createResponseBuilder: () => new ResponseBuilder() },
        new Request("https://example.com/api/tools"),
        createCtx(),
        error,
        "/api/tools",
      );
    const result = respond(new WorkerPoolLimitError("pool_queue_full", "busy"));
    assertEquals(result?.status, 503);
    assertEquals(result?.headers.get("retry-after"), "1");
    assertEquals(result?.headers.get("cache-control"), "no-store");
    assertEquals(
      respond(new WorkerPoolLimitError("wall_time_budget", "slow", "overran")),
      undefined,
    );
  });

  it("reports a lost process without exposing its private failure", async () => {
    const error = await assertRejects(() =>
      checkToolInputInWorker(() => Promise.reject(new Error("private")), {}, signal)
    );
    assertEquals(
      readProjectExecutionUnavailable(error),
      "The project's process could not check the tool's input. Try again",
    );
  });
});
