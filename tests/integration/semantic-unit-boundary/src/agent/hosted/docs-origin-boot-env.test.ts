import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import type { ProjectAgentRuntimeDiscovery } from "#veryfront/agent/project/agent-runtime.ts";
import type { RuntimeAgentMarkdownDefinition } from "#veryfront/agent/runtime/agent-definition.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { createExecutorChannel } from "#veryfront/agent/executor/channel.ts";
import {
  resolveVeryfrontDocsOrigin,
  VERYFRONT_DOCS_ORIGIN_ENV,
} from "#veryfront/agent/hosted/docs-origin.ts";
import {
  buildVeryfrontCloudRuntimeInstructions,
  createVeryfrontCloudRuntimeSystemMessages,
} from "#veryfront/agent/hosted/cloud-runtime-system-messages.ts";
import { createExecutorDiscovery } from "#veryfront/agent/hosted/executor-discovery.ts";
import type { ExecutorDiscoverySource } from "#veryfront/agent/hosted/executor-discovery-schema.ts";
import { createExecutorRuntimePreparation } from "#veryfront/agent/hosted/executor-runtime-prepare.ts";
import { createExecutorHostedChatRuntimeAgent } from "#veryfront/agent/hosted/executor-agent-bridge.ts";
import { startExecutorRuntimeEntrypoint } from "#veryfront/agent/hosted/executor-runtime-entrypoint.ts";
import { resolveNodeVeryfrontCloudAgentServiceOptions } from "#veryfront/agent/hosted/cloud-agent-provider-bootstrap.ts";

// VERYFRONT_DOCS_ORIGIN is captured from the host environment at boot. Only the
// Deno test env overlay can stand in for a deployment value, and writing the
// environment is a process effect, so these checks live at the integration boundary.

const INVALID_ORIGINS = ["http://x", "https://veryfront.org/docs"];

async function withDocsOrigin<T>(value: string | undefined, run: () => T | Promise<T>): Promise<T> {
  if (value === undefined) deleteEnv(VERYFRONT_DOCS_ORIGIN_ENV);
  else setEnv(VERYFRONT_DOCS_ORIGIN_ENV, value);
  try {
    return await run();
  } finally {
    deleteEnv(VERYFRONT_DOCS_ORIGIN_ENV);
  }
}

describe("docs origin from the host boot environment", () => {
  it("reads the deployment value and rejects an invalid one", async () => {
    await withDocsOrigin("https://veryfront.org", () => {
      assertEquals(resolveVeryfrontDocsOrigin(), "https://veryfront.org");
    });
    await withDocsOrigin(undefined, () => {
      assertEquals(resolveVeryfrontDocsOrigin(), "https://veryfront.com");
    });
    await withDocsOrigin("http://x", () => {
      assertThrows(() => resolveVeryfrontDocsOrigin(), TypeError, VERYFRONT_DOCS_ORIGIN_ENV);
    });
  });
});

