import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import type { ProjectAgentRuntimeDiscovery } from "#veryfront/agent/project/agent-runtime.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { createExecutorChannel } from "#veryfront/agent/executor/channel.ts";
import { createExecutorDiscovery } from "./executor-discovery.ts";
import type { ExecutorDiscoverySource } from "./executor-discovery-schema.ts";
import { createExecutorRuntimePreparation } from "./executor-runtime-prepare.ts";
import { createExecutorHostedChatRuntimeAgent } from "./executor-agent-bridge.ts";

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

describe("executor runtime preparation docs origin", () => {
  it("renders the deployment docs origin into the executor agent prompt", async () => {
    setEnv("VERYFRONT_DOCS_ORIGIN", "https://veryfront.org");
    try {
      const prompt = await streamPrompt();
      assertStringIncludes(prompt, "https://veryfront.org/docs/code/llms.txt");
      assertEquals(prompt.includes("{{veryfront_docs_origin}}"), false);
    } finally {
      deleteEnv("VERYFRONT_DOCS_ORIGIN");
    }
  });

  it("renders the production docs origin when the deployment sets none", async () => {
    deleteEnv("VERYFRONT_DOCS_ORIGIN");
    const prompt = await streamPrompt();
    assertStringIncludes(prompt, "https://veryfront.com/docs/code/llms.txt");
    assertEquals(prompt.includes("{{veryfront_docs_origin}}"), false);
  });
});
