/**
 * Tests that verify the code examples from docs/guides/ actually work.
 *
 * These tests exercise the public API exactly as documented — same imports,
 * same function calls, same config shapes. If a guide example is wrong,
 * this test fails.
 *
 * No API keys required. LLM calls are not made.
 */
import "../_helpers/contract-init.ts";
import { assert, assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createRunsClient } from "../../src/runs/index.ts";
import { createGuideAgent, jsonResponse, withMockedFetch } from "./guide-examples.test-helpers.ts";

// === Guide: tools.mdx ===
import { tool } from "../../src/tool/index.ts";
import { defineSchema } from "../../src/schemas/define.ts";

describe("Guide: tools.mdx", () => {
  it("should create a tool with inputSchema and execute it", async () => {
    const getWeather = tool({
      description: "Get the current weather for a city",
      inputSchema: defineSchema((v) =>
        v.object({
          city: v.string().describe("City name"),
          units: v.enum(["celsius", "fahrenheit"]).default("celsius")
            .describe("Temperature unit"),
        })
      )(),
      execute: async ({ city, units }) => {
        return { temperature: 22, conditions: "sunny", city, units };
      },
    });

    assertExists(getWeather.id);
    assertEquals(getWeather.description, "Get the current weather for a city");

    const result = await getWeather.execute({ city: "Tokyo", units: "celsius" });
    assertEquals(result.temperature, 22);
    assertEquals(result.city, "Tokyo");
  });

  it("should validate input against schema", async () => {
    const lookup = tool({
      description: "Look up a user by email",
      inputSchema: defineSchema((v) =>
        v.object({ email: v.string().email().describe("User email address") })
      )(),
      execute: async ({ email }) => ({ email }),
    });

    // Valid input
    const result = await lookup.execute({ email: "test@example.com" });
    assertEquals(result.email, "test@example.com");

    // Invalid input should throw
    let threw = false;
    try {
      await lookup.execute({ email: "not-an-email" } as any);
    } catch {
      threw = true;
    }
    assert(threw, "Should throw on invalid email");
  });

  it("should support inline tool definition", () => {
    const calculate = tool({
      description: "Evaluate a math expression",
      inputSchema: defineSchema((v) =>
        v.object({ expression: v.string().describe("Math expression to evaluate") })
      )(),
      execute: async ({ expression }) => ({ result: expression }),
    });

    assertExists(calculate.id);
    assertExists(calculate.execute);
  });
});

// === Guide: agents.mdx ===
import { agent } from "../../src/agent/factory.ts";

describe("Guide: agents.mdx", () => {
  it("should create an agent with basic config", () => {
    const assistant = createGuideAgent({
      system: "You are a helpful assistant. Answer concisely.",
    });

    assertExists(assistant);
    assertExists(assistant.config);
    assertEquals(assistant.config.model, "openai/gpt-4o");
    assertEquals(assistant.config.system, "You are a helpful assistant. Answer concisely.");
  });

  it("should create an agent with tools reference", () => {
    const assistant = createGuideAgent({
      system: "You are a weather assistant.",
      tools: { getWeather: true },
      maxSteps: 5,
    });

    assertEquals(assistant.config.maxSteps, 5);
    assertEquals((assistant.config.tools as Record<string, boolean>).getWeather, true);
  });

  it("should support function system prompts", () => {
    const assistant = agent({
      model: "openai/gpt-4o",
      system: () => {
        const date = new Date().toLocaleDateString();
        return `You are a helpful assistant. Today is ${date}.`;
      },
    });

    assert(typeof assistant.config.system === "function");
  });

  it("should support async system prompts", () => {
    const assistant = agent({
      model: "openai/gpt-4o",
      system: async () => {
        return `You are a helpful assistant.`;
      },
    });

    assert(typeof assistant.config.system === "function");
  });

  it("should support memory config", () => {
    const assistant = createGuideAgent({
      memory: { type: "buffer", maxMessages: 50 },
    });

    assertEquals(assistant.config.memory?.type, "buffer");
  });
});

// === Guide: middleware.mdx ===
import { MiddlewarePipeline } from "../../src/middleware/core/pipeline/pipeline.ts";

