import { encodeProjectRunOutput } from "./project-run-output-stream.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HostedExecutorSessionOptions } from "./executor-session.ts";
import type { HostedExecutorSessionPool } from "./executor-session-pool.ts";
import { executeInstalledProjectRun } from "./installed-project-run-session.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
const projectId = "10000000-1000-4000-8000-100000000001",
  environmentId = "20000000-2000-4000-8000-200000000002",
  releaseId = "30000000-3000-4000-8000-300000000003";
async function fixture(failure?: "install" | "execute" | "cancel") {
  const reference = {
    version: 1 as const,
    projectId,
    environmentId,
    releaseId,
    deploymentId: "40000000-4000-4000-8000-400000000004",
    configurationId:
      "configuration-8be713ba46cce2fad31ba40f40aec89aa5c975fa011edc4133e41a2edf0a111f",
  };
  const owner = new AbortController(), order: string[] = [];
  const rawBody = JSON.stringify({ runId: "run-test" });
  const binding = {
    allocationId: "70000000-7000-4000-8000-700000000007",
    invocationId: "80000000-8000-4000-8000-800000000008",
    generation: 2,
    brokerInstanceId: "broker",
    owner: { scopeKind: "project" as const, projectId },
    source: { type: "release" as const, releaseId },
  };
  let options: HostedExecutorSessionOptions | undefined;
  const sessions = {
    start(input: HostedExecutorSessionOptions) {
      options = input;
      assertEquals(input.readMetricsProjectToken?.(), "synthetic-invocation");
      assertEquals(JSON.stringify(input).includes("synthetic-invocation"), false);
      order.push("allocate");
      const operations = input.createOperations(binding, owner.signal);
      assertEquals([...operations.operations.keys()], ["project.run.context"]);
      return {
        signal: owner.signal,
        binding,
        ready: Promise.resolve({
          request(name: string, value: unknown) {
            order.push(name);
            if (name === "runtime.install") {
              assertEquals((value as { binding: unknown }).binding, {
                allocationId: "70000000-7000-4000-8000-700000000007",
                invocationId: "80000000-8000-4000-8000-800000000008",
                generation: 2,
              });
              if (failure === "cancel") owner.abort();
              return Promise.resolve(
                failure === "install" ? { installed: false } : { installed: true },
              );
            }
            throw new Error("Execution must use the stream transport");
          },
          stream(name: string, value: unknown) {
            order.push(name);
            if (failure === "execute") throw new Error("execution failed");
            assertEquals(value, { attemptId: "60000000-6000-4000-8000-600000000006", rawBody });
            return encodeProjectRunOutput(Promise.resolve({ status: 200, body: "done" }));
          },
        }),
        runOwned<T>(callback: () => Promise<T>) {
          order.push("own");
          return callback();
        },
        accept() {
          order.push("accept");
        },
        close() {
          order.push("close");
          operations.revoke();
          return Promise.resolve({ release: "released" });
        },
      };
    },
  } as unknown as Pick<HostedExecutorSessionPool, "start">;
  const session = {
    request: {
      executionProfile: "project-runs",
      allocationId: binding.allocationId,
      invocationId: binding.invocationId,
      owner: binding.owner,
      source: binding.source,
      requestedAt: Date.now(),
      prepareDeadlineAt: Date.now() + 1000,
      hardDeadlineAt: Date.now() + 5000,
    },
    expectedBrokerInstanceId: "broker",
    expectedImage: `registry.test/run@sha256:${"a".repeat(64)}`,
    allocator: {},
    connectTransport() {},
    ownerSignal: owner.signal,
  } as unknown as Omit<HostedExecutorSessionOptions, "createOperations">;
  return {
    order,
    owner,
    get options() {
      return options;
    },
    input: {
      sessions,
      session,
      rawBody,
      installation: {
        version: 1 as const,
        mode: "project-runs" as const,
        owner: binding.owner,
        source: binding.source,
        root: "project" as const,
        runId: "run-test",
        canonicalRunId: "50000000-5000-4000-8000-500000000005",
        attemptId: "60000000-6000-4000-8000-600000000006",
        requestSha256: await computeHash(rawBody),
        kind: "task" as const,
        target: "task:example",
        runtimeConfiguration: reference,
      },
      configuration: {
        projectId,
        projectSlug: "project",
        environmentId,
        environmentName: "production",
        releaseId,
        configurationId: reference.configurationId,
        variables: { SETTING: "A" },
      },
      credentials: {
        signature: "synthetic-signature",
        invocationToken: "synthetic-invocation",
        eventToken: "synthetic-event",
      },
    },
  };
}
describe("installed project run session", () => {
  it("owns installation and execution on the existing session and always requests release", async () => {
    const value = await fixture();
    assertEquals(await executeInstalledProjectRun(value.input), { status: 200, body: "done" });
    assertEquals(value.order, [
      "allocate",
      "own",
      "runtime.install",
      "accept",
      "project.run.execute",
      "close",
    ]);
  });
  for (const failure of ["install", "execute", "cancel"] as const) {
    it(`releases on ${failure} failure without an unacknowledged execution`, async () => {
      const value = await fixture(failure);
      await assertRejects(() => executeInstalledProjectRun(value.input));
      assertEquals(value.order.at(-1), "close");
      if (failure !== "execute") assertEquals(value.order.includes("project.run.execute"), false);
    });
  }
  it("refuses changed bytes or source before allocation", async () => {
    for (const mismatch of ["body", "source", "configuration", "profile"] as const) {
      const value = await fixture();
      if (mismatch === "body") value.input.rawBody += " ";
      if (mismatch === "profile") value.input.session.request.executionProfile = "http";
      if (mismatch === "source") {
        value.input.session.request.owner = { scopeKind: "project", projectId: environmentId };
      }
      if (mismatch === "configuration") value.input.configuration.variables.SETTING = "changed";
      await assertRejects(() => executeInstalledProjectRun(value.input));
      assertEquals(value.order, []);
    }
  });
});
