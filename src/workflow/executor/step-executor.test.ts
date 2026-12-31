import "#veryfront/schemas/_test-setup.ts";
/**
 * Step Executor Tests
 */

import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import { isWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";
import { FakeTime } from "#std/testing/time";
import { step } from "../dsl/step.ts";
import type { NodeState, RetryConfig, WorkflowContext, WorkflowNode } from "../types.ts";
import { runWithWorkflowTenant, StepExecutor } from "./step-executor.ts";
import { INVALID_ARGUMENT, TIMEOUT_ERROR, VeryfrontError } from "#veryfront/errors";
import {
  runWithCacheKeyContext,
  tryGetCacheKeyContext,
  tryGetRegistryScopeId,
} from "#veryfront/cache/cache-key-builder.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { ProjectScopedRegistryManager } from "#veryfront/registry/project-scoped-registry-manager.ts";
import type { CapturedTenantContext } from "../types.ts";
import { createEphemeralAgent } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";

/** A step whose tool throws `error`, counting how many times it is invoked. */
function makeThrowingStepNode(
  retry: RetryConfig,
  error: unknown,
): { node: WorkflowNode; getCalls: () => number } {
  let calls = 0;
  const node = step("throwing-step", {
    tool: {
      id: "throwing",
      description: "always throws",
      // deno-lint-ignore require-await
      execute: async () => {
        calls++;
        throw error;
      },
      // deno-lint-ignore no-explicit-any
    } as any,
    retry,
  });
  return { node, getCalls: () => calls };
}

function makeContext(): WorkflowContext {
  return { input: {} };
}

function makeStepNode(retry: RetryConfig): WorkflowNode {
  // Cast through unknown because RetryConfig in tests may intentionally carry
  // invalid values that the step DSL's narrower types would reject at compile time.
  return step("test-step", {
    tool: {
      id: "noop",
      description: "noop tool",
      // deno-lint-ignore require-await
      execute: async () => ({ ok: true }),
      // deno-lint-ignore no-explicit-any
    } as any,
    retry,
  });
}

describe("workflow tenant registry scoping", () => {
  it("restores a release-less production environment without a synthetic cache scope", async () => {
    const tenant: CapturedTenantContext = {
      projectSlug: "workflow-environment-project",
      projectId: "workflow-environment-project-id",
      token: "<TOKEN>",
      productionMode: true,
      releaseId: null,
      environmentName: "Development",
    };
    const manager = new ProjectScopedRegistryManager<string>("skill");

    await runWithRequestContext(tenant, async () => {
      manager.register("environment-skill", "available");
    });

    await runWithCacheKeyContext(
      { projectId: "outer-project", mode: "production", versionId: "outer-release" },
      () =>
        runWithWorkflowTenant(tenant, async () => {
          assertEquals(manager.get("environment-skill"), "available");
          assertEquals(tryGetCacheKeyContext(), null);
          assertEquals(
            tryGetRegistryScopeId(),
            "workflow-environment-project-id:production:environment:Development",
          );
          assertEquals(getCurrentRequestContext()?.environmentName, "Development");
        }),
    );
  });

  it("scopes the distributed cache to the release of a release-backed tenant", async () => {
    const tenant: CapturedTenantContext = {
      projectSlug: "workflow-release-project",
      projectId: "workflow-release-project-id",
      token: "<TOKEN>",
      productionMode: true,
      releaseId: "release-1",
      environmentName: "production",
    };

    await runWithCacheKeyContext(
      { projectId: "outer-project", mode: "production", versionId: "outer-release" },
      () =>
        runWithWorkflowTenant(tenant, () => {
          assertEquals(
            tryGetCacheKeyContext(),
            {
              projectId: "workflow-release-project-id",
              mode: "production",
              versionId: "release-1",
            },
            "a release-backed tenant must scope the distributed cache to its own release",
          );
          return Promise.resolve();
        }),
    );
  });

  it("scopes the distributed cache to the branch of a preview tenant", async () => {
    const tenant: CapturedTenantContext = {
      projectSlug: "workflow-preview-project",
      projectId: "workflow-preview-project-id",
      token: "<TOKEN>",
      productionMode: false,
      releaseId: null,
      branch: "feature/x",
      environmentName: "preview",
    };

    await runWithCacheKeyContext(
      { projectId: "outer-project", mode: "production", versionId: "outer-release" },
      () =>
        runWithWorkflowTenant(tenant, () => {
          assertEquals(
            tryGetCacheKeyContext(),
            {
              projectId: "workflow-preview-project-id",
              mode: "preview",
              versionId: "feature/x",
            },
            "a preview tenant must scope the distributed cache to its own branch",
          );
          return Promise.resolve();
        }),
    );
  });
});

describe("StepExecutor retry validation", () => {
  it("rejects negative maxAttempts before executing the step", async () => {
    const executor = new StepExecutor({});
    const node = makeStepNode({ maxAttempts: -1 } as RetryConfig);

    await assertRejects(
      () => executor.execute(node, makeContext()),
      VeryfrontError,
      "maxAttempts",
    );
  });

  it("rejects when initialDelay is greater than maxDelay", async () => {
    const executor = new StepExecutor({});
    const node = makeStepNode({
      maxAttempts: 3,
      initialDelay: 5_000,
      maxDelay: 1_000,
    } as RetryConfig);

    await assertRejects(
      () => executor.execute(node, makeContext()),
      VeryfrontError,
      "initialDelay",
    );
  });

  it("rejects invalid backoff strategy", async () => {
    const executor = new StepExecutor({});
    const node = makeStepNode({
      maxAttempts: 2,
      // deno-lint-ignore no-explicit-any
      backoff: "geometric" as any,
    });

    await assertRejects(
      () => executor.execute(node, makeContext()),
      VeryfrontError,
      "backoff",
    );
  });

  it("accepts a valid retry config", async () => {
    const executor = new StepExecutor({});
    const node = makeStepNode({
      maxAttempts: 3,
      backoff: "exponential",
      initialDelay: 100,
      maxDelay: 1_000,
    });

    const result = await executor.execute(node, makeContext());
    assertEquals(result.success, true);
  });
});

describe("StepExecutor retry classification", () => {
  const retry: RetryConfig = {
    maxAttempts: 3,
    backoff: "fixed",
    initialDelay: 1,
    maxDelay: 1,
  };

  it("retries a VeryfrontError with a retryable status", async () => {
    const executor = new StepExecutor({});
    const { node, getCalls } = makeThrowingStepNode(
      retry,
      TIMEOUT_ERROR.create({ detail: "step timed out" }), // status 408 -> retryable
    );

    const result = await executor.execute(node, makeContext());
    assertEquals(result.success, false);
    assertEquals(getCalls(), 3); // exhausted all attempts
  });

  it("does NOT retry a plain error whose message merely contains '429'", async () => {
    const executor = new StepExecutor({});
    const { node, getCalls } = makeThrowingStepNode(
      retry,
      new Error("Found 429 items exceeding limit"),
    );

    const result = await executor.execute(node, makeContext());
    assertEquals(result.success, false);
    assertEquals(getCalls(), 1); // no retry — not a transient error
  });

  it("retries a system error with a transient network code", async () => {
    const executor = new StepExecutor({});
    const err = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const { node, getCalls } = makeThrowingStepNode(retry, err);

    const result = await executor.execute(node, makeContext());
    assertEquals(result.success, false);
    assertEquals(getCalls(), 3);
  });

  it("does not re-execute a successful tool when the completion hook fails", async () => {
    let toolCalls = 0;
    let errorHooks = 0;
    const executor = new StepExecutor({
      onStepComplete: () => {
        throw TIMEOUT_ERROR.create({ detail: "completion hook failed" });
      },
      onStepError: () => errorHooks++,
    });
    const node = step("successful-side-effect", {
      tool: {
        id: "side-effect",
        description: "Counts successful side effects",
        execute: () => {
          toolCalls++;
          return { ok: true };
        },
      } as never,
      retry: {
        maxAttempts: 3,
        backoff: "fixed",
        initialDelay: 0,
        maxDelay: 0,
      },
    });

    const result = await executor.execute(node, makeContext());

    assertEquals(result.success, false);
    assertEquals(result.error, "completion hook failed");
    assertEquals(toolCalls, 1);
    assertEquals(errorHooks, 1);
  });
});

describe("StepExecutor admission", () => {
  it("rejects a raw step with both an agent and a tool before either executes", async () => {
    let agentCalls = 0;
    let toolCalls = 0;
    const node = {
      id: "ambiguous-step",
      config: {
        type: "step",
        agent: {
          id: "agent",
          generate: () => {
            agentCalls++;
            return Promise.resolve({ text: "agent", status: "completed" });
          },
        },
        tool: {
          id: "tool",
          execute: () => {
            toolCalls++;
            return { source: "tool" };
          },
        },
      },
    } as unknown as WorkflowNode;

    await assertRejects(
      () => new StepExecutor({}).execute(node, makeContext()),
      VeryfrontError,
      "exactly one of 'agent' or 'tool'",
    );
    assertEquals(agentCalls, 0);
    assertEquals(toolCalls, 0);
  });

  it("rejects a zero step timeout before executing the tool", async () => {
    let toolCalls = 0;
    const node = step("zero-timeout", {
      tool: {
        id: "tool",
        description: "Must not execute",
        execute: () => {
          toolCalls++;
          return { ok: true };
        },
      } as never,
      timeout: 0,
    });

    await assertRejects(
      () => new StepExecutor({}).execute(node, makeContext()),
      VeryfrontError,
      "timeout must be greater than zero",
    );
    assertEquals(toolCalls, 0);
  });
});

describe("StepExecutor timeout isolation", () => {
  it("keeps the timeout when a tool rejects with an unrelated error while cancelling", async () => {
    let attempts = 0;
    const executor = new StepExecutor({ cancellationGracePeriod: 1_000 });
    const node = step("cancelling-step", {
      tool: {
        id: "cancelling-tool",
        description: "Wraps its cancellation in a non-retryable framework error",
        execute: (_input: unknown, context?: { abortSignal?: AbortSignal }) => {
          attempts++;
          return new Promise((_resolve, reject) => {
            context?.abortSignal?.addEventListener(
              "abort",
              () => reject(INVALID_ARGUMENT.create({ detail: "cancelled" })),
              { once: true },
            );
          });
        },
        // deno-lint-ignore no-explicit-any
      } as any,
      timeout: 5,
      retry: { maxAttempts: 2, backoff: "fixed", initialDelay: 1, maxDelay: 1 },
    });

    const result = await executor.execute(node, makeContext());

    // Only the dispatched integration-call refusal may replace the step timeout; a
    // tool's own 4xx error must not suppress the timeout or its retry.
    assertEquals(result.success, false);
    assertEquals(attempts, 2);
    assertEquals(result.error?.includes("timed out after 5ms"), true);
  });

  it("stops waiting after the cancellation grace when a timed-out tool never settles", async () => {
    using time = new FakeTime();
    const operation = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    let completions = 0;
    let attempts = 0;
    const executor = new StepExecutor({
      cancellationGracePeriod: 5,
      onStepComplete: () => completions++,
    });
    const node = step("never-settling-step", {
      tool: {
        id: "never-settling-tool",
        description: "Never settles and ignores cancellation",
        execute: (_input: unknown, context?: { abortSignal?: AbortSignal }) => {
          attempts++;
          receivedSignal = context?.abortSignal;
          started.resolve();
          return operation.promise;
        },
        // deno-lint-ignore no-explicit-any
      } as any,
      timeout: 5,
      retry: {
        maxAttempts: 2,
        backoff: "fixed",
        initialDelay: 1,
        maxDelay: 1,
      },
    });

    const execution = executor.execute(node, makeContext(), undefined, "run-never-settling");
    await started.promise;
    await time.tickAsync(5);
    await time.tickAsync(5);
    const result = await execution;

    let stopped = false;
    const stopWait = executor.waitForExecutionStopped("run-never-settling").then(() => {
      stopped = true;
    });
    await time.tickAsync(0);
    assertEquals(stopped, false);

    // A late rejection must remain observed after the public execution settles.
    operation.reject(new Error("late tool rejection"));
    await time.tickAsync(0);
    await stopWait;
    assertEquals(stopped, true);

    assertEquals(result.success, false);
    assertEquals(result.error?.includes("timed out after 5ms"), true);
    assertEquals(receivedSignal instanceof AbortSignal, true);
    assertEquals(receivedSignal?.aborted, true);
    assertEquals(completions, 0);
    assertEquals(attempts, 1);
  });

  it("does not retain stop evidence for settled runs (#2365)", async () => {
    const node = step("finish", {
      tool: {
        id: "finish-tool",
        description: "Settles immediately",
        execute: () => Promise.resolve({ ok: true }),
        // deno-lint-ignore no-explicit-any
      } as any,
    });
    const executor = new StepExecutor();

    for (let index = 0; index < 25; index++) {
      const result = await executor.execute(node, makeContext(), undefined, `run-${index}`);
      assertEquals(result.success, true);
    }
    await Promise.resolve();

    const retained = (executor as unknown as { executionOperations: Map<string, unknown> })
      .executionOperations;
    assertEquals(retained.size, 0);
  });

  it("does not overlap retries when a timed-out tool ignores cancellation", async () => {
    using time = new FakeTime();
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const operations: Array<PromiseWithResolvers<void>> = [];
    let attempts = 0;
    let active = 0;
    let maxActive = 0;
    const signals: Array<AbortSignal | undefined> = [];
    const node = step("slow-step", {
      tool: {
        id: "slow-tool",
        description: "Ignores cancellation and settles later",
        execute: async (_input: unknown, context?: { abortSignal?: AbortSignal }) => {
          attempts++;
          active++;
          maxActive = Math.max(maxActive, active);
          signals.push(context?.abortSignal);
          const operation = Promise.withResolvers<void>();
          operations.push(operation);
          (attempts === 1 ? firstStarted : secondStarted).resolve();
          try {
            await operation.promise;
            return { ok: true };
          } finally {
            active--;
          }
        },
        // deno-lint-ignore no-explicit-any
      } as any,
      timeout: 5,
      retry: {
        maxAttempts: 2,
        backoff: "fixed",
        initialDelay: 1,
        maxDelay: 1,
      },
    });

    const execution = new StepExecutor({}).execute(node, makeContext());
    await firstStarted.promise;
    await time.tickAsync(5);
    assertEquals(attempts, 1);
    assertEquals(active, 1);
    operations[0]!.resolve();
    await time.tickAsync(1);
    await secondStarted.promise;
    await time.tickAsync(5);
    operations[1]!.resolve();
    const result = await execution;

    assertEquals(result.success, false);
    assertEquals(attempts, 2);
    assertEquals(maxActive, 1);
    assertEquals(signals.every((signal) => signal instanceof AbortSignal), true);
    assertEquals(signals.every((signal) => signal?.aborted), true);
  });
});

describe("StepExecutor agent node ownership", () => {
  it("keeps configured instance memory separate from step state", async () => {
    const model = scriptedModel([{ text: "Complete" }, { text: "Complete" }], { only: "generate" });
    const agent = createEphemeralAgent({
      system: "Process a work item.",
      model: "custom/step",
      resolveModelTransport: () => ({ model }),
      memory: { type: "conversation" },
    });
    const executor = new StepExecutor({});
    for (const input of ["Item A", "Item B"]) {
      const node = step("process", { agent, input });
      const result = await executor.execute(node, makeContext());
      assertEquals(result.success, true);
    }
    const inputs = model.calls.map(({ prompt }) =>
      prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
          : []
      )
    );
    assertEquals(inputs, [["Item A"], ["Item B"]]);
    assertEquals((await agent.getMemoryStats()).totalMessages, 0);
  });
  it("wraps the whole retry loop with the actual first resolved input", async () => {
    let resolutions = 0;
    let executions = 0;
    let admissions = 0;
    const order: string[] = [];
    const executor = new StepExecutor({
      agentRegistry: {
        get: () => ({
          id: "research-agent",
          generate: () => {
            executions++;
            order.push("execute");
            if (executions === 1) throw TIMEOUT_ERROR.create({ detail: "retry" });
            return { text: "done" };
          },
        }),
      } as never,
      runAgentNode: async (invocation) => {
        admissions++;
        assertEquals([invocation.nodeId, invocation.runId, invocation.agentId, invocation.input], [
          "research",
          "root",
          "research-agent",
          "input-1",
        ]);
        order.push("admit");
        const result = await invocation.execute();
        order.push("finalize");
        return result;
      },
    });
    const node = step("research", {
      agent: "research-agent",
      input: () => `input-${++resolutions}`,
      retry: { maxAttempts: 2, backoff: "fixed", initialDelay: 1, maxDelay: 1 },
    });
    const result = await executor.execute(node, makeContext(), undefined, "root");
    assertEquals(result.success, true);
    assertEquals([admissions, executions, resolutions], [1, 2, 2]);
    assertEquals(order, ["admit", "execute", "execute", "finalize"]);
  });

  it("does not restart local execution when the owning finalization transport fails", async () => {
    let executions = 0;
    let admissions = 0;
    const executor = new StepExecutor({
      agentRegistry: {
        get: () => ({
          id: "research-agent",
          generate: () => {
            executions++;
            return { text: "done" };
          },
        }),
      } as never,
      runAgentNode: async (invocation) => {
        admissions++;
        await invocation.execute();
        throw TIMEOUT_ERROR.create({ detail: "finalization acknowledgement lost" });
      },
    });
    const result = await executor.execute(
      step("research", {
        agent: "research-agent",
        retry: { maxAttempts: 2, backoff: "fixed", initialDelay: 1, maxDelay: 1 },
      }),
      makeContext(),
      undefined,
      "root",
    );
    assertEquals(result.success, false);
    assertEquals([admissions, executions], [1, 1]);
  });

  it("returns a durable node replay without executing the local agent", async () => {
    let executions = 0;
    const receipt = { success: true, output: { text: "persisted" }, executionTime: 0 };
    const executor = new StepExecutor({
      agentRegistry: {
        get: () => ({
          id: "research-agent",
          generate: () => {
            executions++;
            return { text: "wrong" };
          },
        }),
      } as never,
      runAgentNode: () => Promise.resolve(receipt),
    });
    assertEquals(
      await executor.execute(
        step("research", { agent: "research-agent" }),
        makeContext(),
        undefined,
        "root",
      ),
      receipt,
    );
    assertEquals(executions, 0);
  });

  it("does not report a timed-out child terminal until the local operation settles", async () => {
    using time = new FakeTime();
    const started = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<{ text: string }>();
    let terminal = false;
    const executor = new StepExecutor({
      cancellationGracePeriod: 1,
      agentRegistry: {
        get: () => ({
          id: "research-agent",
          generate: () => {
            started.resolve();
            return settle.promise;
          },
        }),
      } as never,
      runAgentNode: async (invocation) => {
        const result = await invocation.execute();
        terminal = true;
        return result;
      },
    });
    const pending = executor.execute(
      step("research", { agent: "research-agent", timeout: 5 }),
      makeContext(),
      undefined,
      "root",
    );
    await started.promise;
    await time.tickAsync(6);
    assertEquals(terminal, false);
    settle.resolve({ text: "late" });
    assertEquals((await pending).success, false);
    assertEquals(terminal, true);
  });

  it("drains an aborted agent operation before its exceptional continuation settles", async () => {
    using time = new FakeTime();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<{ text: string }>();
    let terminal = false;
    const executor = new StepExecutor({
      cancellationGracePeriod: 1,
      agentRegistry: {
        get: () => ({
          id: "research-agent",
          generate: () => {
            started.resolve();
            return settle.promise;
          },
        }),
      } as never,
      runAgentNode: async (invocation) => {
        try {
          return await invocation.execute(controller.signal);
        } finally {
          terminal = true;
        }
      },
    });
    const pending = executor.execute(
      step("research", { agent: "research-agent", timeout: 10000 }),
      makeContext(),
      undefined,
      "root",
    );
    const observed = pending.catch(() => undefined);
    await started.promise;
    controller.abort(new Error("Lease lost"));
    try {
      await time.tickAsync(2);
      await time.tickAsync(2);
      assertEquals(terminal, false, "an abort exception must not detach unfinished local effects");
    } finally {
      settle.resolve({ text: "late" });
      await observed;
    }
    assertEquals(terminal, true);
  });

  it("settles a failed node independently of a blocked sibling in the same workflow", async () => {
    using time = new FakeTime();
    const failedStarted = Promise.withResolvers<void>();
    const siblingStarted = Promise.withResolvers<void>();
    const failedSettle = Promise.withResolvers<{ text: string }>();
    const siblingSettle = Promise.withResolvers<{ text: string }>();
    const terminal: string[] = [];
    const executor = new StepExecutor({
      cancellationGracePeriod: 1,
      agentRegistry: {
        get: (id: string) => ({
          id,
          generate: () => {
            (id === "failed" ? failedStarted : siblingStarted).resolve();
            return id === "failed" ? failedSettle.promise : siblingSettle.promise;
          },
        }),
      } as never,
      runAgentNode: async (invocation) => {
        const result = await invocation.execute();
        terminal.push(invocation.nodeId);
        return result;
      },
    });
    const sibling = executor.execute(
      step("sibling", { agent: "sibling", timeout: 10000 }),
      makeContext(),
      undefined,
      "shared",
    );
    const failed = executor.execute(
      step("failed", { agent: "failed", timeout: 5 }),
      makeContext(),
      undefined,
      "shared",
    );
    await Promise.all([failedStarted.promise, siblingStarted.promise]);
    try {
      await time.tickAsync(6);
      failedSettle.resolve({ text: "late" });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      assertEquals(terminal, ["failed"]);
      assertEquals((await failed).success, false);
    } finally {
      siblingSettle.resolve({ text: "done" });
      await Promise.all([failed, sibling]);
    }
    assertEquals(terminal, ["failed", "sibling"]);
  });

  it("does not wrap ordinary tool nodes", async () => {
    let admissions = 0;
    const executor = new StepExecutor({
      toolRegistry: { get: () => ({ id: "echo", execute: () => "ok" }) } as never,
      runAgentNode: (invocation) => {
        admissions++;
        return invocation.execute();
      },
    });
    assertEquals(
      (await executor.execute(step("echo", { tool: "echo" }), makeContext())).success,
      true,
    );
    assertEquals(admissions, 0);
  });
});