describe("Guide: middleware.mdx", () => {
  it("should create and chain middleware", () => {
    const pipeline = new MiddlewarePipeline();

    const result = pipeline
      .use((_c, next) => next())
      .use((_c, next) => next());

    assert(result === pipeline, "use() should return this for chaining");
    assertEquals(pipeline.getMiddleware().length, 2);
  });

  it("should execute pipeline with mock request", async () => {
    const pipeline = new MiddlewarePipeline();
    pipeline.use(() => Response.json({ message: "Hello" }));

    const response = await pipeline.execute(new Request("http://localhost/"));

    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.message, "Hello");
  });

  it("should support custom auth middleware pattern", async () => {
    const pipeline = new MiddlewarePipeline();

    // Custom auth middleware as shown in guide
    pipeline.use(async (c, next) => {
      const token = c.request.headers.get("authorization");
      if (!token) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      return next();
    });

    pipeline.use(() => Response.json({ data: "protected" }));

    // Without auth header
    const unauthed = await pipeline.execute(new Request("http://localhost/"));
    assertEquals(unauthed.status, 401);

    // With auth header
    const authed = await pipeline.execute(
      new Request("http://localhost/", {
        headers: { authorization: "Bearer test" },
      }),
    );
    assertEquals(authed.status, 200);
  });
});

// === Guide: workflows.mdx ===
import type { Workflow, WorkflowNode } from "../../src/workflow/types.ts";
import { MemoryBackend } from "../../src/workflow/backends/memory.ts";
import { WorkflowExecutor } from "../../src/workflow/executor/workflow-executor.ts";
import { parallel, step, workflow } from "../../src/workflow/dsl/index.ts";

