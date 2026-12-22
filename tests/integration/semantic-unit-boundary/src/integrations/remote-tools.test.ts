/**
 * Workflow integration calls against a replaced `VeryfrontError[Symbol.hasInstance]`.
 *
 * These cases replace a static on a shared error class and install a
 * process-global fetch transport, so they belong in the semantic integration suite.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { refreshEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { TIMEOUT_ERROR, VeryfrontError } from "#veryfront/errors";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import { runRemoteIntegrationTool } from "#veryfront/integrations/remote-tools.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { markWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";

const ENV_KEYS = ["PROXY_MODE", "VERYFRONT_API_BASE_URL", "VERYFRONT_API_TOKEN"] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, getEnv(key)]));

/** Send one call, abort it with a step timeout once it is sent, and return what it threw. */
async function timedOutAfterSend(hasInstance: () => boolean): Promise<unknown> {
  const controller = new AbortController();
  const context = markWorkflowToolStepContext({
    agentId: "workflow",
    abortSignal: controller.signal,
  });
  const timeout = TIMEOUT_ERROR.create({ detail: "step timed out" });
  return await withMockFetch(
    () => {
      queueMicrotask(() => controller.abort(timeout));
      return new Promise<Response>(() => {});
    },
    async () => {
      Object.defineProperty(VeryfrontError, Symbol.hasInstance, {
        value: hasInstance,
        configurable: true,
      });
      try {
        await runRemoteIntegrationTool("github__list_repos", {}, context);
        throw new Error("the timed-out call resolved instead of throwing");
      } catch (error) {
        return error;
      } finally {
        Reflect.deleteProperty(VeryfrontError, Symbol.hasInstance);
      }
    },
  );
}

describe("runRemoteIntegrationTool with a replaced VeryfrontError hasInstance", () => {
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) deleteEnv(key);
      else setEnv(key, value);
    }
    refreshEnvironmentConfig();
  });

  it("still fences a sent call the step timeout aborted", async () => {
    for (const key of ENV_KEYS) deleteEnv(key);
    setEnv("VERYFRONT_API_BASE_URL", "https://api.test");
    setEnv("VERYFRONT_API_TOKEN", "env-token");
    refreshEnvironmentConfig();

    const hidden = await timedOutAfterSend(() => false);
    assertEquals(snapshotVeryfrontError(hidden)?.slug, "integration-tool-call-refused");
    assertEquals(snapshotVeryfrontError(hidden)?.status, 422);

    const throwing = await timedOutAfterSend(() => {
      throw new Error("replaced hasInstance");
    });
    assertEquals(snapshotVeryfrontError(throwing)?.slug, "integration-tool-call-refused");
  });
});
