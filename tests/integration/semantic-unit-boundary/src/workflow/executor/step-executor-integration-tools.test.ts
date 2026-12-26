/**
 * Workflow tool steps that call integration tools.
 *
 * These cases set process environment and host secrets and install a
 * process-global fetch transport, so they belong in the semantic integration suite.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { deleteHostSecret, setHostSecret } from "#veryfront/platform/compat/process/env.ts";
import { refreshEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { runRemoteIntegrationTool } from "#veryfront/integrations/remote-tools.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import { tool } from "#veryfront/tool/factory.ts";
import { step } from "#veryfront/workflow/dsl/step.ts";
import type {
  CapturedTenantContext,
  RetryConfig,
  WorkflowContext,
} from "#veryfront/workflow/types.ts";
import { runWithWorkflowTenant, StepExecutor } from "#veryfront/workflow/executor/step-executor.ts";

function makeContext(): WorkflowContext {
  return { input: {} };
}

describe("StepExecutor integration tool calls", () => {
  const ENV_KEYS = [
    "PROXY_MODE",
    "VERYFRONT_API_BASE_URL",
    "VERYFRONT_API_URL",
    "VERYFRONT_API_TOKEN",
    "VERYFRONT_API_KEY",
    "VERYFRONT_PROJECT_SLUG",
  ] as const;
  const originalEnv = new Map(ENV_KEYS.map((key) => [key, getEnv(key)]));

  function setIntegrationEnv(overrides: Record<string, string>): void {
    for (const key of ENV_KEYS) deleteEnv(key);
    for (const [key, value] of Object.entries(overrides)) setEnv(key, value);
    refreshEnvironmentConfig();
  }

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) deleteEnv(key);
      else setEnv(key, value);
    }
    refreshEnvironmentConfig();
  });

  /** A workflow step whose tool calls `salesforce__list_cases` with the step context. */
  function runListCasesStep(
    retry?: RetryConfig,
    timeout?: number,
  ): Promise<{ success: boolean; output?: unknown; error?: string }> {
    const executor = new StepExecutor({});
    const node = step("list-cases", {
      ...(retry ? { retry } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      tool: {
        id: "list-cases",
        description: "List Salesforce cases",
        execute: (_input: unknown, context: ToolExecutionContext) =>
          runRemoteIntegrationTool(
            "salesforce__list_cases",
            { q: "SELECT Id FROM Case LIMIT 3" },
            context,
          ),
        // deno-lint-ignore no-explicit-any
      } as any,
    });
    return executor.execute(node, makeContext());
  }

  it("authenticates a tenantless run with the environment token", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let authorization: string | null = null;
    const result = await withMockFetch(async (input, init) => {
      authorization = new Request(input, init).headers.get("Authorization");
      return Response.json({
        content: [{ type: "text", text: '{"data":[{"Id":"500A"}]}' }],
        structuredContent: { data: [{ Id: "500A" }] },
      });
    }, runListCasesStep);

    assertEquals(authorization, "Bearer env-token");
    assertEquals(result.success, true);
    assertEquals(result.output, { data: [{ Id: "500A" }] });
  });

  it("authenticates a tenant run with the tenant token", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    const tenant: CapturedTenantContext = {
      projectSlug: "tenant-project",
      token: "tenant-token",
      productionMode: false,
    };

    let authorization: string | null = null;
    let projectSlug: string | null = null;
    const result = await withMockFetch(async (input, init) => {
      const request = new Request(input, init);
      authorization = request.headers.get("Authorization");
      projectSlug = request.headers.get("x-veryfront-project-slug");
      return Response.json({ structuredContent: { data: [] } });
    }, () => runWithWorkflowTenant(tenant, runListCasesStep));

    assertEquals(authorization, "Bearer tenant-token");
    assertEquals(projectSlug, "tenant-project");
    assertEquals(result.success, true);
  });

  it("fails the step with the status when the API refuses the call", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const result = await withMockFetch(
      () =>
        Promise.resolve(Response.json({
          error: "authorization-denied",
          status: 403,
          message: "Insufficient permissions to use this integration tool",
        }, { status: 403 })),
      runListCasesStep,
    );

    assertEquals(result.success, false);
    assertEquals(
      result.error,
      "The Veryfront API refused this workflow run's token for list_cases (Salesforce); " +
        "Salesforce was not called: the token lacks a permission this call needs " +
        "(the API answered 403)",
    );
  });

  it("names a native API permission refusal and never retries the step", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    let calls = 0;
    const result = await withMockFetch(
      () => {
        calls++;
        return Promise.resolve(Response.json({
          isError: true,
          content: [{
            type: "text",
            text: "Insufficient permissions to use this integration tool",
          }],
          _meta: {
            condition: {
              slug: "authorization-denied",
              status: 403,
              retryable: false,
              detail: "Access denied: requires project.integrations.read",
            },
          },
        }));
      },
      () => runListCasesStep({ maxAttempts: 3, backoff: "fixed", initialDelay: 1 }),
    );
    assertEquals(result.success, false);
    assertEquals(calls, 1);
    assertEquals(
      result.error,
      "The Veryfront API refused this workflow run's token for list_cases (Salesforce); " +
        "Salesforce was not called: the token lacks project.integrations.read. The person or key " +
        "that started the run, or the schedule's writer, needs project.integrations.read in this project.",
    );
  });

  it("does not retry a permanent refusal under the step's retry policy", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let calls = 0;
    const result = await withMockFetch(
      () => {
        calls++;
        return Promise.resolve(Response.json({
          error: "authorization-denied",
          status: 403,
          message: "Insufficient permissions to use this integration tool",
        }, { status: 403 }));
      },
      () => runListCasesStep({ maxAttempts: 3, backoff: "fixed", initialDelay: 1 }),
    );

    assertEquals(result.success, false);
    assertEquals(calls, 1);
  });

  it("never replays a sent call when the step times out", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let calls = 0;
    const result = await withMockFetch(
      (_input, init) => {
        calls++;
        // The request is sent and never answered; it settles only when the step aborts it.
        const signal = observeFetchRequestInit(init).signal;
        return new Promise<Response>((_resolve, reject) => {
          if (!signal) return reject(new Error("the call carried no abort signal"));
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      // A timeout is transient to the default retry policy, so without the fence
      // the second attempt would send the call again.
      () => runListCasesStep({ maxAttempts: 2, backoff: "fixed", initialDelay: 1 }, 20),
    );

    assertEquals(calls, 1, "a call that may have run must not be sent again");
    assertEquals(result.success, false);
    assertEquals(
      result.error,
      "Salesforce did not return a result for list_cases before the step timed out in this " +
        "workflow run: the call was sent and may have run, so it is not retried automatically",
    );
  });

  it("never replays a call the API failed after it was sent", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    // Every status the step retry policy treats as transient.
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      let calls = 0;
      const result = await withMockFetch(
        () => {
          calls++;
          if (calls > 1) return Promise.resolve(Response.json({ structuredContent: { data: [] } }));
          return Promise.resolve(Response.json({
            error: "service-unavailable",
            status,
            message: "Integration temporarily unavailable",
          }, { status }));
        },
        () => runListCasesStep({ maxAttempts: 3, backoff: "fixed", initialDelay: 1 }),
      );

      assertEquals(result.success, false, `HTTP ${status}`);
      assertEquals(calls, 1, `HTTP ${status}: the provider may already have run the call`);
      assertEquals(
        result.error,
        `Salesforce refused list_cases for this workflow run: the API answered ${status} ` +
          "(the call was sent and may have run, so it is not retried automatically)",
      );
    }
  });

  it("does not retry a tool error that carries no status", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let calls = 0;
    const result = await withMockFetch(
      () => {
        calls++;
        return Promise.resolve(Response.json({
          isError: true,
          content: [{ type: "text", text: "MALFORMED_QUERY: unexpected token" }],
        }));
      },
      () => runListCasesStep({ maxAttempts: 3, backoff: "fixed", initialDelay: 1 }),
    );

    assertEquals(result.success, false);
    assertEquals(calls, 1, "a statusless tool error is permanent, so the write is never replayed");
  });

  it("never retries a tool error, whatever status it reports", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const toolErrors = [
      // A conditionless structured payload with an arbitrary transient-looking status.
      {
        isError: true,
        content: [],
        structuredContent: { status: 503, message: "Outcome unknown" },
      },
      // A typed condition with a transient status that the server marks non-retryable.
      {
        isError: true,
        content: [{ type: "text", text: "Outcome unknown" }],
        _meta: { condition: { slug: "external-service-error", status: 502, retryable: false } },
      },
      // A typed condition the server marks retryable: still not permission to replay a write.
      {
        isError: true,
        content: [{ type: "text", text: "Busy" }],
        _meta: { condition: { slug: "external-service-error", status: 503, retryable: true } },
      },
    ];

    for (const toolError of toolErrors) {
      let calls = 0;
      const result = await withMockFetch(
        () => {
          calls++;
          return Promise.resolve(Response.json(toolError));
        },
        () => runListCasesStep({ maxAttempts: 3, backoff: "fixed", initialDelay: 1 }),
      );

      assertEquals(result.success, false);
      assertEquals(calls, 1, JSON.stringify(toolError));
    }
  });

  it("fails the step without provider text when the integration returns a tool error", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const result = await withMockFetch(
      () =>
        Promise.resolve(Response.json({
          isError: true,
          content: [{ type: "text", text: "MALFORMED_QUERY: unexpected token" }],
        })),
      runListCasesStep,
    );

    assertEquals(result.success, false);
    assertEquals(
      result.error,
      "Salesforce refused list_cases for this workflow run: the integration returned an error",
    );
  });

  it("fails the step when no API token is available", async () => {
    setIntegrationEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });

    let fetchCalls = 0;
    const result = await withMockFetch(() => {
      fetchCalls++;
      return Promise.resolve(Response.json({}));
    }, runListCasesStep);

    assertEquals(fetchCalls, 0);
    assertEquals(result.success, false);
    assertEquals(
      result.error,
      "Salesforce list_cases did not run for this workflow run: no Veryfront API token. Set VERYFRONT_API_KEY or run `veryfront login`.",
    );
  });

  it("authenticates a tenantless run with the stored login token", async () => {
    setIntegrationEnv({});
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    let authorization: string | null = null;
    try {
      const result = await withMockFetch((input, init) => {
        authorization = new Request(input, init).headers.get("Authorization");
        return Promise.resolve(Response.json({ content: [], structuredContent: { data: [] } }));
      }, runListCasesStep);

      assertEquals(result.success, true);
      assertEquals(result.output, { data: [] });
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }
    assertEquals(authorization, "Bearer stored-login-token");
  });

  it("does not fall back to the environment token when the tenant token is unusable", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    const tenant: CapturedTenantContext = {
      projectSlug: "tenant-project",
      token: "",
      productionMode: false,
    };

    let fetchCalls = 0;
    const result = await withMockFetch(() => {
      fetchCalls++;
      return Promise.resolve(Response.json({}));
    }, () => runWithWorkflowTenant(tenant, runListCasesStep));

    assertEquals(fetchCalls, 0, "a tenant run must never borrow the host environment token");
    assertEquals(result.success, false);
    assertEquals(
      result.error,
      "Salesforce list_cases did not run for this workflow run: the Veryfront API token this " +
        "run was started with is missing or invalid. Restore or reauthenticate that project " +
        "credential, then retry the run.",
      "the environment token cannot fix a tenant run, so the message must not point to it",
    );
  });

  it("runs an integration call from a tool() factory step", async () => {
    setIntegrationEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    const listCases = tool({
      id: "list-cases",
      description: "List Salesforce cases",
      inputSchema: defineSchema((v) => v.object({ limit: v.number() }))(),
      execute: ({ limit }, context) =>
        runRemoteIntegrationTool(
          "salesforce__list_cases",
          { q: `SELECT Id FROM Case LIMIT ${limit}` },
          context,
        ),
    });
    const node = step("list-cases", {
      tool: listCases,
      input: { limit: 3 },
    });

    let authorization: string | null = null;
    const ok = await withMockFetch((input, init) => {
      authorization = new Request(input, init).headers.get("Authorization");
      return Promise.resolve(
        Response.json({ content: [], structuredContent: { data: [{ Id: "500A" }] } }),
      );
    }, () => new StepExecutor({}).execute(node, makeContext()));

    assertEquals(authorization, "Bearer env-token");
    assertEquals(ok.success, true);
    assertEquals(ok.output, { data: [{ Id: "500A" }] });

    const refused = await withMockFetch(
      () => Promise.resolve(Response.json({ message: "Forbidden" }, { status: 403 })),
      () => new StepExecutor({}).execute(node, makeContext()),
    );

    assertEquals(refused.success, false);
    assertEquals(
      refused.error,
      "The Veryfront API refused this workflow run's token for list_cases (Salesforce); " +
        "Salesforce was not called: the token lacks a permission this call needs " +
        "(the API answered 403)",
    );
  });
});