describe("Guide: workflows.mdx", () => {
  it("completes the guide content-generation configuration with the writer article", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/guides/workflows.md", import.meta.url),
    );
    const section = guide.split("## Workflow configuration\n")[1];
    assertExists(section);
    const snippet = /```ts(?:[ \t]+[^\n]*)?\n([\s\S]*?)\n```/.exec(section)?.[1];
    assertExists(snippet);
    const source = snippet
      .replace(
        '"veryfront/schemas"',
        JSON.stringify(new URL("../../src/schemas/index.ts", import.meta.url).href),
      )
      .replace(
        '"veryfront/workflow"',
        JSON.stringify(new URL("../../src/workflow/index.ts", import.meta.url).href),
      );
    const { default: pipeline }: { default: Workflow } = await import(
      `data:application/typescript,${encodeURIComponent(source)}`
    );
    const calls: string[] = [];
    const agents = new Map(["researcher", "writer"].map((id) => [id, {
      ...createGuideAgent({ id }),
      generate: () => {
        calls.push(id);
        return Promise.resolve({
          text: id === "writer" ? "valid article" : "facts",
          messages: [],
          toolCalls: [],
          object: undefined,
          status: "completed" as const,
        });
      },
    }]));
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({
      backend,
      enableLocking: false,
      stepExecutor: { agentRegistry: agents },
    });
    executor.register(pipeline.definition);
    const handle = await executor.start(pipeline.id, { topic: "Test topic" });
    await handle.settled();
    const run = await backend.getRun(handle.runId);
    assertExists(run);
    assertEquals(run.status, "completed");
    assertEquals(run.output, { article: "valid article" });
    assertExists(pipeline.definition.outputSchema);
    assertEquals(pipeline.definition.outputSchema.parse(run.output), run.output);
    assertEquals(calls, ["researcher", "writer"]);
  });

  it("should create a basic workflow with steps", () => {
    const pipeline = workflow({
      id: "content-pipeline",
      steps: [
        step("research", { agent: "researcher" }),
        step("write", { agent: "writer" }),
        step("review", { agent: "editor" }),
      ],
    });

    assertExists(pipeline);
    assertEquals(pipeline.id, "content-pipeline");
  });

  it("should create a workflow with parallel steps", () => {
    const report = workflow({
      id: "report",
      steps: [
        step("gather", { agent: "researcher" }),
        parallel("analyze", [
          step("sentiment", { tool: "sentimentAnalyzer" }),
          step("entities", { tool: "entityExtractor" }),
          step("summary", { agent: "summarizer" }),
        ]),
        step("compile", { agent: "writer" }),
      ],
    });

    assertExists(report);
    assertEquals(report.id, "report");
  });

  it("routes the documented branch using a real agent step-output envelope", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/guides/workflows.md", import.meta.url),
    );
    const section = guide.split("## Branching\n")[1];
    assertExists(section);
    const snippet = /```ts(?:[ \t]+[^\n]*)?\n([\s\S]*?)\n```/.exec(section)?.[1];
    assertExists(snippet);
    const source = snippet.replace(
      '"veryfront/workflow"',
      JSON.stringify(new URL("../../src/workflow/index.ts", import.meta.url).href),
    );
    const { default: support }: { default: Workflow } = await import(
      `data:application/typescript,${encodeURIComponent(source)}`
    );
    for (const category of ["billing", "technical"]) {
      const calls: string[] = [];
      const agents = new Map(
        ["classifier", "billing-agent", "tech-agent", "responder"].map((id) => [id, {
          ...createGuideAgent({ id }),
          generate: () => {
            calls.push(id);
            return Promise.resolve({
              text: category,
              messages: [],
              toolCalls: [],
              object: { category },
              status: "completed" as const,
            });
          },
        }]),
      );
      const backend = new MemoryBackend();
      const executor = new WorkflowExecutor({
        backend,
        enableLocking: false,
        stepExecutor: { agentRegistry: agents },
      });
      executor.register(support.definition);
      const handle = await executor.start(support.id, {});
      await handle.settled();
      assertEquals((await backend.getRun(handle.runId))?.status, "completed");
      assertEquals(calls, [
        "classifier",
        category === "billing" ? "billing-agent" : "tech-agent",
        "responder",
      ]);
    }
  });

  it("passes agent text to the documented summarizer step", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/guides/workflows.md", import.meta.url),
    );
    const section = guide.split("## Steps\n")[1];
    assertExists(section);
    const snippet = /```ts(?:[ \t]+[^\n]*)?\n([\s\S]*?)\n```/.exec(section)?.[1];
    assertExists(snippet);
    const source = snippet.replace(
      '"veryfront/workflow"',
      JSON.stringify(new URL("../../src/workflow/index.ts", import.meta.url).href),
    );
    const { research, summarize }: { research: WorkflowNode; summarize: WorkflowNode } =
      await import(`data:application/typescript,${encodeURIComponent(source)}`);
    const inputs: string[] = [];
    const agents = new Map(["researcher", "writer"].map((id) => [id, {
      ...createGuideAgent({ id }),
      generate: (options: { input: string }) => {
        inputs.push(options.input);
        return Promise.resolve({
          text: "research facts",
          messages: [],
          toolCalls: [],
          status: "completed" as const,
        });
      },
    }]));
    const definition = workflow({ id: "guide-summary", steps: [research, summarize] });
    const backend = new MemoryBackend();
    const executor = new WorkflowExecutor({
      backend,
      enableLocking: false,
      stepExecutor: { agentRegistry: agents },
    });
    executor.register(definition.definition);
    const handle = await executor.start(definition.id, {});
    await handle.settled();
    assertEquals((await backend.getRun(handle.runId))?.status, "completed");
    assertEquals(inputs[1], "Summarize this: research facts");
  });

  it("executes the documented when/unless predicates with flat node outputs", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/guides/workflows.md", import.meta.url),
    );
    const section = guide.split("Shorthand helpers use the same flat node-output context.")[1];
    assertExists(section);
    const snippet = /```ts(?:[ \t]+[^\n]*)?\n([\s\S]*?)\n```/.exec(section)?.[1];
    assertExists(snippet);
    const source = snippet.replace(
      '"veryfront/workflow"',
      JSON.stringify(new URL("../../src/workflow/index.ts", import.meta.url).href),
    );
    const { needsApproval, fetchUnlessCached }: {
      needsApproval: WorkflowNode;
      fetchUnlessCached: WorkflowNode;
    } = await import(`data:application/typescript,${encodeURIComponent(source)}`);
    assert(needsApproval.config.type === "branch");
    assert(fetchUnlessCached.config.type === "branch");
    assertEquals(
      await needsApproval.config.condition({
        input: {},
        classify: { text: "classified", data: { sensitive: true } },
      }),
      true,
    );
    assertEquals(
      await needsApproval.config.condition({
        input: {},
        classify: { text: "classified", data: { sensitive: false } },
      }),
      false,
    );
    assertEquals(await needsApproval.config.condition({ input: {} }), false);
    assertEquals(await fetchUnlessCached.config.condition({ input: {}, cache: true }), false);
    assertEquals(await fetchUnlessCached.config.condition({ input: {}, cache: false }), true);
    assertEquals(await fetchUnlessCached.config.condition({ input: {} }), true);
  });

  it("sends parent execution authority and node correlation from the child-run script", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/architecture/31-managed-executors.md", import.meta.url),
    );
    const snippet = /```ts title="scripts\/start-release-check\.ts"\n([\s\S]*?)\n```/.exec(guide)
      ?.[1];
    assertExists(snippet);
    const source = snippet.replace(
      '"veryfront/runs"',
      JSON.stringify(new URL("../../src/runs/index.ts", import.meta.url).href),
    );
    const previousToken = Deno.env.get("PARENT_WORKFLOW_EXECUTION_TOKEN");
    Deno.env.set("PARENT_WORKFLOW_EXECUTION_TOKEN", "test-parent-execution-token");
    try {
      await withMockedFetch([jsonResponse({
        id: "11111111-1111-4111-8111-111111111111",
        project_id: "22222222-2222-4222-8222-222222222222",
        target: { type: "task", id: "release-check" },
        status: "pending",
        input: null,
        output: null,
        config: {},
        created_at: "2026-03-20T12:00:00.000Z",
        updated_at: "2026-03-20T12:00:00.000Z",
      }, 202)], async (calls) => {
        await import(`data:application/typescript,${encodeURIComponent(source)}`);
        assertEquals(calls.length, 1);
        const call = calls[0];
        assertExists(call);
        assertEquals(
          new Headers(call.init?.headers).get("Authorization"),
          "Bearer test-parent-execution-token",
        );
        const body: unknown = JSON.parse(String(call.init?.body));
        assert(typeof body === "object" && body !== null);
        assert("parent_run_id" in body && "node_id" in body && "target" in body);
        assertEquals(body.parent_run_id, "<WORKFLOW_RUN_ID>");
        assertEquals(body.node_id, "start-children");
        assertEquals(body.target, { type: "task", id: "release-check" });
      });
    } finally {
      if (previousToken === undefined) Deno.env.delete("PARENT_WORKFLOW_EXECUTION_TOKEN");
      else Deno.env.set("PARENT_WORKFLOW_EXECUTION_TOKEN", previousToken);
    }
  });

  it("should support input schema validation", () => {
    const pipeline = workflow({
      id: "typed-pipeline",
      inputSchema: defineSchema((v) => v.object({ topic: v.string().describe("Content topic") }))(),
      steps: ({ input }) => [
        step("research", {
          agent: "researcher",
          input: input.topic,
        }),
      ],
    });

    assertExists(pipeline);
    assertEquals(pipeline.id, "typed-pipeline");
  });
});