describe("cloud runtime system messages docs origin", () => {
  const createAgent = (
    overrides: Partial<RuntimeAgentMarkdownDefinition> = {},
  ): RuntimeAgentMarkdownDefinition => ({
    id: "assistant",
    name: "Assistant",
    description: "A test assistant",
    instructions: "Base instructions\n\n<!-- veryfront-runtime-context -->\n\nStatic tail",
    ...overrides,
  });
  const tokenAgent = () =>
    createAgent({
      instructions:
        "Read {{veryfront_docs_origin}}/docs/code/llms.txt first.\n\n<!-- veryfront-runtime-context -->\n\nCite {{veryfront_docs_origin}}/docs/llms.txt.",
    });
  const allContent = (messages: { content: string }[]) =>
    messages.map((message) => message.content).join("\n");

  it("renders the deployment docs origin into hosted agent instructions", async () => {
    await withDocsOrigin("https://veryfront.org", () => {
      const content = allContent(
        createVeryfrontCloudRuntimeSystemMessages({ agent: tokenAgent(), projectId: "p" }),
      );
      assertStringIncludes(content, "https://veryfront.org/docs/code/llms.txt");
      assertStringIncludes(content, "https://veryfront.org/docs/llms.txt");
      assertEquals(content.includes("{{veryfront_docs_origin}}"), false);
    });
  });

  it("renders the production docs origin when the deployment sets none", async () => {
    await withDocsOrigin(undefined, () => {
      const content = allContent(
        buildVeryfrontCloudRuntimeInstructions({
          agentConfig: tokenAgent(),
          instructions: "",
          skills: [],
          projectId: "p",
        }),
      );
      assertStringIncludes(content, "https://veryfront.com/docs/code/llms.txt");
      assertEquals(content.includes("{{veryfront_docs_origin}}"), false);
    });
  });

  it("renders structured agent system messages", async () => {
    await withDocsOrigin("https://veryfront.org", () => {
      const content = allContent(createVeryfrontCloudRuntimeSystemMessages({
        agent: createAgent({
          system: [{ role: "system", content: "Index: {{veryfront_docs_origin}}/docs/llms.txt" }],
        }),
      }));
      assertStringIncludes(content, "Index: https://veryfront.org/docs/llms.txt");
    });
  });

  it("leaves instructions without the token byte-identical", async () => {
    const agent = createAgent();
    const withOrigin = await withDocsOrigin(
      "https://veryfront.org",
      () => createVeryfrontCloudRuntimeSystemMessages({ agent, projectId: "p" }),
    );
    const withoutOrigin = await withDocsOrigin(
      undefined,
      () => createVeryfrontCloudRuntimeSystemMessages({ agent, projectId: "p" }),
    );
    assertEquals(withOrigin, withoutOrigin);
  });

  it("throws on an invalid deployment docs origin", async () => {
    for (const value of INVALID_ORIGINS) {
      await withDocsOrigin(value, () => {
        assertThrows(
          () => createVeryfrontCloudRuntimeSystemMessages({ agent: tokenAgent() }),
          TypeError,
          VERYFRONT_DOCS_ORIGIN_ENV,
        );
      });
    }
  });
});

