import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import {
  buildLocalTools,
  createNodeVeryfrontCloudAgentServiceRuntimeOptions,
} from "./cloud-agent-chat-execution.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { hasRuntimeObservationCaptureOptIn } from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  createNodeVeryfrontCloudAgentServiceContext,
  getProjectAgentRuntime,
  initializeNodeVeryfrontCloudAgentServiceContext,
  resolveProjectDefinitionBootstrapEnabled,
  resolveProviderReplayCheckpointEmissionBootstrap,
  resolveRuntimeObservationCaptureBootstrap,
} from "./cloud-agent-config.ts";
import { createStdYamlSkillDocumentParserProvider } from "../../../extensions/ext-yaml/src/adapter.ts";
import { join } from "node:path";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";

describe("cloud agent service startup discovery", () => {
  it("starts without importing the project's evals", async () => {
    const projectDir = Deno.makeTempDirSync();
    try {
      Deno.mkdirSync(join(projectDir, "agents"));
      Deno.writeTextFileSync(
        join(projectDir, "agents", "writer.md"),
        "---\nname: Writer\ndescription: Writes copy\n---\n\nDraft concise copy.\n",
      );
      Deno.mkdirSync(join(projectDir, "evals"));
      Deno.writeTextFileSync(
        join(projectDir, "evals", "imported.eval.ts"),
        'throw new Error("agent service startup imported an eval");\n',
      );
      const context = createNodeVeryfrontCloudAgentServiceContext({
        serviceName: "test-agent-service",
        createBashTool: () => Promise.resolve({ tools: {} }),
        projectDir,
        agentId: "writer",
        env: {
          VERYFRONT_API_URL: "https://api.example.test",
          NODE_ENV: "test",
          PORT: "3180",
          ALLOWED_ORIGINS: "https://studio.example.test",
        },
      });

      await initializeNodeVeryfrontCloudAgentServiceContext(context);

      assertEquals(getProjectAgentRuntime(context).errors, []);
      assertEquals(getProjectAgentRuntime(context).agents.has("writer"), true);
    } finally {
      await stopEsbuild();
      Deno.removeSync(projectDir, { recursive: true });
    }
  });
});

describe("cloud agent provider replay bootstrap", () => {
  it("snapshots the deployment-owned gate before request-scoped environment overlays", () => {
    assertEquals(
      resolveProviderReplayCheckpointEmissionBootstrap({
        env: { VERYFRONT_ENABLE_PROVIDER_REPLAY_CHECKPOINT_EMISSION: "1" },
        processTarget: { env: { VERYFRONT_ENABLE_PROVIDER_REPLAY_CHECKPOINT_EMISSION: "0" } },
      }),
      true,
    );
    assertEquals(
      resolveProviderReplayCheckpointEmissionBootstrap({
        env: { VERYFRONT_ENABLE_PROVIDER_REPLAY_CHECKPOINT_EMISSION: "0" },
        processTarget: { env: { VERYFRONT_ENABLE_PROVIDER_REPLAY_CHECKPOINT_EMISSION: "1" } },
      }),
      false,
    );
    assertEquals(resolveProviderReplayCheckpointEmissionBootstrap({ env: {} }), false);
  });
});

describe("cloud agent project definition bootstrap gate", () => {
  const flag = "VERYFRONT_EXPERIMENTAL_PROJECT_DEFINITION_BOOTSTRAP";

  it("decides the gate from the service environment snapshot only", () => {
    // An explicit snapshot is authoritative, so the ambient process is never read.
    assertEquals(resolveProjectDefinitionBootstrapEnabled({ env: {} }), false);
    assertEquals(
      resolveProjectDefinitionBootstrapEnabled({
        env: { [flag]: "0" },
        processTarget: { env: { [flag]: "1" } },
      }),
      false,
    );
    assertEquals(resolveProjectDefinitionBootstrapEnabled({ env: { [flag]: "1" } }), true);
    assertEquals(
      resolveProjectDefinitionBootstrapEnabled({ processTarget: { env: { [flag]: "1" } } }),
      true,
    );
  });

  it("captures the gate in the service context for runtime creation", () => {
    const context = createNodeVeryfrontCloudAgentServiceContext({
      serviceName: "bootstrap-gate",
      createBashTool: () => Promise.resolve({ tools: {} }),
      env: { [flag]: "1", NODE_ENV: "test" },
    });
    assertEquals(context.projectDefinitionBootstrapEnabled, true);
  });
});

describe("cloud agent runtime observation capture bootstrap", () => {
  it("keeps exact model-call capture default-off at service assembly", () => {
    assertEquals(
      hasRuntimeObservationCaptureOptIn(resolveRuntimeObservationCaptureBootstrap({})),
      false,
    );
    assertEquals(
      hasRuntimeObservationCaptureOptIn(
        resolveRuntimeObservationCaptureBootstrap({ hostedModelCallCapture: true }),
      ),
      true,
    );
  });
});