// === Guide: runs.mdx ===
describe("Guide: runs.mdx", () => {
  it("executes the standalone task-run input script without shared client setup", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/guides/runs.md", import.meta.url),
    );
    const snippet = /```ts title="scripts\/create-task-run\.ts"\n([\s\S]*?)\n```/.exec(guide)?.[1];
    assertExists(snippet);
    const source = snippet.replace(
      '"veryfront/runs"',
      JSON.stringify(new URL("../../src/runs/index.ts", import.meta.url).href),
    );
    const previousToken = Deno.env.get("VERYFRONT_API_TOKEN");
    Deno.env.set("VERYFRONT_API_TOKEN", "test-token");
    try {
      await withMockedFetch([
        jsonResponse({
          id: "11111111-1111-4111-8111-111111111111",
          project_id: "22222222-2222-4222-8222-222222222222",
          target: { type: "task", id: "classify-ticket" },
          status: "pending",
          input: ["INV-7731", "Harbor Office"],
          config: { urgent: true },
          output: null,
          created_at: "2026-03-20T12:00:00.000Z",
          updated_at: "2026-03-20T12:00:00.000Z",
        }, 202),
      ], async (calls) => {
        await import(`data:application/typescript,${encodeURIComponent(source)}`);
        assertEquals(calls.length, 1);
        const call = calls[0];
        assertExists(call);
        assert(call.url.endsWith("/runs"));
        assertEquals(call.init?.method, "POST");
        assertEquals(new Headers(call.init?.headers).get("Authorization"), "Bearer test-token");
        assertEquals(JSON.parse(String(call.init?.body)), {
          project_id: "22222222-2222-4222-8222-222222222222",
          target: { type: "task", id: "classify-ticket" },
          input: ["INV-7731", "Harbor Office"],
          config: { urgent: true },
          execution: {},
        });
      });
    } finally {
      if (previousToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", previousToken);
    }
  });

  it("should create a task run and read canonical events", async () => {
    const responses = [
      jsonResponse({
        id: "11111111-1111-4111-8111-111111111111",
        project_id: "22222222-2222-4222-8222-222222222222",
        target: { type: "task", id: "knowledge-ingest" },
        status: "pending",
        input: null,
        output: null,
        config: { upload_ids: ["33333333-3333-4333-8333-333333333333"] },
        created_at: "2026-03-20T12:00:00.000Z",
        updated_at: "2026-03-20T12:00:00.000Z",
      }, 202),
      jsonResponse({
        data: [
          {
            event_id: 1,
            event_type: "RUN_STARTED",
            payload: {},
            created_at: "2026-03-20T12:01:00.000Z",
          },
        ],
        page_info: { self: null, first: null, next: null, prev: null },
      }),
    ];

    await withMockedFetch(responses, async (calls) => {
      const runs = createRunsClient({
        apiUrl: "https://93.184.216.34",
        authToken: "test-token",
        projectReference: "dreamy-haven",
      });

      const accepted = await runs.createTaskRun({
        projectId: "22222222-2222-4222-8222-222222222222",
        name: "Ingest 1 file to knowledge base",
        target: "task:knowledge-ingest",
        config: {
          upload_ids: ["33333333-3333-4333-8333-333333333333"],
        },
      });

      const events = await runs.events(accepted.run.run_id);

      assertEquals(accepted.run.kind, "task");
      assertEquals(events.data.length, 1);
      assert(calls[0]?.url.includes("/runs"));
      assert(calls[1]?.url.includes(`/runs/${accepted.run.run_id}/events`));
    });
  });
});

