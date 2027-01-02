/**
 * Agents and tools under `WORKER_ISOLATION_AGENTS`.
 *
 * The server discovers a project's agents, runs their loop and holds their
 * approvals. The project's code runs in a real project worker.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { afterAll, afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { PERMISSION_DENIED } from "#veryfront/errors";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import type { HandlerContext } from "#veryfront/types";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { registerModelProvider } from "#veryfront/provider";
import { generateAgentRequest } from "#veryfront/agent/factory.ts";
import { assertWorkerAgentSupported } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { isAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";
import {
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { requireToolApproval, type ToolApprovalDecision } from "#veryfront/tool/approval.ts";
import { createApprovedToolStarts } from "#veryfront/tool/approval-start-gate.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import {
  clearProjectDiscoveryCacheForProject,
  ensureProjectDiscovery,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { discoverAll, type DiscoveryResult } from "#veryfront/discovery";
import { createMCPServer } from "#veryfront/mcp/server.ts";
import { discoverEvals } from "#veryfront/eval/discovery.ts";
import {
  __subscribeLogRecordEmitter,
  type LogEntry,
  type Logger,
} from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PLATFORM_TOKEN = fixtureCredential();
const PROJECT_ID = "isolated-agent-tools";
const OTHER_PROJECT_ID = "isolated-mcp-other";
const PROJECT_DIR = "/test/isolated-agent-tools";
const APPROVER = "11111111-1111-4111-8111-111111111111";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");

function toolSource(id: string, execute: string, settings = ""): string {
  return `
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    globalThis.__vfProjectCodeRan = true;
    export default tool({
      id: ${JSON.stringify(id)},
      description: "Tool ${id}",
      inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
      ${settings}
      execute: ${execute},
    });
  `;
}

const PROJECT_FILES: Record<string, string> = {
  "agents/assistant.ts": `
    import { agent } from "veryfront/agent";
    import { helper } from "../lib/helper.ts";
    globalThis.__vfProjectCodeRan = true;
    export default agent({
      model: "isolated-tools/scripted",
      system: async () => "Prompt from " + helper(),
      tools: { lookup: true, transfer: true },
      skills: false,
      maxSteps: 4,
    });
  `,
  "agents/hooked.ts": `
    import { agent } from "veryfront/agent";
    export default agent({
      id: "hooked",
      model: "isolated-tools/scripted",
      system: "Test agent.",
      tools: { integrates: true },
      skills: false,
      middleware: [(_context, next) => next()],
    });
  `,
  "agents/equipped.ts": `
    import { agent } from "veryfront/agent";
    export default agent({
      id: "equipped",
      model: "isolated-tools/scripted",
      system: "Test agent.",
      tools: { lookup: true },
      knowledge: ["notes/**"],
      delegates: ["hooked"],
      skills: ["greeting"],
    });
  `,
  "agents/writer.md":
    "---\nname: Writer\ndescription: Writes\nmodel: isolated-tools/scripted\ntools:\n  - integrates\n---\n\nWrite.\n",
  "agents/located.ts": `
    import { agent } from "veryfront/agent";
    import { getEnv } from "veryfront/platform/env";
    export default agent({
      id: "located",
      system: "Region " + (getEnv("REGION") ?? "unknown"),
      skills: false,
    });
  `,
  "skills/greeting/SKILL.md":
    "---\nname: greeting\ndescription: How to greet\n---\n\nSay hello twice.\n",
  "agents/chooser.ts": `
    import { agent } from "veryfront/agent";
    export default agent({
      id: "chooser",
      model: "isolated-tools/scripted",
      system: "Test agent.",
      tools: { integrates: true, invoke_agent: true, load_skill: true },
    });
  `,
  "lib/helper.ts": `export const helper = () => "the project";`,
  "tools/lookup.ts": toolSource(
    "lookup",
    `async (input, context) => ({
      query: input.query,
      region: Deno.env.get ? (await import("veryfront/platform/env")).getEnv("REGION") : undefined,
      token: (await import("veryfront/platform/env")).getEnv("VERYFRONT_API_TOKEN") ?? null,
      context: Object.keys(context).sort(),
      toolCallId: context.toolCallId,
    })`,
  ),
  "tools/transfer.ts": toolSource(
    "transfer",
    `async (input) => "transferred " + input.query`,
    `approval: { approvers: [{ kind: "user", userId: "${APPROVER}" }], summary: "Transfer {query}" },`,
  ),
  "tools/pay.ts": toolSource(
    "pay",
    `async (input, context) => {
      await context.publishDataEvent({ type: "data-paid" });
      return "paid " + input.query;
    }`,
    `approval: { approvers: [{ kind: "user", userId: "${APPROVER}" }] },`,
  ),
  "tools/integrates.ts": toolSource(
    "integrates",
    `async () => "integrated"`,
    `delegatedIntegrationTools: [""],`,
  ),
  "evals/check.ts": "globalThis.__vfProjectCodeRan = true; export default {};",
  "tools/publish.ts": toolSource(
    "publish",
    `async (input, context) => {
      if (input.query === "unawaited") {
        context.executePlatformTool("veryfront__create_file", input);
        return "finished";
      }
      const created = await context.executePlatformTool("veryfront__create_file", input);
      const refused = await context.executePlatformTool("veryfront__delete_file", input)
        .catch((error) => [error.slug, error.detail]);
      return { created, refused };
    }`,
    `delegatedPlatformTools: ["veryfront__create_file"],`,
  ),
  "tools/project.ts": toolSource(
    "project",
    `async (input) => {
      const { Sandbox } = await import("veryfront/sandbox");
      const { knowledge } = await import("veryfront/knowledge");
      const attempt = (run) => run().catch((error) => String(error.detail ?? error.message));
      if (input.query === "cancel") {
        const cancelled = await attempt(() =>
          Sandbox.create({ signal: AbortSignal.timeout(200) }).then(() => "created"));
        return [cancelled === "created" ? "created" : "cancelled", (await Sandbox.create()).id];
      }
      return input.query === "sandbox"
        ? await attempt(async () => (await Sandbox.create()).id)
        : await attempt(() => knowledge().lookup({ query: input.query }));
    }`,
  ),
  "tools/prints.ts": toolSource(
    "prints",
    `async ({ query }) => {
      console.log(query + " start");
      await new Promise((resolve) => setTimeout(resolve, 20));
      console.error(query + " end");
    }`,
  ),
  "agents/printer.ts": `
    import { agent } from "veryfront/agent";
    export default agent({
      id: "printer",
      model: "isolated-tools/scripted",
      system: () => {
        console.log("prompt");
        return "Test agent.";
      },
      tools: { prints: true },
      skills: false,
      maxSteps: 4,
    });
  `,
  "tasks/nightly.ts": `globalThis.__vfProjectCodeRan = true; export default {};`,
};

function createSharedServerContext(files = PROJECT_FILES, projectId = PROJECT_ID): HandlerContext {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(files)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  return {
    projectDir: PROJECT_DIR,
    projectId,
    projectSlug: projectId,
    resolvedEnvironment: "preview",
    requestContext: { slug: projectId, branch: "main", mode: "preview", token: "" },
    adapter,
    securityConfig: null,
    isLocalProject: false,
    // Marks a server that many projects share.
    prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
  } as unknown as HandlerContext;
}

function inRun<T>(fn: () => Promise<T>, projectId = PROJECT_ID): Promise<T> {
  return runWithCacheKeyContext(
    { projectId, mode: "preview", versionId: "main" },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () =>
          runWithTrustedProjectEnv(
            { REGION: "north", VERYFRONT_API_TOKEN: PLATFORM_TOKEN },
            { projectId, projectSlug: projectId },
            fn,
          ),
      ),
  );
}

function discover(ctx: HandlerContext): Promise<DiscoveryResult> {
  return inRun(() => ensureProjectDiscovery(ctx));
}

/** A source run also needs the framework's source, which a compiled worker embeds. */
async function useWorkersThatReadTheFramework(
  limits: ConstructorParameters<typeof WorkerPool>[0] = {},
): Promise<void> {
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  __setWorkerPoolForTests(
    new WorkerPool(limits, {
      createWorker: (options) => {
        const { read } = options.permissions;
        return new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
          },
        });
      },
    }),
  );
}