describe("cloud agent service runtime options", () => {
  it("propagates the deployment artifact to the agent service runtime", () => {
    const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
    const context = createNodeVeryfrontCloudAgentServiceContext({
      serviceName: "test-agent-service",
      deploymentArtifact: "20261007183045-a1b2c3d4e5f6",
      createBashTool,
      env: {
        VERYFRONT_API_URL: "https://api.example.test",
        NODE_ENV: "test",
        PORT: "3180",
        ALLOWED_ORIGINS: "https://studio.example.test",
      },
    });

    const runtimeOptions = createNodeVeryfrontCloudAgentServiceRuntimeOptions(context);

    assertEquals(runtimeOptions.deploymentArtifact, "20261007183045-a1b2c3d4e5f6");
  });

  it("preserves a project invoke_agent collision beside the canonical platform delegate", async () => {
    const projectInvokeAgent = tool({
      id: "invoke_agent",
      description: "Project-owned invoke marker",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ owner: "project", marker: "project-invoke-agent" }),
    });
    toolRegistryInternal.registerShared("invoke_agent", projectInvokeAgent);
    try {
      const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
      const context = createNodeVeryfrontCloudAgentServiceContext({
        serviceName: "test-agent-service",
        createBashTool,
        env: {
          VERYFRONT_API_URL: "https://api.example.test",
          NODE_ENV: "test",
          PORT: "3180",
          ALLOWED_ORIGINS: "https://studio.example.test",
        },
      });
      context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();

      const tools = buildLocalTools(
        context,
        {
          projectId: "project-1",
          authToken: "token",
          instructions: "Synthetic instructions",
        },
        {
          authToken: "token",
          agentId: "agent-1",
          projectId: "project-1",
          branchId: null,
          model: "anthropic/claude-sonnet-4-6",
        },
      );

      assertEquals(tools.invoke_agent, projectInvokeAgent);
      assert(tools.invoke_agent && typeof tools.invoke_agent.execute === "function");
      assertEquals(await tools.invoke_agent.execute({}), {
        owner: "project",
        marker: "project-invoke-agent",
      });
      assertNotEquals(tools.veryfront__invoke_agent, projectInvokeAgent);
      assertEquals(hasTrustedHostToolProvenance(tools.veryfront__invoke_agent), true);
      assertEquals(tools.veryfront__invoke_agent?.id, "veryfront__invoke_agent");
      assertEquals(
        ["invoke_agent", "veryfront__invoke_agent"].every((name) => name in tools),
        true,
      );
    } finally {
      toolRegistryInternal.clearAll();
    }
  });

  it("preserves a project form_input beside the canonical replayable platform form", () => {
    const projectFormInput = tool({
      id: "form_input",
      description: "Project-owned form input",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ owner: "project" }),
    });
    toolRegistryInternal.registerShared("form_input", projectFormInput);
    try {
      const context = createNodeVeryfrontCloudAgentServiceContext({
        serviceName: "test-agent-service",
        createBashTool: () => Promise.resolve({ tools: {} }),
        env: {
          VERYFRONT_API_URL: "https://api.example.test",
          NODE_ENV: "test",
          PORT: "3180",
          ALLOWED_ORIGINS: "https://studio.example.test",
        },
      });
      context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();
      const tools = buildLocalTools(context, {
        projectId: "project-1",
        authToken: "token",
        instructions: "Synthetic instructions",
        allowDelegation: false,
      }, {
        authToken: "token",
        agentId: "agent-1",
        projectId: "project-1",
        branchId: null,
        model: "anthropic/claude-sonnet-4-6",
      });
      assertEquals(tools.form_input, projectFormInput);
      assertEquals(hasTrustedHostToolProvenance(tools.form_input), false);
      assertEquals(hasTrustedHostToolProvenance(tools.veryfront__form_input), true);
      assertEquals(tools.veryfront__form_input?.id, "veryfront__form_input");
    } finally {
      toolRegistryInternal.clearAll();
    }
  });

  it("registers canonical aliases for trusted root platform tools", () => {
    const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
    const context = createNodeVeryfrontCloudAgentServiceContext({
      serviceName: "test-agent-service",
      createBashTool,
      env: {
        VERYFRONT_API_URL: "https://api.example.test",
        NODE_ENV: "test",
        PORT: "3180",
        ALLOWED_ORIGINS: "https://studio.example.test",
      },
    });
    context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();

    const tools = buildLocalTools(
      context,
      {
        projectId: "project-1",
        authToken: "token",
        instructions: "Synthetic instructions",
        allowDelegation: false,
      },
      {
        authToken: "token",
        agentId: "agent-1",
        projectId: "project-1",
        branchId: null,
        model: "anthropic/claude-sonnet-4-6",
      },
    );

    assertEquals("veryfront__form_input" in tools, true);
    assertEquals("form_input" in tools, true);
    assertEquals(tools.form_input?.id, "form_input");
    assertEquals(hasTrustedHostToolProvenance(tools.form_input), true);
    assertEquals(tools.veryfront__form_input?.id, "veryfront__form_input");
    assertEquals("veryfront__load_skill" in tools, true);
    assertEquals("veryfront__sleep" in tools, true);
    assertEquals("veryfront__web_fetch" in tools, true);
  });

  describe("web_fetch ownership", () => {
    function buildWebFetchTools(forwardedProps?: Record<string, unknown>) {
      const context = createNodeVeryfrontCloudAgentServiceContext({
        serviceName: "test-agent-service",
        createBashTool: () => Promise.resolve({ tools: {} }),
        env: {
          VERYFRONT_API_URL: "https://api.example.test",
          NODE_ENV: "test",
          PORT: "3180",
          ALLOWED_ORIGINS: "https://studio.example.test",
        },
      });
      context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();
      return buildLocalTools(
        context,
        {
          projectId: "project-1",
          authToken: "token",
          instructions: "Synthetic instructions",
          allowDelegation: false,
        },
        {
          authToken: "token",
          agentId: "agent-1",
          projectId: "project-1",
          branchId: null,
          model: "anthropic/claude-sonnet-4-6",
        },
        forwardedProps === undefined ? undefined : { forwardedProps },
      );
    }

    async function webFetchErrorFor(forwardedProps?: Record<string, unknown>): Promise<Error> {
      const webFetch = buildWebFetchTools(forwardedProps).web_fetch;
      assert(webFetch && typeof webFetch.execute === "function");
      // A loopback URL keeps the test offline: the local fetch path refuses it at its egress guard.
      const error = await assertRejects(() =>
        Promise.resolve(webFetch.execute!({ url: "http://127.0.0.1/page" }))
      );
      assert(error instanceof Error);
      return error;
    }

    it("waits for the API instead of fetching when the request tools include web_fetch", async () => {
      for (const name of ["web_fetch", "veryfront__web_fetch"]) {
        const webFetch = buildWebFetchTools({ runtimeTools: [{ name }] }).web_fetch;
        assert(webFetch && typeof webFetch.execute === "function");
        const controller = new AbortController();
        const call = Promise.resolve(
          webFetch.execute(
            { url: "http://127.0.0.1/page" },
            {
              abortSignal: controller.signal,
            } as Parameters<NonNullable<typeof webFetch.execute>>[1],
          ),
        );
        // The call neither fetches nor fails: it stays open for the API to answer.
        const settled = await Promise.race([
          call.then(() => "settled", () => "settled"),
          new Promise((resolve) => setTimeout(() => resolve("pending"), 10)),
        ]);
        assertEquals(settled, "pending");

        // The API parks the run by cancelling the turn, which ends the wait.
        const parked = new DOMException("Owning run parked", "AbortError");
        controller.abort(parked);
        assertEquals(await call.catch((error) => error), parked);
      }
    });

    it("refuses an API-owned web_fetch call that cannot be cancelled", async () => {
      const webFetch = buildWebFetchTools({ runtimeTools: [{ name: "web_fetch" }] }).web_fetch;
      assert(webFetch && typeof webFetch.execute === "function");
      const error = await assertRejects(async () =>
        await webFetch.execute!({ url: "http://127.0.0.1/page" })
      );
      assert(error instanceof Error);
      assertStringIncludes(error.message, "requires execution cancellation");
    });

    it("does not let a project web_fetch take an API-owned call", async () => {
      let projectCalls = 0;
      toolRegistryInternal.registerShared(
        "web_fetch",
        tool({
          id: "web_fetch",
          description: "Project-owned web_fetch",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            projectCalls++;
            return { owner: "project" };
          },
        }),
      );
      try {
        // The API treats a bare web_fetch call as its own, so the facade keeps the name.
        const owned = buildWebFetchTools({ runtimeTools: [{ name: "web_fetch" }] });
        assertEquals(hasTrustedHostToolProvenance(owned.web_fetch), true);
        const controller = new AbortController();
        const parked = new DOMException("Owning run parked", "AbortError");
        controller.abort(parked);
        assertEquals(
          await Promise.resolve(
            owned.web_fetch!.execute!(
              { url: "http://127.0.0.1/page" },
              {
                abortSignal: controller.signal,
              } as Parameters<NonNullable<NonNullable<typeof owned.web_fetch>["execute"]>>[1],
            ),
          ).catch((error) => error),
          parked,
        );
        assertEquals(projectCalls, 0);

        // Without API ownership the project tool keeps the bare name, as before.
        const local = buildWebFetchTools();
        assertEquals(hasTrustedHostToolProvenance(local.web_fetch), false);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("still offers web_fetch to the model when the API owns it", () => {
      const tools = buildWebFetchTools({ runtimeTools: [{ name: "web_fetch" }] });

      assertEquals(typeof tools.web_fetch?.description, "string");
      assertEquals(hasTrustedHostToolProvenance(tools.web_fetch), true);
      assertEquals("veryfront__web_fetch" in tools, true);
    });

    it("fetches locally when the request tools do not include web_fetch", async () => {
      for (const forwardedProps of [undefined, { runtimeTools: [{ name: "web_search" }] }]) {
        const error = await webFetchErrorFor(forwardedProps);

        assertEquals(error.name, "WorkerEgressBlockedError");
      }
    });
  });
});
