import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ExecutorChannel } from "../executor/channel.ts";
import {
  createExecutorProjectRunContextOperation,
  executorProjectRunContextId,
  readExecutorProjectRunContext,
  snapshotExecutorProjectRunContext,
} from "./executor-project-run-context.ts";
import {
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "./executor-runtime-install-schema.ts";
const projectId = "10000000-1000-4000-8000-100000000001",
  environmentId = "20000000-2000-4000-8000-200000000002",
  releaseId = "30000000-3000-4000-8000-300000000003";
const reference = {
  version: 1,
  projectId,
  environmentId,
  releaseId,
  deploymentId: "40000000-4000-4000-8000-400000000004",
  configurationId: "configuration-8be713ba46cce2fad31ba40f40aec89aa5c975fa011edc4133e41a2edf0a111f",
};
const binding = { allocationId: "allocation", invocationId: "invocation", generation: 1 };
const installation = () =>
  parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
    version: 1,
    owner: { scopeKind: "project", projectId },
    source: { type: "release", releaseId },
    root: "project",
    mode: "project-runs",
    binding,
    runId: "run-context",
    canonicalRunId: "50000000-5000-4000-8000-500000000005",
    attemptId: "60000000-6000-4000-8000-600000000006",
    kind: "task",
    target: "task:example",
    requestSha256: "a".repeat(64),
    runtimeConfiguration: reference,
  });
const configuration = () => ({
  projectId,
  projectSlug: "project",
  environmentId,
  environmentName: "production",
  releaseId,
  configurationId: reference.configurationId,
  variables: { SETTING: "A" },
});
const credentials = () => ({
  signature: "synthetic-signature",
  invocationToken: "synthetic-invocation",
  eventToken: "synthetic-event",
});
const call = (changed = binding) => ({
  binding: changed,
  signal: new AbortController().signal,
  deadline: Date.now() + 5000,
});
function channel(
  operation: ReturnType<typeof createExecutorProjectRunContextOperation>,
  changed = binding,
): Pick<ExecutorChannel, "stream"> {
  return {
    stream(name, value) {
      assertEquals(name, "project.run.context");
      return operation.handle(value, call(changed));
    },
  } as Pick<ExecutorChannel, "stream">;
}
describe("allocation-bound project run context", () => {
  it("transports detached captured configuration and execution credentials exactly once", async () => {
    const expected = installation(), config = configuration(), caps = credentials();
    const op = createExecutorProjectRunContextOperation(expected, config, caps);
    config.variables.SETTING = "changed";
    caps.eventToken = "changed";
    const received = await readExecutorProjectRunContext(
      channel(op),
      expected,
      new AbortController().signal,
      5000,
    );
    assertEquals(received.configuration.variables.SETTING, "A");
    assertEquals(received.credentials.eventToken, "synthetic-event");
    await assertRejects(
      () =>
        readExecutorProjectRunContext(channel(op), expected, new AbortController().signal, 5000),
      Error,
      "already consumed",
    );
  });
  it("accepts only a polling expiry hint without a second stop credential", () => {
    const expected = installation();
    const context = {
      installation: expected,
      configuration: configuration(),
      credentials: credentials(),
    };
    for (const hostStopExpiresAt of [null, 123000]) {
      const installed = { ...expected, hostStopExpiresAt };
      const bound = { ...context, installation: installed };
      const admitted = snapshotExecutorProjectRunContext(bound, installed);
      assertEquals(admitted.installation.hostStopExpiresAt, hostStopExpiresAt);
      assertThrows(() => snapshotExecutorProjectRunContext(bound, expected));
      assertThrows(() => snapshotExecutorProjectRunContext(context, installed));
      assertThrows(() =>
        snapshotExecutorProjectRunContext({ ...context, hostStopExpiresAt }, expected)
      );
      assertThrows(() =>
        snapshotExecutorProjectRunContext({
          ...bound,
          credentials: { ...credentials(), stopToken: "ambiguous" },
        }, installed)
      );
    }
    for (const hostStopExpiresAt of ["123", false, {}, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assertThrows(() =>
        parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
          ...expected,
          hostStopExpiresAt,
        })
      );
    }
  });
  it("refuses another allocation before yielding context bytes", async () => {
    const expected = installation(),
      op = createExecutorProjectRunContextOperation(expected, configuration(), credentials());
    await assertRejects(() =>
      readExecutorProjectRunContext(
        channel(op, { ...binding, generation: 2 }),
        expected,
        new AbortController().signal,
        5000,
      )
    );
  });
  it("refuses another attempt even if a transport returns its valid context", async () => {
    const expected = installation(),
      foreign = { ...installation(), attemptId: "70000000-7000-4000-8000-700000000007" };
    const op = createExecutorProjectRunContextOperation(foreign, configuration(), credentials());
    const redirected = {
      stream() {
        return op.handle({ configurationId: executorProjectRunContextId(foreign) }, call());
      },
    } as Pick<ExecutorChannel, "stream">;
    await assertRejects(
      () => readExecutorProjectRunContext(redirected, expected, new AbortController().signal, 5000),
      TypeError,
      "does not match installation",
    );
  });
  for (const field of ["canonicalRunId", "requestSha256", "runId"] as const) {
    it(`refuses substituted ${field}`, () => {
      const expected = installation();
      const changed = {
        ...expected,
        [field]: field === "requestSha256"
          ? "b".repeat(64)
          : field === "runId"
          ? "other"
          : "70000000-7000-4000-8000-700000000007",
      };
      assertThrows(() =>
        snapshotExecutorProjectRunContext({
          installation: changed,
          configuration: configuration(),
          credentials: credentials(),
        }, expected)
      );
    });
  }
  it("rejects source credentials and corrupt settings before transport registration", () => {
    assertThrows(() =>
      createExecutorProjectRunContextOperation(
        installation(),
        configuration(),
        { ...credentials(), sourceToken: "not-permitted" } as ReturnType<typeof credentials>,
      )
    );
    assertThrows(() =>
      createExecutorProjectRunContextOperation(installation(), {
        ...configuration(),
        variables: { SETTING: "B" },
      }, credentials())
    );
  });
  it("keeps an expected installation stable across an asynchronous read", async () => {
    const expected = installation(),
      op = createExecutorProjectRunContextOperation(expected, configuration(), credentials());
    const release = Promise.withResolvers<void>();
    const delayed = {
      async *stream(name: string, value: Parameters<typeof op.handle>[0]) {
        await release.promise;
        yield* channel(op).stream(name, value, {
          signal: new AbortController().signal,
          timeoutMs: 5000,
        });
      },
    } as Pick<ExecutorChannel, "stream">;
    const reading = readExecutorProjectRunContext(
      delayed,
      expected,
      new AbortController().signal,
      5000,
    );
    expected.runId = "mutated";
    release.resolve();
    assertEquals((await reading).installation.runId, "run-context");
  });
});