// === Guide: data-fetching.mdx ===
import { notFound, redirect } from "../../src/data/index.ts";

describe("Guide: data-fetching.mdx", () => {
  it("should return notFound result", () => {
    const result = notFound();
    assertExists(result);
    assertEquals(result.notFound, true);
  });

  it("should return redirect result", () => {
    const result = redirect("/new-url");
    assertExists(result);
    assertEquals(result.redirect?.destination, "/new-url");
  });

  it("should return permanent redirect", () => {
    const result = redirect("/new-url", true);
    assertExists(result);
    assertEquals(result.redirect?.permanent, true);
  });
});

// === Guide: multi-agent.mdx ===
import {
  agentAsTool,
  getAgentsAsTools,
  getAllAgentIds,
  registerAgent,
} from "../../src/agent/index.ts";

import { type EvalDefinition, runEval } from "../../src/eval/index.ts";

describe("Guide: multi-agent.mdx", () => {
  it("runs the delegation continuation eval and rejects missing or failed specialists", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/guides/multi-agent.md", import.meta.url),
    );
    const snippet = /```ts\n(\/\/ evals\/assistant\.eval\.ts[\s\S]*?)\n```/.exec(guide)?.[1];
    assertExists(snippet);
    const source = snippet.replace(
      '"veryfront/eval"',
      JSON.stringify(new URL("../../src/eval/index.ts", import.meta.url).href),
    );
    const { default: definition }: { default: EvalDefinition } = await import(
      `data:application/typescript,${encodeURIComponent(source)}`
    );
    const cases = [
      { names: ["agent_researcher", "agent_writer"], status: "ok", failed: 0 },
      { names: ["agent_researcher"], status: "ok", failed: 1 },
      { names: ["agent_writer"], status: "ok", failed: 1 },
      { names: ["agent_researcher", "agent_writer"], status: "error", failed: 1 },
      { names: ["calculator"], status: "ok", failed: 1 },
    ] as const;
    for (const testCase of cases) {
      const report = await runEval(definition, {
        adapters: {
          agent: () =>
            Promise.resolve({
              text: "Recommend an FAQ based on the research.",
              trace: {
                toolCalls: testCase.names.map((name) => ({ name, status: testCase.status })),
              },
            }),
        },
      });
      assertEquals(report.summary.records, 1);
      assertEquals(report.summary.failed, testCase.failed);
    }
  });

  it("should register and retrieve agent IDs", () => {
    const testAgent = agent({
      id: "test-guide-agent",
      model: "openai/gpt-4o",
      system: "Test agent",
    });

    registerAgent("test-guide-agent", testAgent);
    const ids = getAllAgentIds();
    assert(ids.includes("test-guide-agent"));
  });

  it("should convert agent to tool", () => {
    const testAgent = agent({
      id: "test-as-tool",
      model: "openai/gpt-4o",
      system: "Test",
    });

    const asTool = agentAsTool(testAgent, "A test agent tool");
    assertExists(asTool);
    assertExists(asTool.execute);
    assertEquals(asTool.description, "A test agent tool");
  });

  it("should get multiple agents as tools", () => {
    registerAgent(
      "researcher-test",
      agent({
        id: "researcher-test",
        model: "openai/gpt-4o",
        system: "Research",
      }),
    );

    registerAgent(
      "writer-test",
      agent({
        id: "writer-test",
        model: "openai/gpt-4o",
        system: "Write",
      }),
    );

    const tools = getAgentsAsTools({
      "researcher-test": "Research a topic",
      "writer-test": "Write an article",
    });

    assertExists(tools["researcher-test"]);
    assertExists(tools["writer-test"]);
  });
});