describe("StepExecutor run scoping", () => {
  it("awaits the node-start acknowledgement before executing the step", async () => {
    const started = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const order: string[] = [];
    const executor = new StepExecutor({
      toolRegistry: {
        get: () => ({
          id: "echo",
          execute: () => {
            order.push("execute");
            return "done";
          },
        }),
      } as never,
      onStepStart: async (nodeId, _input, runId) => {
        assertEquals([nodeId, runId], ["research", "run-workflow"]);
        order.push("start");
        started.resolve();
        await acknowledged.promise;
        order.push("acknowledged");
      },
    });
    const pending = executor.execute(
      { id: "research", config: { type: "step", tool: "echo" } } as never,
      makeContext(),
      undefined,
      "run-workflow",
    );
    await started.promise;
    assertEquals(order, ["start"]);
    acknowledged.resolve();
    assertEquals((await pending).success, true);
    assertEquals(order, ["start", "acknowledged", "execute"]);
  });

  it("does not execute when the node-start acknowledgement fails", async () => {
    let executions = 0;
    const executor = new StepExecutor({
      toolRegistry: {
        get: () => ({
          id: "echo",
          execute: () => {
            executions++;
          },
        }),
      } as never,
      onStepStart: () => Promise.reject(new Error("Node start was not committed")),
    });
    const result = await executor.execute(
      { id: "research", config: { type: "step", tool: "echo" } } as never,
      makeContext(),
      undefined,
      "run-workflow",
    );
    assertEquals(result.success, false);
    assertEquals(result.error, "Node start was not committed");
    assertEquals(executions, 0);
  });

  it("passes the run id to every step lifecycle hook", async () => {
    const started: Array<[string, string | undefined]> = [];
    const completed: Array<[string, string | undefined]> = [];

    const executor = new StepExecutor({
      toolRegistry: {
        get: () => ({
          id: "echo",
          execute: () => ({ ok: true }),
        }),
      } as never,
      onStepStart: (nodeId, _input, runId) => started.push([nodeId, runId]),
      onStepComplete: (nodeId, _output, runId) => completed.push([nodeId, runId]),
    });

    const node = { id: "s1", config: { type: "step", tool: "echo" } } as never;
    await executor.execute(node, { input: {} } as never, undefined, "run-abc");

    assertEquals(started, [["s1", "run-abc"]]);
    assertEquals(completed, [["s1", "run-abc"]]);
  });

  it("tells every lifecycle hook which step and attempt it reports", async () => {
    const seen: unknown[] = [];
    let calls = 0;
    const executor = new StepExecutor({
      toolRegistry: {
        get: () => ({
          id: "flaky",
          execute: () => {
            if (++calls === 1) {
              throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
            }
            return { ok: true };
          },
        }),
      } as never,
      onStepStart: (nodeId, _input, _runId, info) => seen.push(["start", nodeId, info]),
      onStepComplete: (nodeId, _output, _runId, info) => seen.push(["complete", nodeId, info]),
      onStepError: (nodeId, _error, _runId, info) => seen.push(["error", nodeId, info]),
    });
    const node = {
      id: "collect",
      config: {
        type: "step",
        tool: "flaky",
        retry: { maxAttempts: 2, backoff: "fixed", initialDelay: 1, maxDelay: 1 },
      },
    } as never;

    const result = await executor.execute(node, makeContext(), undefined, "run-abc", ["batch"]);

    assertEquals(result.success, true);
    // A retried step starts once per attempt and settles once.
    assertEquals(seen, [
      ["start", "collect", { kind: "tool", executionPath: ["batch"], attempt: 1 }],
      ["start", "collect", { kind: "tool", executionPath: ["batch"], attempt: 2 }],
      ["complete", "collect", { kind: "tool", executionPath: ["batch"], attempt: 2 }],
    ]);
  });

  it("settles a step only after its completion and error hooks have", async () => {
    for (const fails of [false, true]) {
      const order: string[] = [];
      const hook = async () => {
        await Promise.resolve();
        order.push("hook");
      };
      const executor = new StepExecutor({
        toolRegistry: {
          get: () => ({
            id: "echo",
            execute: () => {
              if (fails) throw new Error("nope");
              return "done";
            },
          }),
        } as never,
        onStepComplete: hook,
        onStepError: hook,
      });
      const result = await executor.execute(
        { id: "post", config: { type: "step", tool: "echo" } } as never,
        makeContext(),
      );
      order.push("settled");
      assertEquals(result.success, !fails);
      assertEquals(order, ["hook", "settled"]);
    }
  });

  it("reports the run id for a failing step", async () => {
    const errors: Array<[string, string | undefined]> = [];

    const executor = new StepExecutor({
      toolRegistry: {
        get: () => ({
          id: "boom",
          execute: () => {
            throw new Error("nope");
          },
        }),
      } as never,
      onStepError: (nodeId, _error, runId) => errors.push([nodeId, runId]),
    });

    const node = { id: "s2", config: { type: "step", tool: "boom" } } as never;
    const result = await executor.execute(node, { input: {} } as never, undefined, "run-xyz");

    assertEquals(result.success, false);
    assertEquals(errors, [["s2", "run-xyz"]]);
  });
});

