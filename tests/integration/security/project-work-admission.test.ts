/** How work that asks a function of a project waits for a worker on a busy server. */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { SERVICE_OVERLOADED } from "#veryfront/errors/error-registry/server.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import { runWhenAdmitted } from "#veryfront/server/handlers/request/api/project-worker-discovery.ts";
import type { ProjectWorkOptions } from "#veryfront/server/handlers/request/api/project-work-runner.ts";

const queueFull = () => new WorkerPoolLimitError("project_queue_full", "The queue is full");

/** Fails with `errors`, one for each try, and then answers. */
function createRun(errors: (() => Error)[]) {
  const tries: ProjectWorkOptions[] = [];
  const run = (_work: unknown, options: ProjectWorkOptions) => {
    const error = errors[tries.push(options) - 1];
    return error ? Promise.reject(error()) : Promise.resolve("answer");
  };
  return { run, tries };
}

describe("work that waits for a project worker", () => {
  it("tries again while the queue is full, within one limit", async () => {
    const { run, tries } = createRun([queueFull, queueFull]);
    assertEquals(
      await runWhenAdmitted(run, {}, {}, { waitMs: 5_000, runMs: 700 }),
      "answer",
    );
    assertEquals(tries.map(({ disposable, runTimeoutMs }) => [disposable, runTimeoutMs]), [
      [true, 700],
      [true, 700],
      [true, 700],
    ]);
    // Each try has what the earlier ones left of the wait.
    assert(tries[2]!.timeoutMs < tries[1]!.timeoutMs && tries[1]!.timeoutMs < 5_000);
  });

  it("reports the overload after the limit", async () => {
    const { run, tries } = createRun(Array.from({ length: 100 }, () => queueFull));
    const error = await assertRejects(() =>
      runWhenAdmitted(run, {}, {}, { waitMs: 400, runMs: 700 })
    );
    assertEquals((error as WorkerPoolLimitError).slug, SERVICE_OVERLOADED.slug);
    assert(tries.length > 1 && tries.length < 10);
  });

  it("stops waiting when the run is cancelled", async () => {
    const cancel = new AbortController();
    const { run, tries } = createRun([() => {
      cancel.abort(new Error("cancelled"));
      return queueFull();
    }]);
    await assertRejects(
      () => runWhenAdmitted(run, {}, { signal: cancel.signal }, { waitMs: 5_000, runMs: 700 }),
      Error,
      "cancelled",
    );
    assertEquals(tries.length, 1);
  });

  for (
    const [name, error] of [
      ["stopped with its worker", () => new WorkerPoolLimitError("cpu_budget", "stopped")],
      ["ran too long", () => new WorkerPoolLimitError("cpu_budget", "late", "overran")],
      // The project's code can throw an error with any name.
      ["says itself that it is overloaded", () => SERVICE_OVERLOADED.create({ detail: "busy" })],
    ] as [string, () => Error][]
  ) {
    it(`does not repeat work that ${name}`, async () => {
      const { run, tries } = createRun([error]);
      await assertRejects(() => runWhenAdmitted(run, {}, {}, { waitMs: 5_000, runMs: 700 }));
      assertEquals(tries.length, 1);
    });
  }
});