// === Guide: configuration.mdx ===
import { defineConfig } from "../../src/config/define-config.ts";

describe("Guide: configuration.mdx", () => {
  it("should create config with defineConfig", () => {
    const config = defineConfig({
      title: "My App",
      description: "A Veryfront application",
    });

    assertEquals(config.title, "My App");
    assertEquals(config.description, "A Veryfront application");
  });

  it("should support build config", () => {
    const config = defineConfig({
      build: {
        outDir: "dist",
        trailingSlash: false,
      },
    });

    assertEquals(config.build?.outDir, "dist");
    assertEquals(config.build?.trailingSlash, false);
  });

  it("should support directories override", () => {
    const config = defineConfig({
      directories: {
        app: "src/app",
      },
    });

    assertEquals(config.directories?.app, "src/app");
  });
});

// === Guide: memory-and-streaming.mdx ===
import { BufferMemory, ConversationMemory, createMemory } from "../../src/agent/index.ts";

describe("Guide: memory-and-streaming.mdx", () => {
  it("should create buffer memory via agent config", () => {
    const assistant = createGuideAgent({
      memory: { type: "buffer", maxMessages: 50 },
    });

    assertEquals(assistant.config.memory?.type, "buffer");
    assertEquals(assistant.config.memory?.maxMessages, 50);
  });

  it("should create conversation memory via agent config", () => {
    const assistant = createGuideAgent({
      memory: { type: "conversation", maxTokens: 4000 },
    });

    assertEquals(assistant.config.memory?.type, "conversation");
  });

  it("should create summary memory via agent config", () => {
    const assistant = createGuideAgent({
      system: "You are a research assistant.",
      memory: { type: "summary" },
    });

    assertEquals(assistant.config.memory?.type, "summary");
  });

  it("should create memory with createMemory factory", () => {
    const memory = createMemory({ type: "buffer", maxMessages: 10 });
    assertExists(memory);
  });

  it("should add and retrieve messages from buffer memory", async () => {
    const memory = new BufferMemory({ type: "buffer", maxMessages: 5 });

    await memory.add({ id: "1", role: "user", parts: [{ type: "text" }] });
    await memory.add({ id: "2", role: "assistant", parts: [{ type: "text" }] });

    const messages = await memory.getMessages();
    assertEquals(messages.length, 2);
    assertEquals(messages[0].role, "user");
    assertEquals(messages[1].role, "assistant");
  });

  it("should enforce buffer size limit", async () => {
    const memory = new BufferMemory({ type: "buffer", maxMessages: 2 });

    await memory.add({ id: "1", role: "user", parts: [{ type: "text" }] });
    await memory.add({ id: "2", role: "assistant", parts: [{ type: "text" }] });
    await memory.add({ id: "3", role: "user", parts: [{ type: "text" }] });

    const messages = await memory.getMessages();
    assertEquals(messages.length, 2);
    assertEquals(messages[0].id, "2"); // oldest dropped
  });

  it("should clear memory", async () => {
    const memory = new ConversationMemory({ type: "conversation" });

    await memory.add({ id: "1", role: "user", parts: [{ type: "text" }] });
    await memory.clear();

    const messages = await memory.getMessages();
    assertEquals(messages.length, 0);
  });

  it("should return memory stats", async () => {
    const memory = new BufferMemory({ type: "buffer", maxMessages: 50 });

    await memory.add({ id: "1", role: "user", parts: [{ type: "text" }] });
    await memory.add({ id: "2", role: "assistant", parts: [{ type: "text" }] });

    const stats = await memory.getStats();
    assertEquals(stats.totalMessages, 2);
    assertEquals(stats.type, "buffer");
    assert(typeof stats.estimatedTokens === "number");
  });
});