describe("StepExecutor agent structured output", () => {
  /** An agent whose `generate()` returns `response`, as the real runtime does. */
  function makeAgentStepNode(response: Record<string, unknown>): WorkflowNode {
    return step("extract", {
      agent: {
        id: "extractor",
        generate: () => Promise.resolve(response),
        // deno-lint-ignore no-explicit-any
      } as any,
    });
  }

  for (const data of [false, 0, null, "", [1, 2]]) {
    it(`preserves data and object for ${JSON.stringify(data)}`, async () => {
      const result = await new StepExecutor({}).execute(
        makeAgentStepNode({ text: JSON.stringify(data), data, status: "completed" }),
        makeContext(),
      );
      assertEquals(result.output, {
        text: JSON.stringify(data),
        data,
        object: data,
        status: "completed",
      });
    });
  }

  it("forwards the validated object from an agent declaring an outputSchema", async () => {
    const node = makeAgentStepNode({
      text: '{"name":"Max"}',
      object: { name: "Max" },
      status: "completed",
      usage: { totalTokens: 7 },
    });

    const result = await new StepExecutor({}).execute(node, makeContext());

    assertEquals(result.success, true);
    // A later step reads `context.extract.object`; dropping it here makes the
    // agent's structured output unreachable from inside a workflow.
    assertEquals((result.output as { object?: unknown }).object, { name: "Max" });
  });

  it("still forwards the other response fields alongside the object", async () => {
    const toolCalls = [{ id: "c1", name: "lookup", args: {} }];
    const node = makeAgentStepNode({
      text: '{"name":"Max"}',
      object: { name: "Max" },
      toolCalls,
      status: "completed",
      usage: { totalTokens: 7 },
    });

    const result = await new StepExecutor({}).execute(node, makeContext());

    assertEquals(result.output, {
      text: '{"name":"Max"}',
      toolCalls,
      status: "completed",
      usage: { totalTokens: 7 },
      data: { name: "Max" },
      object: { name: "Max" },
    });
  });

  it("survives a durable round-trip unchanged", async () => {
    // The durable path persists workflow context with JSON.stringify, which
    // drops undefined-valued keys. If the stored output carried any, the same
    // run would present one shape in memory and another after a pause/resume.
    const node = makeAgentStepNode({
      text: "hi",
      toolCalls: undefined,
      object: undefined,
      status: "completed",
      usage: undefined,
    });

    const result = await new StepExecutor({}).execute(node, makeContext());

    assertEquals(result.output, JSON.parse(JSON.stringify(result.output)));
  });

  it("omits response fields the agent did not produce", async () => {
    // Not just `object`: `toolCalls` and `usage` were stored as present-but-
    // undefined keys, so `"usage" in ctx.step` answered differently before and
    // after a resume.
    const node = makeAgentStepNode({ text: "hi", status: "completed" });

    const result = await new StepExecutor({}).execute(node, makeContext());

    assertEquals(Object.keys(result.output as object), ["text", "status"]);
  });

  it("omits the object key entirely for an agent with no outputSchema", async () => {
    const node = makeAgentStepNode({
      text: "plain text",
      status: "completed",
      usage: { totalTokens: 3 },
    });

    const result = await new StepExecutor({}).execute(node, makeContext());

    // Absent, not present-and-undefined, so a schemaless agent's output gains
    // no key and the fields it did produce are untouched.
    assertEquals(Object.hasOwn(result.output as object, "object"), false);
    assertEquals((result.output as { usage?: unknown }).usage, { totalTokens: 3 });
  });
});

