import { decodeProjectRunOutput, encodeProjectRunOutput } from "./project-run-output-stream.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { createExecutorRuntimeInstallation } from "./executor-runtime-install.ts";
import {
  getExecutorHttpInstallSchema,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "./executor-runtime-install-schema.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const binding = { allocationId: "allocation", invocationId: "invocation", generation: 1 };
const artifact = {
  version: 1,
  owner: { scopeKind: "project", projectId: id(1) },
  source: { type: "release", releaseId: id(2) },
  root: "project",
} as const;
const reference = {
  version: 1,
  projectId: id(1),
  environmentId: id(3),
  releaseId: id(2),
  deploymentId: id(4),
  configurationId: `configuration-${"a".repeat(64)}`,
};
const input = {
  ...artifact,
  binding,
  mode: "project-runs",
  runId: "run-task",
  canonicalRunId: id(5),
  attemptId: id(6),
  requestSha256: "a".repeat(64),
  kind: "task",
  target: "task:example",
  runtimeConfiguration: reference,
};
const context = (): ExecutorOperationContext => ({
  binding,
  signal: new AbortController().signal,
  deadline: Date.now() + 10000,
});
async function call(
  operations: ReadonlyMap<string, ExecutorOperation>,
  name: string,
  value: unknown,
) {
  const operation = operations.get(name);
  if (!operation) throw new Error("Missing operation");
  return operation.mode === "stream"
    ? await decodeProjectRunOutput(operation.handle(value as JsonValue, context()))
    : await operation.handle(value as JsonValue, context());
}
describe("explicit captured project run installation", () => {
  it("does not treat an HTTP grant as signed run authority", () => {
    assertThrows(() =>
      parseExecutorInstallation(getExecutorProjectRunInstallSchema(), { ...input, mode: "http" })
    );
    assertThrows(() => parseExecutorInstallation(getExecutorHttpInstallSchema(), input));
  });
  for (
    const change of [
      { owner: { scopeKind: "project", projectId: id(99) } },
      { owner: { scopeKind: "global", serviceName: "platform" } },
      { source: { type: "release", releaseId: id(99) } },
      { attemptId: "missing" },
      { canonicalRunId: "missing" },
      { kind: "task", target: "workflow:other" },
      { runtimeConfiguration: undefined },
      { environment: { secret: "not-admitted" } },
    ]
  ) {
    it("refuses inconsistent or extra installation authority", () => {
      assertThrows(() =>
        parseExecutorInstallation(getExecutorProjectRunInstallSchema(), { ...input, ...change })
      );
    });
  }
  it("admits a tool run as signed authority, still matching its target prefix", () => {
    const tool = { ...input, kind: "tool", target: "tool:transfer-funds" };
    const parsed = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), tool);
    assertEquals(parsed.kind, "tool");
    assertEquals(parsed.target, "tool:transfer-funds");
    assertThrows(() =>
      parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
        ...tool,
        target: "task:transfer-funds",
      })
    );
  });
  it("requires exact installation before exposing only its run operation", async () => {
    let installed = 0;
    const ended = Promise.withResolvers<void>();
    const installation = createExecutorRuntimeInstallation({
      mode: "project-runs",
      artifact,
      binding,
      async install(value) {
        installed++;
        assertEquals(value.runtimeConfiguration, reference);
        assertEquals(value.attemptId, id(6));
        return {
          operations: new Map<string, ExecutorOperation>([["project.run.execute", {
            mode: "stream",
            handle: () => encodeProjectRunOutput(Promise.resolve({ accepted: true })),
          }]]),
          close: () => {
            ended.resolve();
            return Promise.resolve();
          },
          settled: ended.promise,
        };
      },
    });
    try {
      await assertRejects(() => call(installation.operations, "project.run.execute", {}));
      await assertRejects(() =>
        call(installation.operations, "runtime.install", {
          ...input,
          binding: { ...binding, generation: 2 },
        })
      );
      assertEquals(installed, 0);
      await call(installation.operations, "runtime.install", input);
      assertEquals(await call(installation.operations, "project.run.execute", {}), {
        accepted: true,
      });
      for (
        const denied of [
          "http.request",
          "agent.stream",
          "tool.execute",
          "tool.sources",
          "discovery.describe",
        ]
      ) assertEquals(installation.operations.has(denied), false);
    } finally {
      await installation.close();
      await installation.settled;
    }
  });
});
