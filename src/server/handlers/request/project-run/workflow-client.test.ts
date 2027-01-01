import "#veryfront/schemas/_test-setup.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { VeryfrontError } from "#veryfront/errors";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import {
  createProgressBackendOpener,
  createRuntimeWorkflowClient,
  withRuntimeStepRegistries,
} from "./workflow-client.ts";

describe("runtime workflow client", () => {
  it("fills missing registries without replacing configured steps", () => {
    const defaults = withRuntimeStepRegistries().executor?.stepExecutor;
    assertStrictEquals(defaults?.agentRegistry, agentRegistry);
    assertStrictEquals(defaults?.toolRegistry, toolRegistry);

    const custom = { get: () => undefined };
    const stepExecutor = { agentRegistry: custom, defaultTimeout: 321 };
    const configured = withRuntimeStepRegistries({ executor: { stepExecutor } });
    assertStrictEquals(configured.executor?.stepExecutor?.agentRegistry, custom);
    assertStrictEquals(configured.executor?.stepExecutor?.toolRegistry, toolRegistry);
    assertEquals(configured.executor?.stepExecutor?.defaultTimeout, 321);
    assertEquals(stepExecutor, { agentRegistry: custom, defaultTimeout: 321 });
    const tools = withRuntimeStepRegistries({
      executor: { stepExecutor: { toolRegistry: custom } },
    });
    assertStrictEquals(tools.executor?.stepExecutor?.toolRegistry, custom);
  });

  it("requires both the canonical run and event token when opening progress", async () => {
    for (const [canonicalRunId, eventToken] of [["run", undefined], [undefined, "event"]]) {
      const open = createProgressBackendOpener({
        request: {
          kind: "workflow",
          target: "publish",
          projectId: "project",
          runId: "attempt",
          canonicalRunId,
        },
        apiUrl: "https://api.example.test",
        authToken: "synthetic",
        eventToken,
        deps: { sleep: () => Promise.resolve() },
      });
      const error = await assertRejects(open, VeryfrontError) as VeryfrontError;
      assertEquals(
        error.detail,
        "Workflow progress in the control plane requires a run identity and its event token",
      );
    }
  });

  it("propagates a progress backend failure without falling back to another store", async () => {
    const failure = new Error("progress unavailable");
    const error = await assertRejects(() =>
      createRuntimeWorkflowClient(undefined, {
        projectId: "project",
        openProgressBackend: () => Promise.reject(failure),
      })
    );
    assertStrictEquals(error, failure);
  });
});