// === Guide: oauth.mdx ===
import {
  createOAuthCallbackHandler,
  createOAuthDisconnectHandler,
  createOAuthInitHandler,
  createOAuthStatusHandler,
  githubConfig,
  MemoryTokenStore,
} from "../../src/oauth/index.ts";

describe("Guide: oauth.mdx", () => {
  it("should have githubConfig with correct shape", () => {
    assertExists(githubConfig);
    assertEquals(githubConfig.providerId, "github");
    assertEquals(githubConfig.serviceId, "github");
    assertExists(githubConfig.authorizationUrl);
    assertExists(githubConfig.tokenUrl);
    assertExists(githubConfig.clientIdEnvVar);
    assertExists(githubConfig.clientSecretEnvVar);
    assert(Array.isArray(githubConfig.defaultScopes));
    assertExists(githubConfig.apiBaseUrl);
  });

  it("should create OAuth handlers from config", () => {
    // Auth-scoped handlers require a getUserId resolver. In real apps the
    // resolver reads session/JWT; for docs purposes a simple stub suffices.
    const getUserId = () => "user-1";
    const tokenStore = new MemoryTokenStore();
    const baseUrl = "https://app.example.com";
    const initHandler = createOAuthInitHandler(githubConfig, {
      baseUrl,
      getUserId,
      tokenStore,
    });
    const callbackHandler = createOAuthCallbackHandler(githubConfig, { baseUrl, tokenStore });
    const statusHandler = createOAuthStatusHandler(githubConfig, { getUserId, tokenStore });
    const disconnectHandler = createOAuthDisconnectHandler(githubConfig, {
      baseUrl,
      getUserId,
      tokenStore,
    });

    assert(typeof initHandler === "function");
    assert(typeof callbackHandler === "function");
    assert(typeof statusHandler === "function");
    assert(typeof disconnectHandler === "function");
  });

  it("should support MemoryTokenStore for per-user token persistence", async () => {
    const store = new MemoryTokenStore();

    // No tokens initially
    const initial = await store.getTokens("github", "user-1");
    assertEquals(initial, null);

    // Store tokens
    await store.setTokens("github", "user-1", { accessToken: "test-token" });
    const tokens = await store.getTokens("github", "user-1");
    assertEquals(tokens?.accessToken, "test-token");

    // Different user's slot is untouched
    const otherUser = await store.getTokens("github", "user-2");
    assertEquals(otherUser, null);

    // Clear tokens
    await store.clearTokens("github", "user-1");
    const after = await store.getTokens("github", "user-1");
    assertEquals(after, null);
  });

  it("should support custom provider config shape", () => {
    const myProvider = {
      providerId: "my-provider",
      serviceId: "my-provider",
      displayName: "My Provider",
      authorizationUrl: "https://provider.com/oauth/authorize",
      tokenUrl: "https://provider.com/oauth/token",
      clientIdEnvVar: "MY_PROVIDER_CLIENT_ID",
      clientSecretEnvVar: "MY_PROVIDER_CLIENT_SECRET",
      defaultScopes: ["read", "write"],
      apiBaseUrl: "https://api.provider.com",
    };

    const handler = createOAuthInitHandler(myProvider, {
      baseUrl: "https://app.example.com",
      getUserId: () => "user-1",
      tokenStore: new MemoryTokenStore(),
    });
    assert(typeof handler === "function");
  });
});