describe("StepExecutor node states", () => {
  it("removes stale terminal fields when a step changes outcome", () => {
    const executor = new StepExecutor({});
    const failed: NodeState = {
      nodeId: "step",
      status: "failed",
      attempt: 1,
      startedAt: new Date(0),
      completedAt: new Date(1),
      error: "old failure",
    };
    const completed: NodeState = {
      nodeId: "step",
      status: "completed",
      attempt: 1,
      startedAt: new Date(0),
      completedAt: new Date(1),
      output: { stale: true },
    };

    const success = executor.createCompletedState(
      { success: true, output: { fresh: true }, executionTime: 1 },
      failed,
    );
    const failure = executor.createCompletedState(
      { success: false, error: "new failure", executionTime: 1 },
      completed,
    );

    assertEquals(success.status, "completed");
    assertEquals(success.output, { fresh: true });
    assertEquals(Object.hasOwn(success, "error"), false);
    assertEquals(failure.status, "failed");
    assertEquals(failure.error, "new failure");
    assertEquals(Object.hasOwn(failure, "output"), false);
  });
});

describe("StepExecutor tool context", () => {
  /** A tool step that records the context the executor hands its tool. */
  async function captureToolContext(
    context: WorkflowContext,
  ): Promise<ToolExecutionContext> {
    let captured: ToolExecutionContext | undefined;
    const node = step("capture", {
      tool: {
        id: "capture",
        description: "Capture the tool context",
        execute: (_input: unknown, toolContext: ToolExecutionContext) => {
          captured = toolContext;
          return Promise.resolve({ ok: true });
        },
        // deno-lint-ignore no-explicit-any
      } as any,
    });
    const result = await new StepExecutor({}).execute(node, context);
    assertEquals(result.success, true);
    return captured!;
  }

  it("gives a tenantless tool step no own credential or project fields", async () => {
    const context = await captureToolContext(makeContext());

    assertEquals(context.agentId, "workflow");
    assertEquals(isWorkflowToolStepContext(context), true);
    assertEquals(
      isWorkflowToolStepContext({ ...context }),
      true,
      "a tool that copies its context keeps the marker",
    );
    assertEquals(
      Object.keys(context).includes("workflowStep"),
      false,
      "the marker is not a field application context can set",
    );
    for (
      const key of [
        "authToken",
        "projectSlug",
        "projectId",
        "productionMode",
        "releaseId",
        "branch",
        "environmentName",
      ]
    ) {
      assertEquals(
        Object.hasOwn(context, key),
        false,
        `an own "${key}" would claim the run's credential and block the runtime fallback`,
      );
    }
  });

  it("gives a tool step every field of the workflow context tenant", async () => {
    const tenant: CapturedTenantContext = {
      projectSlug: "tenant-project",
      projectId: "tenant-project-id",
      token: "tenant-token",
      productionMode: true,
      releaseId: "release-1",
      branch: "main",
      environmentName: "production",
    };

    const context = await captureToolContext({ ...makeContext(), _tenant: tenant });

    assertEquals(isWorkflowToolStepContext(context), true);
    assertEquals(context.authToken, "tenant-token");
    assertEquals(context.projectSlug, "tenant-project");
    assertEquals(context.projectId, "tenant-project-id");
    assertEquals(context.productionMode, true);
    assertEquals(context.releaseId, "release-1");
    assertEquals(context.branch, "main");
    assertEquals(context.environmentName, "production");
  });
});

