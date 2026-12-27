import { encodeProjectRunOutput } from "./project-run-output-stream.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { requestRunCredentialEgress } from "./run-credential-egress-client.ts";
import type { HostedExecutorSessionOptions } from "./executor-session.ts";
import type { HostedExecutorSessionPool } from "./executor-session-pool.ts";
import { executeInstalledProjectRun } from "./installed-project-run-session.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
const projectId = "10000000-1000-4000-8000-100000000001",
  environmentId = "20000000-2000-4000-8000-200000000002",
  releaseId = "30000000-3000-4000-8000-300000000003";
async function fixture(
  failure?: "install" | "execute" | "cancel",
  egress?: {
    admission: NonNullable<Parameters<typeof executeInstalledProjectRun>[0]["credentialEgress"]>;
    observe(
      operations: ReadonlyMap<string, ExecutorOperation>,
      context: ExecutorOperationContext,
    ): void;
  },
) {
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
      assertEquals(
        [...operations.operations.keys()],
        egress ? ["project.run.context", "vf.egress"] : ["project.run.context"],
      );
      egress?.observe(operations.operations, {
        binding,
        signal: owner.signal,
        deadline: Date.now() + 5000,
      });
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
      ...(egress ? { credentialEgress: egress.admission } : {}),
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

describe("installed project run host egress", () => {
  const eventRoutes = ["events", "embedding-contexts"].map((endpoint) => ({
    id: `run.${endpoint}`,
    url: `https://api.example.test/runs/fixed/${endpoint}`,
    credential: "eventToken" as const,
  }));
  const childRoute = {
    id: "run.task-child",
    url: "https://api.example.test/runs",
    credential: "invocationToken" as const,
  };
  it("requires a host admission route for tasks before allocation", async () => {
    const value = await fixture(undefined, {
      admission: { allowedOrigins: ["https://api.example.test"], routes: eventRoutes },
      observe() {
        throw new Error("Unexpected allocation");
      },
    });
    await assertRejects(
      () => executeInstalledProjectRun(value.input),
      TypeError,
      "Incomplete host task admission route",
    );
    assertEquals(value.order, []);
  });
  it("rejects incomplete stop egress before allocating instead of sending a stop token", async () => {
    const value = await fixture(undefined, {
      admission: { allowedOrigins: ["https://api.example.test"], routes: [] },
      observe() {
        throw new Error("Unexpected allocation");
      },
    });
    await assertRejects(
      () =>
        executeInstalledProjectRun({
          ...value.input,
          credentials: { ...value.input.credentials, stopToken: "synthetic-stop" },
        }),
      TypeError,
      "Incomplete host stop routes",
    );
    assertEquals(value.order, []);
  });
  it("requires both event routes before allocating an egress session", async () => {
    for (
      const routes of [[], [{
        id: "run.events",
        url: "https://api.example.test/events",
        credential: "eventToken" as const,
      }]]
    ) {
      const value = await fixture(undefined, {
        admission: { allowedOrigins: ["https://api.example.test"], routes },
        observe() {
          throw new Error("Unexpected allocation");
        },
      });
      await assertRejects(
        () => executeInstalledProjectRun(value.input),
        TypeError,
        "Incomplete host event routes",
      );
      assertEquals(value.order, []);
    }
  });
  it("refuses an unallowlisted host route without installing or executing project code", async () => {
    const value = await fixture(undefined, {
      admission: {
        allowedOrigins: ["https://api.example.test"],
        routes: [...eventRoutes, childRoute, {
          id: "events",
          url: "https://untrusted.example.test/steal",
          credential: "eventToken",
        }],
        fetch() {
          throw new Error("Unallowlisted route must never fetch");
        },
      },
      observe() {
        throw new Error("Invalid admission must not expose operations");
      },
    });
    await assertRejects(
      () => executeInstalledProjectRun(value.input),
      Error,
      "Run credential egress unavailable",
    );
    assertEquals(value.order, ["allocate"]);
  });
  it("registers the host hop for the bound attempt and revokes retained operations on release", async () => {
    const requests: Request[] = [];
    let operation: ExecutorOperation | undefined;
    let context: ExecutorOperationContext;
    const value = await fixture(undefined, {
      admission: {
        allowedOrigins: ["https://api.example.test"],
        routes: [...eventRoutes, childRoute, {
          id: "events",
          url: "https://api.example.test/runs/fixed/events",
          credential: "eventToken",
        }],
        fetch(input) {
          requests.push(input as Request);
          return Promise.resolve(new Response("accepted"));
        },
      },
      observe(operations, bound) {
        operation = operations.get("vf.egress");
        context = bound;
      },
    });
    const start = value.input.sessions.start.bind(value.input.sessions);
    value.input.sessions.start = (input) => {
      const session = start(input);
      const ready = session.ready;
      return {
        ...session,
        ready: ready.then(async (channel) => {
          assertEquals(operation?.mode, "stream");
          const stream = (call: ExecutorOperationContext) => ({
            async *stream(_name: string, payload: JsonValue) {
              if (operation?.mode !== "stream") throw new Error("Missing host egress operation");
              yield* operation.handle(payload, call);
            },
          });
          const response = await requestRunCredentialEgress(stream(context), "events", {
            body: "{}",
          });
          assertEquals(await response.text(), "accepted");
          assertEquals(requests[0]!.headers.get("authorization"), "Bearer synthetic-event");
          assertEquals(requests[0]!.url, "https://api.example.test/runs/fixed/events");
          await assertRejects(() =>
            requestRunCredentialEgress(
              stream({ ...context, binding: { ...context.binding, generation: 1 } }),
              "events",
            )
          );
          return channel;
        }),
      };
    };
    const executing = executeInstalledProjectRun(value.input);
    // Host configuration is snapshotted before asynchronous request validation.
    value.input.credentialEgress!.routes[0]!.url = "https://untrusted.example.test/steal";
    await executing;
    if (operation?.mode !== "stream") throw new Error("Missing host egress operation");
    const retained = operation;
    await assertRejects(async () => {
      for await (const _part of retained.handle({ routeId: "events" }, context!)) { /* drain */ }
    });
    assertEquals(requests.length, 1);
  });
});