// === Guide: mcp-server.mdx ===
import {
  clearMCPRegistry,
  createMCPServer,
  getMCPStats,
  registerTool,
} from "../../src/mcp/index.ts";

describe("Guide: mcp-server.mdx", () => {
  it("should create an MCP server", () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    assertExists(server);
    assertExists(server.handleRequest);
  });

  it("should register tools and track stats", () => {
    clearMCPRegistry();

    const customTool = tool({
      description: "A custom tool",
      inputSchema: defineSchema((v) =>
        v.object({ input: v.string().describe("Text to transform") })
      )(),
      execute: async ({ input }) => ({ result: input.toUpperCase() }),
    });

    registerTool("custom-tool", customTool);

    const stats = getMCPStats();
    assert(stats.tools >= 1);
    assert(stats.total >= 1);

    clearMCPRegistry();
  });
});

// === Guide: api-routes.mdx ===
describe("Guide: api-routes.mdx", () => {
  it("should support basic GET route pattern", () => {
    function GET() {
      return Response.json({ message: "Hello, world!" });
    }

    const response = GET();
    assertExists(response);
    assertEquals(response.status, 200);
  });

  it("should support POST with JSON body", async () => {
    async function POST(request: Request) {
      const { name } = await request.json();
      return Response.json({ name, created: true }, { status: 201 });
    }

    const response = await POST(
      new Request("http://localhost/api/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Alice" }),
      }),
    );

    assertEquals(response.status, 201);
    const body = await response.json();
    assertEquals(body.name, "Alice");
    assertEquals(body.created, true);
  });

  it("should support DELETE with 204 response", async () => {
    async function DELETE(_request: Request) {
      return new Response(null, { status: 204 });
    }

    const response = await DELETE(
      new Request("http://localhost/api/users/1", { method: "DELETE" }),
    );
    assertEquals(response.status, 204);
  });

  it("should support query parameter parsing", () => {
    function GET(request: Request) {
      const url = new URL(request.url);
      const page = url.searchParams.get("page") ?? "1";
      return Response.json({ page });
    }

    const response = GET(new Request("http://localhost/api/users?page=3"));
    assertEquals(response.status, 200);
  });

  it("should support streaming response pattern", async () => {
    function GET() {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("data: 0\n\n"));
          controller.enqueue(encoder.encode("data: 1\n\n"));
          controller.close();
        },
      });

      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    }

    const response = GET();
    assertEquals(response.headers.get("content-type"), "text/event-stream");

    const text = await response.text();
    assert(text.includes("data: 0"));
    assert(text.includes("data: 1"));
  });
});

// === Guide: providers.mdx ===
describe("Guide: providers.mdx", () => {
  it("should support model string format", () => {
    // Model strings follow "provider/model" pattern
    const modelString = "openai/gpt-4o";
    const [provider, model] = modelString.split("/");
    assertEquals(provider, "openai");
    assertEquals(model, "gpt-4o");
  });

  it("should create agents with different model strings", () => {
    const openaiAgent = createGuideAgent();
    assertEquals(openaiAgent.config.model, "openai/gpt-4o");

    const anthropicAgent = agent({
      model: "anthropic/claude-sonnet-4-5-20250929",
      system: "You are a helpful assistant.",
    });
    assertEquals(anthropicAgent.config.model, "anthropic/claude-sonnet-4-5-20250929");
  });
});