describe("executor runtime preparation docs origin", () => {
  const binding = {
    allocationId: "docs-origin-allocation",
    invocationId: "docs-origin-invocation",
    generation: 1,
  };
  const source: ExecutorDiscoverySource = { type: "release", releaseId: "synthetic-release" };
  const modelId = "veryfront-cloud/openai/gpt-5.4";

  function discovered(): ProjectAgentRuntimeDiscovery {
    const coder = agent({
      id: "coder",
      system: "Read {{veryfront_docs_origin}}/docs/code/llms.txt before answering.",
      model: modelId,
      tools: true,
    });
    return {
      agents: new Map([[coder.id, coder]]),
      tools: new Map(),
      skills: new Map(),
      prompts: new Map(),
      resources: new Map(),
      workflows: new Map(),
      tasks: new Map(),
      schedules: new Map(),
      webhooks: new Map(),
      evals: new Map(),
      errors: [],
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    };
  }

  /** Prepare and stream one turn through the executor channel; return the model-visible prompt. */
  async function streamPrompt(): Promise<string> {
    const prompts: string[] = [];
    const model: ModelRuntime = {
      modelId: "gpt-5.4",
      provider: "openai",
      specificationVersion: "v3",
      doGenerate: () => Promise.reject(new Error("Unexpected generate call")),
      doStream: (options: ModelRuntimeCallOptions) => {
        prompts.push(JSON.stringify(options.prompt));
        return Promise.resolve({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", id: "text-1", delta: "Synthetic answer" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 2 },
              });
              controller.close();
            },
          }),
        });
      },
    };
    const controller = new AbortController();
    const owner = createExecutorRuntimePreparation({
      binding,
      source,
      discovery: createExecutorDiscovery({
        binding,
        source,
        projectDir: "/synthetic-project",
        signal: controller.signal,
        backend: { load: () => Promise.resolve(discovered()), cleanup: () => Promise.resolve() },
      }),
      grant: {
        agentId: "coder",
        defaultModelId: modelId,
        maxSteps: 5,
        models: new Map([[modelId, { maxOutputTokens: 200, providerToolNames: [] }]]),
        allowedToolNames: [],
        hostToolFacadeIds: [],
        remoteToolSourceIds: [],
        execution: { kind: "ephemeral", projectId: null },
      },
      facades: {
        resolveModelRuntime: () => model,
        hostTools: new Map(),
        remoteToolSources: new Map(),
        cleanup: () => Promise.resolve(),
      },
    });
    const forward = new TransformStream<Uint8Array, Uint8Array>();
    const backward = new TransformStream<Uint8Array, Uint8Array>();
    const broker = createExecutorChannel({
      binding,
      transport: { readable: backward.readable, writable: forward.writable },
    });
    const executor = createExecutorChannel({
      binding,
      operations: owner.operations,
      transport: { readable: forward.readable, writable: backward.writable },
    });
    try {
      const result = await broker.request("runtime.prepare", { agentId: "coder" });
      assert(
        result !== null && typeof result === "object" && !Array.isArray(result) &&
          result.ok === true,
      );
      const prepared = result.value;
      assert(prepared !== null && typeof prepared === "object" && !Array.isArray(prepared));
      assert(typeof prepared.preparedRuntimeHandle === "string");
      const response = await createExecutorHostedChatRuntimeAgent({
        channel: broker,
        preparedRuntimeHandle: prepared.preparedRuntimeHandle,
      }).stream({
        messages: [{
          id: "message-1",
          role: "user",
          parts: [{ type: "text", text: "Synthetic question" }],
          timestamp: 1,
        }],
        abortSignal: new AbortController().signal,
      });
      await Array.fromAsync(response.toUIMessageStream({ generateMessageId: () => "m" }));
    } finally {
      broker.close();
      await executor.closed;
      await owner.close();
    }
    assertEquals(prompts.length, 1);
    return prompts[0] ?? "";
  }

  it("renders the deployment docs origin into the executor agent prompt", async () => {
    const prompt = await withDocsOrigin("https://veryfront.org", streamPrompt);
    assertStringIncludes(prompt, "https://veryfront.org/docs/code/llms.txt");
    assertEquals(prompt.includes("{{veryfront_docs_origin}}"), false);
  });

  it("renders the production docs origin when the deployment sets none", async () => {
    const prompt = await withDocsOrigin(undefined, streamPrompt);
    assertStringIncludes(prompt, "https://veryfront.com/docs/code/llms.txt");
    assertEquals(prompt.includes("{{veryfront_docs_origin}}"), false);
  });
});

describe("startup docs origin validation", () => {
  const countingEnvironment = () => {
    const counter = { accesses: 0 };
    return {
      counter,
      environment: {
        get() {
          counter.accesses++;
          return undefined;
        },
      },
    };
  };

  it("agent runtime profile refuses an invalid docs origin before bootstrap access", async () => {
    for (const value of INVALID_ORIGINS) {
      for (const mode of [undefined, "runtime"] as const) {
        const { counter, environment } = countingEnvironment();
        await withDocsOrigin(value, () =>
          assertRejects(
            () => startExecutorRuntimeEntrypoint({ mode, environment }),
            TypeError,
            VERYFRONT_DOCS_ORIGIN_ENV,
          ));
        assertEquals(counter.accesses, 0);
      }
    }
  });

  it("other executor profiles do not render agent instructions or read the docs origin", async () => {
    for (const mode of ["project-tools", "http", "project-runs"] as const) {
      const { counter, environment } = countingEnvironment();
      await withDocsOrigin("http://x", () =>
        assertRejects(
          () => startExecutorRuntimeEntrypoint({ mode, environment }),
          TypeError,
          "Invalid executor bootstrap environment",
        ));
      assert(counter.accesses > 0);
    }
  });

  it("agent service startup refuses an invalid docs origin", async () => {
    for (const value of INVALID_ORIGINS) {
      await withDocsOrigin(value, () =>
        assertRejects(
          () => resolveNodeVeryfrontCloudAgentServiceOptions({ serviceName: "docs-origin-test" }),
          TypeError,
          VERYFRONT_DOCS_ORIGIN_ENV,
        ));
    }
  });
});