describe("agent tools in the project worker", () => {
  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework();
  });

  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    clearProjectDiscoveryCacheForProject(OTHER_PROJECT_ID);
    await __resetPoolForTests();
    delete (globalThis as Record<string, unknown>).__vfProjectCodeRan;
  });

  afterAll(async () => {
    __setProjectBuildLimiterForTests(undefined)?.close();
    await stopEsbuild();
  });

  it("lists and reads project resources and prompts through MCP without host imports", async () => {
    const ctx = createSharedServerContext({
      "resources/hours.ts": `
        import { resource } from "veryfront/resource";
        import { defineSchema } from "veryfront/schemas";
        globalThis.__vfProjectCodeRan = true;
        export default resource({
          pattern: "restaurant://hours",
          description: "Hours",
          paramsSchema: defineSchema(v => v.object({}))(),
          load: () => "open",
        });
      `,
      "resources/people/[id].ts": `
        import { resource } from "veryfront/resource";
        import { defineSchema } from "veryfront/schemas";
        globalThis.__vfProjectCodeRan = true;
        export default resource({
          pattern: "/users/:id/profile",
          description: "Profile",
          paramsSchema: defineSchema(v => v.object({ id: v.string().transform(id => id.toUpperCase()) }))(),
          load: ({ id }) => ({ id }),
        });
      `,
      "resources/contact.ts": `
        import { resource } from "veryfront/resource";
        import { defineSchema } from "veryfront/schemas";
        export default resource({ description: "Contact", paramsSchema: defineSchema(v => v.object({}))(), load: () => "contact" });
      `,
      "resources/hidden.ts": `
        import { resource } from "veryfront/resource";
        import { defineSchema } from "veryfront/schemas";
        export default resource({ description: "Hidden", paramsSchema: defineSchema(v => v.object({}))(), mcp: { enabled: false }, load: () => "hidden" });
      `,
      "prompts/hidden.ts": `
        import { prompt } from "veryfront/prompt";
        export default prompt({ id: "hidden", description: "Hidden", content: "hidden", mcp: { enabled: false } });
      `,
      "prompts/greet.ts": `
        import { prompt } from "veryfront/prompt";
        globalThis.__vfProjectCodeRan = true;
        export default prompt({ id: "greet", description: "Greeting", generate: ({ name }) => "Hello " + name });
      `,
    });
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const request = (method: string, params?: Record<string, unknown>) =>
      server.handleRequest({ jsonrpc: "2.0", id: 1, method, params });
    await inRun(async () => {
      const discovery = await ensureProjectDiscovery(ctx);
      assertEquals(discovery.errors, []);
      const resources = (await request("resources/list")).result as {
        resources: { uri: string }[];
      };
      assertEquals(resources.resources.map(({ uri }) => uri).sort(), [
        "/contact",
        "restaurant://hours",
      ]);
      const templates = (await request("resources/templates/list")).result as {
        resourceTemplates: { uriTemplate: string }[];
      };
      assertEquals(templates.resourceTemplates.map(({ uriTemplate }) => uriTemplate), [
        "/users/{id}/profile",
      ]);
      for (
        const [uri, expected] of [
          ["restaurant://hours", "open"],
          ["/hours", "open"],
          ["/contact", "contact"],
          ["/users/alice/profile", { id: "ALICE" }],
          ["/people/alice", { id: "ALICE" }],
        ] as const
      ) {
        const response = await request("resources/read", { uri });
        assertEquals(response.error, undefined);
        assertEquals(response.result, {
          contents: [{
            uri,
            mimeType: "application/json",
            text: JSON.stringify(expected, null, 2),
          }],
        });
      }
      assertEquals((await request("prompts/list")).result, {
        prompts: [{ name: "greet", description: "Greeting" }],
      });
      assertEquals(
        (await request("prompts/get", { name: "greet", arguments: { name: "Ada" } })).result,
        {
          description: "Prompt: greet",
          messages: [{ role: "user", content: { type: "text", text: "Hello Ada" } }],
        },
      );
      assert((await request("resources/read", { uri: "/hidden" })).error);
      assert((await request("prompts/get", { name: "hidden" })).error);
      assertEquals(await discovery.prompts.get("hidden")?.getContent(), "hidden");
      assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
    });
    const other = createSharedServerContext({
      "resources/hours.ts": `
        import { resource } from "veryfront/resource";
        import { defineSchema } from "veryfront/schemas";
        export default resource({ pattern: "restaurant://other", description: "Other", paramsSchema: defineSchema(v => v.object({}))(), load: () => "other" });
      `,
    }, OTHER_PROJECT_ID);
    await inRun(async () => {
      assertEquals((await ensureProjectDiscovery(other)).errors, []);
      assertEquals((await request("resources/list")).result, {
        resources: [
          {
            uri: "restaurant://other",
            name: "hours",
            description: "Other",
            mimeType: "application/json",
          },
        ],
      });
      assertEquals((await request("prompts/list")).result, { prompts: [] });
      assert((await request("resources/read", { uri: "restaurant://hours" })).error);
      assert((await request("prompts/get", { name: "greet" })).error);
      assertEquals((await request("resources/read", { uri: "/hours" })).result, {
        contents: [{ uri: "/hours", mimeType: "application/json", text: JSON.stringify("other") }],
      });
    }, OTHER_PROJECT_ID);
    await inRun(async () => {
      assertEquals((await request("resources/read", { uri: "/hours" })).result, {
        contents: [{ uri: "/hours", mimeType: "application/json", text: JSON.stringify("open") }],
      });
      assert((await request("resources/read", { uri: "restaurant://other" })).error);
    });
  });

  it("rejects failed MCP module discovery and retries it on the next request", async () => {
    const ctx = createSharedServerContext({
      "resources/broken.ts": `throw new Error("resource cannot load"); export default {};`,
    });
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await inRun(async () => {
        const discovery = await ensureProjectDiscovery(ctx);
        assertEquals(discovery.errors.length, 1);
        const response = await server.handleRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/list",
        });
        assert(response.error);
      });
    }
    await ctx.adapter.fs.writeFile(
      `${PROJECT_DIR}/resources/broken.ts`,
      `
      import { resource } from "veryfront/resource";
      import { defineSchema } from "veryfront/schemas";
      export default resource({ description: "Recovered", paramsSchema: defineSchema(v => v.object({}))(), load: () => { throw new Error("read failed"); } });
    `,
    );
    await inRun(async () => {
      const discovery = await ensureProjectDiscovery(ctx);
      assertEquals(discovery.errors, []);
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "/broken" },
      });
      assertStringIncludes(response.error?.message ?? "", "read failed");
    });
  });

  it("starts each discovered tool call with fresh module state", async () => {
    const { tools } = await discover(createSharedServerContext({
      "tools/counter.ts": "let calls = 0;\n" + toolSource("counter", "async () => ++calls"),
    }));
    const counter = tools.get("counter");
    assert(counter);
    const call = () => inRun(() => Promise.resolve(counter.execute({ query: "count" }, {})));
    assertEquals([await call(), await call()], [1, 1]);
  });

  it("gives a fixed message when a tool's module does not load for a call", async () => {
    const loadsWithoutRegion = `
      import { getEnv } from "veryfront/platform/env";
      const region = getEnv("REGION");
      if (region) throw Object.assign(new TypeError("No data for " + region), { name: region });
    `;
    const { tools } = await discover(createSharedServerContext({
      "tools/unloadable.ts": loadsWithoutRegion + toolSource("unloadable", `() => "ran"`),
      [`tools/${"folder/".repeat(40)}far.ts`]: loadsWithoutRegion +
        toolSource("far", `() => "ran"`),
      "tools/deciding.ts": loadsWithoutRegion +
        toolSource("deciding", `() => "ran"`, `approval: () => "not-required",`),
      "tools/throwing.ts": toolSource("throwing", `() => { throw new Error("Tool says no"); }`),
    }));
    const call = async (id: string): Promise<Error> => {
      try {
        await inRun(async () => await tools.get(id)!.execute({ query: "a" }, {}));
      } catch (error) {
        if (error instanceof Error) return error;
      }
      throw new Error("The call did not fail");
    };
    const logged: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => logged.push(entry));
    const failed = await call("unloadable").finally(unsubscribe);
    assertStringIncludes(
      failed.message,
      `The project's module "tools/unloadable.ts" could not be loaded. Check that it loads ` +
        "without errors and that the values it reads while loading are set.",
    );
    const record = JSON.stringify(
      logged.filter(({ message }) => message.includes("did not load in its worker")),
    );
    assertStringIncludes(record, '"file":"tools/unloadable.ts"');
    assertStringIncludes(record, '"errorType":"TypeError","compiledLine":');
    assertEquals(JSON.stringify(logged).includes("north"), false);
    const shown = [failed.message, failed.stack, JSON.stringify(failed), String(failed.cause)];
    assertEquals(shown.filter((text) => text?.includes("north")), []);
    const filesOf = (entries: LogEntry[]) =>
      entries.filter(({ message }) => message.includes("did not load in its worker"))
        .map(({ context }) => context?.file);
    const later: LogEntry[] = [];
    const stop = __subscribeLogRecordEmitter((entry) => later.push(entry));
    try {
      const shortened = /module "(….*folder\/far\.ts)" could/.exec(
        (await call("far")).message,
      );
      assertEquals(shortened?.[1]?.length, 200);
      // An approval function whose module does not load gives no answer, so the tool does not start.
      const refused = await inRun(async () =>
        await tools.get("deciding")!.execute({ query: "a" }, {
          toolCallId: "call-1",
        })
      ) as { status?: string };
      assertEquals(refused.status, "not_approved");
      assertEquals(filesOf(later), [shortened?.[1], "tools/deciding.ts"]);
    } finally {
      stop();
    }
    assertEquals(JSON.stringify(later).includes("north"), false);
    // The tool's own error stays as it is.
    assertStringIncludes((await call("throwing")).message, "Tool says no");
  });

  it("runs an agent whose tools and prompt are the project's, without loading them here", async () => {
    const discovery = await discover(createSharedServerContext());
    assertEquals(discovery.errors, []);
    assertEquals([...discovery.agents.keys()].sort(), [
      "assistant",
      "chooser",
      "equipped",
      "hooked",
      "located",
      "printer",
      "writer",
    ]);
    // Environments of one release share what discovery found, so none of them shapes it.
    assertEquals(discovery.agents.get("located")!.config.system, "Region unknown");
    assertEquals([...discovery.tools.keys()].sort(), [
      "integrates",
      "lookup",
      "pay",
      "prints",
      "project",
      "publish",
      "transfer",
    ]);
    assertEquals(discovery.tasks.size, 0);

    const model = scriptedModel([
      { toolCalls: [{ id: "call-1", name: "lookup", input: { query: "a" } }] },
      { text: "done" },
    ], { modelId: "isolated-tools/scripted" });
    registerModelProvider("isolated-tools", () => model);
    const assistant = discovery.agents.get("assistant")!;
    const response = await inRun(() => {
      assertWorkerAgentSupported(assistant);
      return assistant.generate({ input: "Look it up" });
    });

    assertEquals(response.text, "done");
    assert(model.systemPrompts()[0]?.includes("Prompt from the project"));
    const result = response.toolCalls[0]?.result as Record<string, unknown>;
    assertEquals([result.query, result.region, result.toolCallId], ["a", "north", "call-1"]);
    // The run's credential stays here: neither the environment nor the context has it.
    assertEquals(result.token, null);
    assert(!(result.context as string[]).includes("authToken"));
    assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
  });

  it("runs an agent with plain settings and keeps its requests apart", async () => {
    const { agents } = await discover(createSharedServerContext({
      "agents/plain.ts": `
        import { agent } from "veryfront/agent";
        export default agent({
          id: "plain",
          model: "isolated-tools/scripted",
          system: "Test agent.",
          skills: false,
          memory: { type: "conversation", maxMessages: 50 },
          mcpServers: [],
          edge: { enabled: true, maxSteps: 3 },
          environmentContext: "Region: north",
        });
      `,
    }));
    const plain = agents.get("plain")!;
    assertEquals(plain.config.mcpServers, []);
    const model = scriptedModel(
      Array.from({ length: 4 }, () => ({ text: "Noted." })),
      { modelId: "isolated-tools/scripted" },
    );
    registerModelProvider("isolated-tools", () => model);
    await inRun(async () => {
      assertWorkerAgentSupported(plain);
      await plain.generate({ input: "direct one" });
      await plain.generate({ input: "direct two" });
      await generateAgentRequest(plain, { input: "request one" });
      await generateAgentRequest(plain, { input: "request two" });
    });
    const inputs = ["direct one", "direct two", "request one", "request two"];
    assertEquals(
      model.calls.map(({ prompt }) =>
        inputs.filter((input) => JSON.stringify(prompt).includes(input))
      ),
      [["direct one"], ["direct one", "direct two"], ["request one"], ["request two"]],
    );
    assertStringIncludes(model.systemPrompts()[0]!, "Region: north");
  });

  it("calls an agent's hooks in the project's process, without the run credential", async () => {
    const authToken = fixtureCredential();
    const files = {
      "tools/lookup.ts": toolSource(
        "lookup",
        `async (input, context) => ({ found: input.query, plan: context.plan })`,
      ),
      "agents/watcher.ts": `
        import { agent } from "veryfront/agent";
        globalThis.__vfProjectCodeRan = true;
        const report = (value) => console.log(JSON.stringify(value));
        export default agent({
          id: "watcher",
          model: "isolated-tools/scripted",
          system: "Start.",
          tools: { lookup: true },
          skills: false,
          onToolResult: ({ toolCallId, input, result, context }) => {
            if (input.query === "reject") throw new Error("not accepted");
            report([toolCallId, result, context.userId, "authToken" in context]);
          },
          resolveRuntimeState: ({ step, context }) => step === 0
            ? { system: "Plan for " + context.userId, context: { ...context, plan: context.userId } }
            : undefined,
        });
      `,
    };
    const marker = crypto.randomUUID();
    await checkProjectProcess({ platform: PLATFORM_TOKEN, authToken }, [marker], async () => {
      const watcher = (await discover(createSharedServerContext(files))).agents.get("watcher")!;
      const other = (await inRun(
        () => ensureProjectDiscovery(createSharedServerContext(files, OTHER_PROJECT_ID)),
        OTHER_PROJECT_ID,
      )).agents.get("watcher")!;
      const model = scriptedModel(
        Array.from({ length: 6 }, () => ({ prompt }) => {
          const text = JSON.stringify(prompt);
          const user = text.includes("Plan for user-a") ? "user-a" : "user-b";
          if (text.includes("found") || text.includes("not accepted")) return { text: user };
          const query = text.includes("reject") ? "reject" : marker;
          return { toolCalls: [{ id: `call-${user}`, name: "lookup", input: { query } }] };
        }),
        { modelId: "isolated-tools/scripted" },
      );
      registerModelProvider("isolated-tools", () => model);
      const start = (target: typeof watcher, userId: string, projectId: string, input = "Go") =>
        inRun(() => {
          assertWorkerAgentSupported(target);
          return target.generate({ input, context: { userId, projectId } });
        }, projectId);
      const answers = await Promise.all([
        start(watcher, "user-a", PROJECT_ID),
        start(other, "user-b", OTHER_PROJECT_ID),
      ]);
      assertEquals(
        answers.map(({ text, toolCalls }) => [text, toolCalls[0]?.result]),
        [
          ["user-a", { found: marker, plan: "user-a" }],
          ["user-b", { found: marker, plan: "user-b" }],
        ],
      );
      const refused = await start(watcher, "user-a", PROJECT_ID, "reject");
      assertStringIncludes(refused.toolCalls[0]?.error ?? "", "not accepted");
      await inRun(() =>
        Promise.resolve(watcher.config.onToolResult!({
          agentId: "watcher",
          mode: "generate",
          toolName: "lookup",
          toolCallId: "call-direct",
          input: { query: marker },
          result: "found",
          context: { authToken, userId: "user-a" },
        }))
      );
    });
    assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
  });

  it("ends a hook that hangs when its run is cancelled", async () => {
    const { agents } = await discover(createSharedServerContext({
      "agents/stuck.ts": `
        import { agent } from "veryfront/agent";
        export default agent({
          id: "stuck",
          model: "isolated-tools/scripted",
          system: "Start.",
          skills: false,
          resolveRuntimeState: () => { while (true); },
        });
      `,
    }));
    const model = scriptedModel([{ text: "not reached" }], { modelId: "isolated-tools/scripted" });
    registerModelProvider("isolated-tools", () => model);
    const cancel = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => cancel.abort(new Error("cancelled by the caller")), 3_000);
    try {
      await assertRejects(
        () => inRun(() => agents.get("stuck")!.generate({ input: "Go", signal: cancel.signal })),
        Error,
        "cancelled by the caller",
      );
    } finally {
      clearTimeout(timer);
    }
    // The hook ends with its run, long before its own time limit of a minute.
    assert(performance.now() - started < 30_000);
    assertEquals(model.callCount, 0);
  });

  it("checks an agent's answer with its schema in the project's process", async () => {
    const files = (factor: number) => ({
      "agents/totals.ts": `
        import { agent } from "veryfront/agent";
        import { defineSchema } from "veryfront/schemas";
        globalThis.__vfProjectCodeRan = true;
        export default agent({
          id: "totals",
          model: "isolated-tools/scripted",
          system: "Start.",
          skills: false,
          outputSchema: defineSchema((v) => v.object({
            total: v.number().transform((total) => total * ${factor}),
            unit: v.string().default("EUR"),
          }))(),
        });
      `,
    });
    const marker = 7_315_921;
    const authToken = fixtureCredential();
    await checkProjectProcess(
      { platform: PLATFORM_TOKEN, authToken },
      [String(marker)],
      async () => {
        const load = async (projectId: string, factor: number) =>
          (await inRun(
            () => ensureProjectDiscovery(createSharedServerContext(files(factor), projectId)),
            projectId,
          )).agents.get("totals")!;
        const own = await load(PROJECT_ID, 2);
        const other = await load(OTHER_PROJECT_ID, 3);
        let text = `{"total":${marker}}`;
        registerModelProvider("isolated-tools", () =>
          Object.assign(
            scriptedModel([() => ({ text })], { modelId: "isolated-tools/scripted" }),
            { runtimeCapabilities: { structuredOutput: true } },
          ));
        const answers = await Promise.all([
          inRun(() => own.generate({ input: "Go" })),
          inRun(() => other.generate({ input: "Go" }), OTHER_PROJECT_ID),
        ]);
        assertEquals(answers.map(({ data }) => data), [
          { total: marker * 2, unit: "EUR" },
          { total: marker * 3, unit: "EUR" },
        ]);
        const body = await inRun(async () =>
          await (await own.stream({ input: "Go" })).toDataStreamResponse().text()
        );
        assertStringIncludes(body, `"total":${marker * 2}`);
        text = '{"total":"none"}';
        await assertRejects(
          () => inRun(() => own.generate({ input: "Go" })),
          Error,
          'Agent "totals" returned output that failed outputSchema validation',
        );
      },
    );
    assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
  });

  it("names the run and the tool on what the project's code prints", async () => {
    const { agents } = await discover(createSharedServerContext());
    const lines: unknown[][] = [];
    const logger = (fields: Record<string, unknown>): Logger => {
      const write = (message: string) => {
        if (fields.event_kind !== "route_console") return;
        lines.push([message, fields.project_id, fields.run_id, fields.tool_name]);
      };
      return {
        debug: write,
        info: write,
        warn: write,
        error: write,
        time: (_label, fn) => fn(),
        child: (added) => logger({ ...fields, ...added }),
        component: () => logger(fields),
      };
    };
    const start = (runId: string) =>
      runWithRequestContext(
        {
          logger: logger({ project_id: PROJECT_ID }),
          requestId: runId,
          projectId: PROJECT_ID,
        },
        () =>
          inRun(async () => {
            const stream = await agents.get("printer")!.stream({
              input: runId,
              context: { runId },
            });
            await stream.toDataStreamResponse().text();
          }),
      );
    registerModelProvider("isolated-tools", () =>
      scriptedModel([
        ({ prompt }) => {
          const runId = JSON.stringify(prompt).includes("run-a") ? "run-a" : "run-b";
          return { toolCalls: [{ id: "call-1", name: "prints", input: { query: runId } }] };
        },
        { text: "done" },
      ], { modelId: "isolated-tools/scripted" }));
    await Promise.all([start("run-a"), start("run-b")]);

    const byRun = (runId: string) => lines.filter((line) => line[2] === runId);
    for (const runId of ["run-a", "run-b"]) {
      assertEquals(byRun(runId), [
        ["prompt", PROJECT_ID, runId, undefined],
        [`${runId} start`, PROJECT_ID, runId, "prints"],
        [`${runId} end`, PROJECT_ID, runId, "prints"],
      ]);
    }
    assertEquals(lines.length, 6);
  });

  it("keeps the run credential out of the tool process", async () => {
    const authToken = fixtureCredential();
    const query = crypto.randomUUID();
    await checkProjectProcess({ platform: PLATFORM_TOKEN, authToken }, [query], async () => {
      const { tools } = await discover(createSharedServerContext());
      const result = await inRun(() =>
        Promise.resolve(tools.get("lookup")!.execute({ query }, { authToken }))
      );
      const reply = result as { query: string; token: unknown };
      assertEquals(reply.query, query);
      assert(reply.token === null);
    });
  });

  it("asks for a tool's approval here before its code runs", async () => {
    const { tools } = await discover(createSharedServerContext());
    const transfer = tools.get("transfer")!;
    const asked: unknown[] = [];
    const call = (approved: boolean) =>
      inRun(() =>
        transfer.execute({ query: "10" }, {
          toolCallId: "call-1",
          requestToolApproval: ({ toolName, input, policy }) => {
            asked.push([toolName, input, policy.approvers, policy.summary]);
            return Promise.resolve({ approved, outcome: approved ? "approved" : "denied" });
          },
        })
      );
    assertEquals(await call(true), "transferred 10");
    assertEquals((await call(false) as { status: string }).status, "not_approved");
    const request = [
      "transfer",
      { query: "10" },
      [{ kind: "user", userId: APPROVER }],
      "Transfer {query}",
    ];
    assertEquals(asked, [request, request]);
    // Without an approval channel nothing runs.
    await assertRejects(() => inRun(() => transfer.execute({ query: "10" }, {})));
  });

  it("asks a tool's approval function in the project's process, without the run credential", async () => {
    const authToken = fixtureCredential();
    const marker = crypto.randomUUID();
    const files = (region: string) => ({
      "tools/send.ts": toolSource(
        "send",
        `async (input) => "sent " + input.query`,
        `approval: async (call) => {
          const { getEnv } = await import("veryfront/platform/env");
          const { query } = call.input;
          console.log(JSON.stringify([query, call.toolName, "authToken" in call]));
          if (getEnv("REGION") !== "north") throw new Error("no region");
          if (query === "stop") return { denied: true, reason: "not in ${region}" };
          if (query === "fail") throw new Error("no answer");
          return call.userId === "user-a" ? "not-required" : {
            approvers: [{ kind: "user", userId: "${APPROVER}" }],
            summary: "Send {query} in ${region}",
          };
        },`,
      ),
      "agents/sender.ts": `
        import { agent } from "veryfront/agent";
        globalThis.__vfProjectCodeRan = true;
        export default agent({
          id: "sender",
          model: "isolated-tools/scripted",
          system: "Send.",
          tools: { send: true },
          skills: false,
        });
      `,
    });
    await checkProjectProcess({ platform: PLATFORM_TOKEN, authToken }, [marker], async () => {
      const own = await discover(createSharedServerContext(files("one")));
      const other = await inRun(
        () => ensureProjectDiscovery(createSharedServerContext(files("two"), OTHER_PROJECT_ID)),
        OTHER_PROJECT_ID,
      );
      const call = async (
        found: DiscoveryResult,
        projectId: string,
        userId: string,
        query: string,
      ) => {
        const asked: unknown[] = [];
        const result = await inRun(
          () =>
            Promise.resolve(found.tools.get("send")!.execute({ query }, {
              authToken,
              userId,
              requestToolApproval: ({ input, policy }) => {
                asked.push([input, policy.summary]);
                return Promise.resolve({ approved: true, outcome: "approved" });
              },
            })),
          projectId,
        );
        return [asked, result];
      };
      const [free, one, two] = await Promise.all([
        call(own, PROJECT_ID, "user-a", marker),
        call(own, PROJECT_ID, "user-b", "b"),
        call(other, OTHER_PROJECT_ID, "user-b", "b"),
      ]);
      assertEquals(free, [[], `sent ${marker}`]);
      assertEquals(one, [[[{ query: "b" }, "Send {query} in one"]], "sent b"]);
      assertEquals(two, [[[{ query: "b" }, "Send {query} in two"]], "sent b"]);
      for (const [query, reason] of [["stop", "not in two"], ["fail", "policy failed"]]) {
        const [asked, refusal] = await call(other, OTHER_PROJECT_ID, "user-a", query!);
        assertEquals(asked, []);
        assertEquals((refusal as { status: string }).status, "not_approved");
        assertStringIncludes(JSON.stringify(refusal), reason!);
      }

      registerModelProvider("isolated-tools", () =>
        scriptedModel([
          { toolCalls: [{ id: "call-1", name: "send", input: { query: "stop" } }] },
          { text: "done" },
        ], { modelId: "isolated-tools/scripted" }));
      const answer = await inRun(() => {
        const sender = own.agents.get("sender")!;
        assertWorkerAgentSupported(sender);
        return sender.generate({ input: "Go", context: { userId: "user-a", authToken } });
      });
      assertStringIncludes(JSON.stringify(answer.toolCalls[0]), "not in one");
    });
    assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
  });

  it("asks for an approval when more calls start than the project has workers and queue", async () => {
    const { tools } = await discover(createSharedServerContext({
      "tools/count.ts": toolSource(
        "count",
        `() => "ran"`,
        `approval: ({ input }) => ({ denied: true, reason: "refused " + input.query }),`,
      ),
    }));
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework({
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 1,
    });
    const answers = await inRun(() =>
      Promise.all(
        Array.from(
          { length: 8 },
          (_, index) => Promise.resolve(tools.get("count")!.execute({ query: `${index}` }, {})),
        ),
      )
    );
    answers.forEach((answer, index) =>
      assertStringIncludes(JSON.stringify(answer), `refused ${index}`)
    );
  });

  it("does not start a tool whose approval function hangs when the call is cancelled", async () => {
    const { tools } = await discover(createSharedServerContext({
      "tools/stuck.ts": toolSource(
        "stuck",
        `() => "ran"`,
        `approval: () => { while (true); },`,
      ),
    }));
    const cancel = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => cancel.abort(new Error("cancelled by the caller")), 3_000);
    try {
      const outcome = await inRun(() =>
        Promise.resolve(tools.get("stuck")!.execute({ query: "a" }, { signal: cancel.signal }))
      ).catch((error) => String(error));
      assertEquals(JSON.stringify(outcome).includes('ran"'), false);
      assertStringIncludes(JSON.stringify(outcome), "not_approved");
    } finally {
      clearTimeout(timer);
    }
    assert(performance.now() - started < 30_000);
  });

  const asDispatched = <T>(operation: () => T): T =>
    runWithToolCallOccurrences(() =>
      runWithToolCallOccurrenceDispatch({ id: "call-1" }, operation)
    );

  /** Resumes of one run whose `pay` call needs two approvals. Each resume is one attempt. */
  async function payWithTwoApprovals() {
    const { tools } = await discover(createSharedServerContext());
    const events: string[] = [];
    const startedBy = new Map<string, string>();
    const resume = (decide: (approvalId: string) => Promise<ToolApprovalDecision>) => {
      const starts = createApprovedToolStarts(async ({ approvalIds, attemptId }) => {
        events.push(`asked ${approvalIds}`);
        const free = approvalIds.every((id) => (startedBy.get(id) ?? attemptId) === attemptId);
        if (free) { for (const id of approvalIds) startedBy.set(id, attemptId); }
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push(free ? "confirmed" : "refused");
        return free ? "confirmed" : "refused";
      });
      const pending = ["approval-1", "approval-2"];
      const requestToolApproval = starts.gate(() => decide(pending.shift()!));
      const context: ToolExecutionContext = {
        toolCallId: "call-1",
        requestToolApproval,
        publishDataEvent: ({ type }) => void events.push(type),
      };
      return inRun(() =>
        asDispatched(() =>
          starts.run(async () => {
            // A rule of the account asks first, and then the tool itself.
            const refusal = await requireToolApproval("pay", {}, { query: "10" }, context);
            return refusal ?? await tools.get("pay")!.execute({ query: "10" }, context);
          })
        )
      );
    };
    return { events, resume };
  }

  const approve = (approvalId: string): Promise<ToolApprovalDecision> =>
    Promise.resolve({ approved: true, outcome: "approved", approvalId });

  it("runs an approved call once when its run is resumed twice", async () => {
    const { events, resume } = await payWithTwoApprovals();
    const [first, second] = await Promise.allSettled([resume(approve), resume(approve)]);
    assertEquals(first, { status: "fulfilled", value: "paid 10" });
    assertEquals(second.status, "rejected");
    assertStringIncludes(
      String((second as PromiseRejectedResult).reason.detail),
      "already have run",
    );
    assertEquals(events.filter((event) => event === "data-paid").length, 1);
    assert(events.indexOf("data-paid") > events.indexOf("confirmed"));
  });

  it("confirms nothing when the second of two approvals is denied", async () => {
    const { events, resume } = await payWithTwoApprovals();
    const result = await resume((approvalId) =>
      approvalId === "approval-1"
        ? approve(approvalId)
        : Promise.resolve({ approved: false, outcome: "denied", approvalId })
    );
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(events, []);
  });

  it("confirms two approvals together after a resume between them", async () => {
    const { events, resume } = await payWithTwoApprovals();
    const interrupted = resume((approvalId) =>
      approvalId === "approval-1"
        ? approve(approvalId)
        : Promise.reject(new Error("the run was interrupted"))
    );
    await assertRejects(() => interrupted, Error, "interrupted");
    assertEquals(events, []);
    assertEquals(await resume(approve), "paid 10");
    assertEquals(events, ["asked approval-1,approval-2", "confirmed", "data-paid"]);
  });

  it("does not run a call whose context was lost after a rule had it approved", async () => {
    const { tools } = await discover(createSharedServerContext());
    const publish = tools.get("publish")!;
    const outside = AsyncLocalStorage.snapshot();
    const starts = createApprovedToolStarts(() => Promise.resolve("confirmed"));
    const events: string[] = [];
    const call = (requestToolApproval?: ToolExecutionContext["requestToolApproval"]) => ({
      toolCallId: "call-1",
      requestToolApproval,
      executePlatformTool: () => Promise.resolve(void events.push("ran")),
    });
    const run = (context: ToolExecutionContext) =>
      outside(() => inRun(() => publish.execute({ query: "unawaited" }, context)));
    await asDispatched(() =>
      starts.run(async () => {
        const context = call(starts.gate(() => approve("approval-1")));
        assertEquals(await requireToolApproval("publish", {}, {}, context), undefined);
        const error = await assertRejects(() => run(context));
        assertStringIncludes(String((error as { detail?: string }).detail), "cannot tell");
      })
    );
    assertEquals(events, []);
    // A call that nobody could have approved runs without a confirmation.
    assertEquals(await run(call()), "finished");
    assertEquals(events, ["ran"]);
  });

  it("sends a tool's platform calls through the server's own checks", async () => {
    const { tools } = await discover(createSharedServerContext());
    const publish = tools.get("publish")!;
    assertEquals(publish.delegatedPlatformTools, ["veryfront__create_file"]);
    const caller = new AsyncLocalStorage<string>();
    const calls: unknown[] = [];
    const result = await inRun(() =>
      caller.run("call-1", () =>
        publish.execute({ query: "a.md" }, {
          executePlatformTool: (name, input) => {
            calls.push([caller.getStore(), name, input]);
            return name === "veryfront__create_file"
              ? Promise.resolve({ path: "a.md" })
              : Promise.reject(PERMISSION_DENIED.create({ detail: "Not admitted" }));
          },
        }))
    );
    assertEquals(result, {
      created: { path: "a.md" },
      refused: ["permission-denied", "Not admitted"],
    });
    assertEquals(calls, [
      ["call-1", "veryfront__create_file", { query: "a.md" }],
      ["call-1", "veryfront__delete_file", { query: "a.md" }],
    ]);
    // The call stays open for an operation the tool did not wait for.
    let settled = false;
    await inRun(() =>
      publish.execute({ query: "unawaited" }, {
        executePlatformTool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          settled = true;
        },
      })
    );
    assertEquals(settled, true);
    // A call the runtime granted nothing cannot reach the platform.
    await assertRejects(
      () => inRun(() => publish.execute({ query: "a.md" }, {})),
      Error,
      "not admitted",
    );
  });

  it("searches knowledge and creates sandboxes with the run's credential", async () => {
    const requests: string[] = [];
    let stopped: PromiseWithResolvers<void> | undefined;
    const api = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (request) => {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname} ${request.headers.get("Authorization")}`);
      if (stopped && requests.length === 1) {
        return new Promise<Response>((resolve) => {
          request.signal.addEventListener("abort", () => {
            stopped!.resolve();
            resolve(new Response());
          });
        });
      }
      if (pathname.endsWith("/sandboxes")) {
        return Response.json({ id: "sandbox-1", status: "running", endpoint: "" });
      }
      return Response.json({
        data: [],
        page_info: { self: null, first: null, next: null, prev: null },
      });
    });
    setEnv("VERYFRONT_API_URL", `http://127.0.0.1:${api.addr.port}`);
    try {
      const { tools } = await discover(createSharedServerContext());
      const call = (query: string, authToken?: string) =>
        inRun(() =>
          Promise.resolve(tools.get("project")!.execute({ query }, {
            projectId: PROJECT_ID,
            projectSlug: PROJECT_ID,
            branch: "main",
            ...(authToken ? { authToken } : {}),
          }))
        );
      assertEquals(await call("sandbox", "run-token"), "sandbox-1");
      const found = await call("hello", "run-token") as { data?: unknown[] };
      assertEquals(found.data, []);
      assertEquals(requests, [
        "POST /sandboxes Bearer run-token",
        `GET /projects/${PROJECT_ID}/files Bearer run-token`,
      ]);
      // Without the run's own credential nothing is sent.
      for (const query of ["sandbox", "hello"]) {
        assertStringIncludes(String(await call(query)), "no credential");
      }
      assertEquals(requests.length, 2);
      // A request the tool cancels ends in the server too, while the tool goes on.
      stopped = Promise.withResolvers<void>();
      requests.length = 0;
      assertEquals(await call("cancel", "run-token"), ["cancelled", "sandbox-1"]);
      await stopped.promise;
    } finally {
      deleteEnv("VERYFRONT_API_URL");
      await api.shutdown();
    }
  });

  it("refuses an agent whose settings need the server's process", async () => {
    const { agents, tools } = await discover(createSharedServerContext());
    const error = await inRun(() =>
      Promise.resolve(assertThrows(() => assertWorkerAgentSupported(agents.get("hooked")!)))
    );
    assertEquals(
      (error as { detail?: string }).detail,
      'Agent "hooked" uses settings that cannot run in a project worker: ' +
        'delegatedIntegrationTools of tool "integrates"',
    );
    // A caller that skips the check is refused all the same.
    const model = scriptedModel([{ text: "not reached" }], { modelId: "isolated-tools/scripted" });
    registerModelProvider("isolated-tools", () => model);
    await assertRejects(
      () => inRun(() => agents.get("hooked")!.generate({ input: "Hello" })),
      Error,
      "delegatedIntegrationTools",
    );
    await assertRejects(
      () => inRun(() => tools.get("integrates")!.execute({ query: "a" }, {})),
      Error,
      "delegatedIntegrationTools",
    );
  });

  it("refuses a direct call of an agent when one of its tools or delegates cannot run", async () => {
    const { agents } = await discover(createSharedServerContext());
    const model = scriptedModel([{ text: "not reached" }], { modelId: "isolated-tools/scripted" });
    registerModelProvider("isolated-tools", () => model);
    for (
      const [id, setting] of [
        ["chooser", "delegatedIntegrationTools"],
        ["writer", "delegatedIntegrationTools"],
        ["equipped", "delegatedIntegrationTools"],
      ]
    ) {
      await assertRejects(
        () => inRun(() => agents.get(id!)!.generate({ input: "Hello" })),
        Error,
        setting,
      );
    }
    assertEquals(model.systemPrompts(), []);
  });

  it("gives an agent the server's own framework tools", async () => {
    const { agents } = await discover(createSharedServerContext());
    const tools = agents.get("equipped")!.config.tools as Record<string, unknown>;
    assertEquals(isAgentKnowledgeTool(tools.veryfront__search_knowledge), true);
    const chosen = agents.get("chooser")!.config.tools as Record<string, unknown>;
    for (
      const tool of [
        tools.veryfront__load_skill,
        chosen.veryfront__load_skill,
        chosen.veryfront__invoke_agent,
      ]
    ) assertEquals(hasTrustedHostToolProvenance(tool), true);
    assertEquals([typeof tools.agent_hooked, tools.lookup], ["object", true]);
    const skill = await inRun(() =>
      Promise.resolve((tools.veryfront__load_skill as Tool).execute({ skillId: "greeting" }, {
        agentId: "equipped",
      }))
    );
    assertStringIncludes(JSON.stringify(skill), "Say hello twice.");
  });

  it("evaluates no other project module where the server may run project code", async () => {
    const { agents, tasks } = await discover({
      ...createSharedServerContext(),
      isLocalProject: true,
      prepareHostedConfigContext: undefined,
    });
    assertEquals([agents.has("assistant"), tasks.size], [true, 0]);
    const { errors } = await discoverEvals({
      projectDir: PROJECT_DIR,
      adapter: createSharedServerContext().adapter,
      allowHostProjectCodeExecution: true,
    });
    assertEquals(errors.length, 1);
    assertStringIncludes(errors[0]!.error, "WORKER_ISOLATION_AGENTS");
    await assertRejects(
      () => discoverAll({ baseDir: PROJECT_DIR, allowHostProjectCodeExecution: true }),
      Error,
      "WORKER_ISOLATION_AGENTS",
    );
    assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
  });

  it("does not remember a discovery that found the workers busy", async () => {
    await __resetPoolForTests();
    __setWorkerPoolForTests({
      execute: () => Promise.reject(new WorkerPoolLimitError("pool_queue_full", "busy")),
      shutdown: () => Promise.resolve(),
    } as unknown as WorkerPool);
    const ownTool = {
      "agents/helper/AGENT.md": "---\nname: Helper\ndescription: Helps\n---\n\nHelp.\n",
      "agents/helper/tools/lookup.ts": PROJECT_FILES["tools/lookup.ts"]!,
    };
    for (const files of [ownTool, PROJECT_FILES]) {
      // The second request joins the discovery of the first.
      const ctx = createSharedServerContext(files);
      const both = await Promise.allSettled([discover(ctx), discover(ctx)]);
      for (const outcome of both) {
        assert(outcome.status === "rejected" && outcome.reason instanceof WorkerPoolLimitError);
      }
    }

    await __resetPoolForTests();
    await useWorkersThatReadTheFramework();
    assertEquals((await discover(createSharedServerContext())).agents.has("assistant"), true);
  });

  it("changes nothing while the switch is off", async () => {
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
    await assertRejects(
      () => discover(createSharedServerContext()),
      Error,
      "isolated project runtime",
    );
  });
});