describe("StepExecutor agent answers", () => {
  /** An agent with `config`, recording what each `generate()` asked for. */
  function answeringAgent(config: Record<string, unknown>, calls: Record<string, unknown>[]) {
    return {
      id: "triage",
      config,
      generate: (request: Record<string, unknown>) => {
        calls.push(request);
        return Promise.resolve({
          text: '{"answer":"Urgent"}',
          object: { answer: "Urgent" },
          status: "completed",
        });
      },
      // deno-lint-ignore no-explicit-any
    } as any;
  }

  it("asks an agent that declares answers for one of them, and keeps it as the step's object", async () => {
    const calls: Record<string, unknown>[] = [];
    const node = step("triage", {
      agent: answeringAgent({ answers: ["Urgent", "Normal", "Low"] }, calls),
    });

    const result = await new StepExecutor({}).execute(node, makeContext());

    assertEquals(calls[0]?.outputSchema, {
      type: "object",
      properties: { answer: { type: "string", enum: ["Urgent", "Normal", "Low"] } },
      required: ["answer"],
      additionalProperties: false,
    });
    assertEquals((result.output as { object?: unknown }).object, { answer: "Urgent" });
  });

  it("leaves the request alone for an agent with no answers, or with an outputSchema of its own", async () => {
    for (
      const config of [
        {},
        { answers: [] },
        {
          answers: ["Urgent"],
          outputSchema: { type: "object", properties: { name: { type: "string" } } },
        },
      ]
    ) {
      const calls: Record<string, unknown>[] = [];
      await new StepExecutor({}).execute(
        step("triage", { agent: answeringAgent(config, calls) }),
        makeContext(),
      );
      assertEquals("outputSchema" in (calls[0] ?? {}), false, JSON.stringify(config));
    }
  });
});
