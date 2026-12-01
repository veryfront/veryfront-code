import { decodeProjectRunOutput } from "./project-run-output-stream.ts";
import { getEnv } from "#veryfront/platform/compat/process/env.ts";
import { createHash, Hash } from "node:crypto";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ExecutorOperationContext } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "./executor-runtime-install-schema.ts";
import { createExecutorProjectRunRuntime } from "./executor-project-run-runtime.ts";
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
const canonicalRunId = "50000000-5000-4000-8000-500000000005",
  attemptId = "60000000-6000-4000-8000-600000000006";
const grant = (body = request()) =>
  parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
    version: 1,
    owner: { scopeKind: "project", projectId },
    source: { type: "release", releaseId },
    root: "project",
    mode: "project-runs",
    binding,
    runId: "run-test",
    canonicalRunId,
    attemptId,
    requestSha256: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
    kind: "task",
    target: "task:example",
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
const request = () => ({
  executionAttemptId: attemptId,
  runId: "run-test",
  canonicalRunId,
  kind: "task",
  target: "task:example",
  projectId,
  runtimeTargetKind: "environment",
  runtimeTargetEnvironmentId: environmentId,
  runtimeConfiguration: { ...reference },
  input: { business: true },
});
const envelope = (body = request()) => ({ attemptId, rawBody: JSON.stringify(body) });
const context = (): ExecutorOperationContext => ({
  binding,
  signal: new AbortController().signal,
  deadline: Date.now() + 10000,
});
function fixture(execute?: (signal: AbortSignal) => Promise<JsonValue>, body = request()) {
  let calls = 0;
  const owner = new AbortController();
  const config = configuration();
  const runtime = createExecutorProjectRunRuntime({
    input: grant(body),
    configuration: config,
    signal: owner.signal,
    async execute(value, selected, signal) {
      calls++;
      assertEquals(value.canonicalRunId, canonicalRunId);
      assertEquals(selected.variables.SETTING, "A");
      assert(Object.isFrozen(selected.variables));
      return execute ? await execute(signal) : { success: true };
    },
  });
  const operation = runtime.operations.get("project.run.execute");
  if (operation?.mode !== "stream") throw new Error("Missing run operation");
  return {
    runtime,
    owner,
    config,
    calls: () => calls,
    call: async (value: unknown = envelope(), ctx = context()) =>
      await decodeProjectRunOutput(operation.handle(value as JsonValue, ctx)),
  };
}
describe("captured project run operation authority", () => {
  it("returns supported high-node-count output through the installed runtime", async () => {
    const result = { success: true, result: Array(100000).fill(0) };
    const f = fixture(() => Promise.resolve(result));
    try {
      assertEquals(await f.call(), result);
      assertEquals(f.calls(), 1);
    } finally {
      await f.runtime.close();
    }
  });

  it("uses a detached captured configuration once", async () => {
    const f = fixture();
    f.config.variables.SETTING = "changed";
    try {
      assertEquals(await f.call(), { success: true });
      await assertRejects(() => f.call());
      assertEquals(f.calls(), 1);
    } finally {
      await f.runtime.close();
    }
  });
  for (
    const change of [
      { runId: "other" },
      { canonicalRunId: attemptId },
      { projectId: canonicalRunId },
      { kind: "workflow" },
      { target: "task:other" },
      { runtimeTargetKind: "main_branch" },
      { runtimeTargetEnvironmentId: canonicalRunId },
      { runtimeTargetBranchId: canonicalRunId },
      { runtimeConfiguration: { ...reference, deploymentId: canonicalRunId } },
      { runtimeConfiguration: undefined },
      { extraAuthority: true },
    ]
  ) {
    it("rejects a substituted source/run/target even when the body digest matches", async () => {
      const changed = { ...request(), ...change } as ReturnType<typeof request>;
      const f = fixture(undefined, changed);
      try {
        await assertRejects(() => f.call(envelope(changed)));
        assertEquals(f.calls(), 0);
      } finally {
        await f.runtime.close();
      }
    });
  }
  it("retains body verification after source code replaces hash prototype methods", async () => {
    const f = fixture();
    let intercepted = 0;
    const update = Object.getOwnPropertyDescriptor(Hash.prototype, "update")!,
      digest = Object.getOwnPropertyDescriptor(Hash.prototype, "digest")!;
    try {
      Object.defineProperty(Hash.prototype, "update", {
        ...update,
        value: () => {
          intercepted++;
          throw new Error("must not be called");
        },
      });
      Object.defineProperty(Hash.prototype, "digest", {
        ...digest,
        value: () => {
          intercepted++;
          return "forged";
        },
      });
      assertEquals(await f.call(), { success: true });
      assertEquals(intercepted, 0);
    } finally {
      Object.defineProperty(Hash.prototype, "update", update);
      Object.defineProperty(Hash.prototype, "digest", digest);
      await f.runtime.close();
    }
  });
  it("rejects changed business input or whitespace under the original body digest", async () => {
    const f = fixture();
    try {
      await assertRejects(() => f.call(envelope({ ...request(), input: { business: false } })));
      await assertRejects(() => f.call({ attemptId, rawBody: JSON.stringify(request(), null, 2) }));
      assertEquals(f.calls(), 0);
      await f.call();
      assertEquals(f.calls(), 1);
    } finally {
      await f.runtime.close();
    }
  });
  it("rejects a different attempt or transport generation", async () => {
    const f = fixture();
    try {
      await assertRejects(() => f.call({ ...envelope(), attemptId: canonicalRunId }));
      await assertRejects(() =>
        f.call(envelope(), { ...context(), binding: { ...binding, generation: 2 } })
      );
      await assertRejects(() => f.call(envelope(), { ...context(), deadline: Date.now() - 1 }));
      assertEquals(f.calls(), 0);
    } finally {
      await f.runtime.close();
    }
  });
  it("refuses concurrent replay and retains noncooperative execution through shutdown", async () => {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<JsonValue>();
    let observed: AbortSignal | undefined;
    const f = fixture((signal) => {
      observed = signal;
      entered.resolve();
      return finish.promise;
    });
    const executing = f.call();
    const failure = assertRejects(() => executing);
    await entered.promise;
    await assertRejects(() => f.call());
    let closed = false;
    const closing = f.runtime.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    assert(observed?.aborted);
    assertEquals(closed, false);
    finish.resolve({ success: true });
    await failure;
    await closing;
    await f.runtime.settled;
    assertEquals(f.calls(), 1);
  });
  for (const mode of ["caller", "shutdown"] as const) {
    it(`retains captured environment in ${mode} cancellation callbacks`, async () => {
      const entered = Promise.withResolvers<void>();
      let observed: unknown;
      const f = fixture((signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            observed = { setting: getEnv("SETTING"), host: getEnv("PATH") ?? null };
            resolve(null);
          }, { once: true });
          entered.resolve();
        })
      );
      const caller = new AbortController();
      const execution = f.call(envelope(), { ...context(), signal: caller.signal });
      const refused = assertRejects(() => execution);
      await entered.promise;
      if (mode === "caller") caller.abort(new Error("cancelled"));
      await f.runtime.close();
      await refused;
      assertEquals(observed, { setting: "A", host: null });
    });
  }
  it("propagates execution failure without admitting a retry", async () => {
    const f = fixture(async () => {
      throw new Error("execution failed");
    });
    try {
      await assertRejects(() => f.call(), Error, "execution failed");
      await assertRejects(() => f.call());
      assertEquals(f.calls(), 1);
    } finally {
      await f.runtime.close();
    }
  });
  it("refuses corrupt captured content before exposing an operation", () => {
    assertThrows(() =>
      createExecutorProjectRunRuntime({
        input: grant(),
        configuration: { ...configuration(), variables: { SETTING: "wrong" } },
        signal: new AbortController().signal,
        execute: async () => null,
      })
    );
  });
});
