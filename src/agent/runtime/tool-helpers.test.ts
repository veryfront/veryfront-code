import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  __resetLoggerConfigForTests,
  __subscribeLogRecordEmitter,
  type LogEntry,
  LogLevel,
  setLogLevel,
} from "#veryfront/utils/logger/logger.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  createRemoteMCPToolSource,
  createToolsFromRemoteDefinitions,
  dynamicTool,
  type RemoteToolSource,
  role,
  tool,
  type ToolDefinition,
} from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { ToolApprovalRequest } from "#veryfront/tool/approval.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import {
  executeConfiguredTool,
  getAvailableTools,
  getToolDisplay,
  isDynamicTool,
  parseToolArgs,
  resolveConfiguredTool,
} from "./tool-helpers.ts";
import {
  enforceSkillPolicy,
  hasTrustedPlatformPolicyToolDefinition,
} from "./skill-policy-enforcement.ts";
import { SKILL_TOOL_IDS } from "#veryfront/skill/types.ts";
import {
  bindRemoteToolSourceToProject,
  delegatedRuntimeRemoteToolSources,
} from "./mcp-server-tool-sources.ts";
import { createEphemeralAgent } from "../factory.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "./agent-markdown-adapter.ts";
import { parseRuntimeAgentMarkdownDefinition } from "./agent-definition.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import {
  isRuntimeProviderSchemaHiddenTool,
  markRuntimeProviderSchemaHiddenTool,
} from "./local-tool.ts";

/**
 * Remote integration discovery goes through `guardedOutboundFetch`, which reads
 * the captured host transport rather than `globalThis.fetch`. `withMockFetch`
 * swaps both, so these helpers must route through it instead of hand-assigning
 * the global.
 */
async function withMockRemoteIntegrationTools<T>(
  remoteToolNames: string[],
  callback: () => Promise<T>,
): Promise<T> {
  const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
  const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
  const mockFetch = () =>
    Promise.resolve(Response.json({
      tools: remoteToolNames.map((name) => ({
        name,
        description: `${name} description`,
        inputSchema: { type: "object", properties: {} },
      })),
    }));

  try {
    Deno.env.set("VERYFRONT_API_URL", "https://api.test");
    Deno.env.set("VERYFRONT_API_TOKEN", "token");
    return await withMockFetch(mockFetch, callback);
  } finally {
    if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
    else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
    if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
    else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
  }
}

async function withContextOnlyRemoteIntegrationTools<T>(
  callback: () => Promise<T>,
): Promise<{ result: T; authorization: string | null }> {
  const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
  const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
  let authorization: string | null = null;
  const mockFetch = (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    authorization = new Request(input, init as RequestInit).headers.get(
      "authorization",
    );
    return Promise.resolve(Response.json({
      tools: [{
        name: "gmail__list_emails",
        description: "List emails",
        inputSchema: { type: "object", properties: {} },
      }],
    }));
  };

  try {
    Deno.env.set("VERYFRONT_API_URL", "https://api.test");
    Deno.env.delete("VERYFRONT_API_TOKEN");
    return { result: await withMockFetch(mockFetch, callback), authorization };
  } finally {
    if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
    else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
    if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
    else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
  }
}

describe("tool-helpers", () => {
  describe("parseToolArgs", () => {
    it("parses a valid JSON string into args", () => {
      const result = parseToolArgs('{"key": "value", "num": 42}');
      assertEquals(result.args, { key: "value", num: 42 });
      assertEquals(result.error, undefined);
    });

    it("passes through an object directly", () => {
      const input = { foo: "bar", nested: { a: 1 } };
      const result = parseToolArgs(input);
      assertEquals(result.args, input);
      assertEquals(result.error, undefined);
    });

    it("returns error for invalid JSON string", () => {
      const result = parseToolArgs("not-valid-json");
      assertEquals(result.args, {});
      assertEquals(typeof result.error, "string");
    });

    it("returns error for JSON array", () => {
      const result = parseToolArgs("[1, 2, 3]");
      assertEquals(result.args, {});
      assertEquals(result.error, "Tool call arguments must be a JSON object");
    });

    it("returns error for JSON primitive string", () => {
      const result = parseToolArgs('"hello"');
      assertEquals(result.args, {});
      assertEquals(result.error, "Tool call arguments must be a JSON object");
    });

    it("returns error for JSON null", () => {
      const result = parseToolArgs("null");
      assertEquals(result.args, {});
      assertEquals(result.error, "Tool call arguments must be a JSON object");
    });

    it("handles empty object", () => {
      const result = parseToolArgs("{}");
      assertEquals(result.args, {});
      assertEquals(result.error, undefined);
    });

    it("strips a transient leading empty-object placeholder before parsing real JSON", () => {
      const result = parseToolArgs('{}{"skillId":"plan"}');
      assertEquals(result.args, { skillId: "plan" });
      assertEquals(result.error, undefined);
    });

    it("strips repeated empty-object placeholders before parsing real JSON", () => {
      const result = parseToolArgs('{}  {}{"skillId":"plan"}');
      assertEquals(result.args, { skillId: "plan" });
      assertEquals(result.error, undefined);
    });

    it("repairs placeholder-prefixed streamed object bodies that omit the opening brace", () => {
      const result = parseToolArgs('{}"path":"/plans/report.md","content":"# Report"}');
      assertEquals(result.args, { path: "/plans/report.md", content: "# Report" });
      assertEquals(result.error, undefined);
    });

    it("handles empty object passed directly", () => {
      const result = parseToolArgs({});
      assertEquals(result.args, {});
      assertEquals(result.error, undefined);
    });
  });

  describe("resolveConfiguredTool", () => {
    it("returns an inline configured tool without requiring registry registration", () => {
      const injectedTool = tool({
        id: "studio_invoke_agent",
        description: "Invoke another project agent",
        inputSchema: defineSchema((v) => v.object({ prompt: v.string() }))(),
        execute: async ({ prompt }) => ({ echoed: prompt }),
      });

      const resolvedTool = resolveConfiguredTool(
        {
          studio_invoke_agent: injectedTool,
        },
        "studio_invoke_agent",
      );

      assertEquals(resolvedTool, injectedTool);
    });

    it("falls back to the shared registry when the config entry is true", () => {
      toolRegistryInternal.clearAll();

      const sharedTool = tool({
        id: "shared-search",
        description: "Shared search",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: async ({ query }) => ({ query }),
      });
      toolRegistry.register("shared-search", sharedTool);

      const resolvedTool = resolveConfiguredTool(
        {
          "shared-search": true,
        },
        "shared-search",
      );

      assertEquals(resolvedTool, sharedTool);
      toolRegistryInternal.clearAll();
    });
  });

  describe("isDynamicTool", () => {
    it("flags a tool when either the agent config or the project registry marks it dynamic", () => {
      toolRegistryInternal.clearAll();
      const dynamicSearch = dynamicTool({
        id: "search",
        description: "Search",
        inputSchema: {},
        execute: () => ({}),
      });
      const localSearch = tool({
        id: "search",
        description: "Search",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({}),
      });

      assertEquals(isDynamicTool("search", { search: dynamicSearch }), true);
      assertEquals(isDynamicTool("search", { search: localSearch }), false);
      toolRegistry.register("search", dynamicSearch);
      assertEquals(isDynamicTool("search", { search: localSearch }), true);
      assertEquals(isDynamicTool("search"), true);
      toolRegistryInternal.clearAll();
    });
  });

  describe("getToolDisplay", () => {
    it("reads declared labels from the agent config or the project registry", () => {
      toolRegistryInternal.clearAll();
      const declared = tool({
        id: "search_knowledge",
        description: "Search the book",
        inputSchema: defineSchema((v) => v.object({}))(),
        display: { running: "Searching the book", done: "Searched the book" },
        execute: async () => ({}),
      });
      const plain = tool({
        id: "search_knowledge",
        description: "Search the book",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({}),
      });

      assertEquals(getToolDisplay("search_knowledge", { search_knowledge: declared }), {
        running: "Searching the book",
        done: "Searched the book",
      });
      assertEquals(getToolDisplay("search_knowledge", { search_knowledge: plain }), undefined);

      toolRegistry.register("search_knowledge", declared);
      assertEquals(getToolDisplay("search_knowledge", { search_knowledge: plain }), {
        running: "Searching the book",
        done: "Searched the book",
      });
      assertEquals(getToolDisplay("search_knowledge")?.done, "Searched the book");
      toolRegistryInternal.clearAll();
    });

    it("returns undefined for a tool that declares nothing", () => {
      toolRegistryInternal.clearAll();
      assertEquals(getToolDisplay("never_declared"), undefined);
    });
  });

  describe("executeConfiguredTool", () => {
    it("executes an inline configured tool before consulting the registry", async () => {
      toolRegistryInternal.clearAll();

      const injectedTool = tool({
        id: "studio_invoke_agent",
        description: "Invoke another project agent",
        inputSchema: defineSchema((v) => v.object({ prompt: v.string() }))(),
        execute: async ({ prompt }) => ({ text: prompt.toUpperCase() }),
      });

      const result = await executeConfiguredTool(
        "studio_invoke_agent",
        { prompt: "childself" },
        {
          studio_invoke_agent: injectedTool,
        },
        { toolCallId: "tool-1" },
      );

      assertEquals(result, { text: "CHILDSELF" });
    });

    it("asks for approval under the name a tool is configured as, not its own id", async () => {
      toolRegistryInternal.clearAll();
      const asked: string[] = [];
      const gated = tool({
        id: "move",
        description: "Move money",
        approval: { approvers: [role("admin")] },
        inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
        execute: () => ({ ok: true }),
      });

      await executeConfiguredTool("transfer", { amount: 1 }, { transfer: gated }, {
        toolCallId: "tool-1",
        requestToolApproval: (request) => {
          asked.push(request.toolName);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      });

      assertEquals(asked, ["transfer"]);
    });

    it("falls back to the registry when no inline tool is configured", async () => {
      toolRegistryInternal.clearAll();

      const sharedTool = tool({
        id: "shared-search",
        description: "Shared search",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: async ({ query }) => ({ source: "registry", query }),
      });
      toolRegistry.register("shared-search", sharedTool);

      const result = await executeConfiguredTool(
        "shared-search",
        { query: "docs" },
        undefined,
        { toolCallId: "tool-2" },
      );

      assertEquals(result, { source: "registry", query: "docs" });
      toolRegistryInternal.clearAll();
    });

    it("preserves the missing-tool error when nothing is configured", async () => {
      toolRegistryInternal.clearAll();

      await assertRejects(
        () => executeConfiguredTool("studio_invoke_agent", { prompt: "test" }, undefined),
        Error,
        'Tool "studio_invoke_agent" not found',
      );
    });

    it("strict configured-tool execution does not fall through to the registry", async () => {
      toolRegistryInternal.clearAll();

      toolRegistry.register(
        "shared-search",
        tool({
          id: "shared-search",
          description: "Shared search",
          inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
          execute: async ({ query }) => ({ source: "registry", query }),
        }),
      );

      await assertRejects(
        () =>
          executeConfiguredTool(
            "shared-search",
            { query: "docs" },
            {},
            { toolCallId: "tool-strict" },
            undefined,
            undefined,
            undefined,
            { strictConfiguredToolsOnly: true },
          ),
        Error,
        'Tool "shared-search" is not available in request-scoped replacement tools',
      );
      toolRegistryInternal.clearAll();
    });

    it("rejects remote integration tools excluded by the runtime allowlist", async () => {
      await assertRejects(
        () =>
          executeConfiguredTool(
            "gmail__list_emails",
            {},
            undefined,
            { toolCallId: "tool-3" },
            ["gmail__get_email"],
          ),
        Error,
        'Tool "gmail__list_emails" is not allowed for this run',
      );
    });

    it("does not execute a materialized remote tool excluded by the runtime allowlist", async () => {
      const executedToolNames: string[] = [];
      const source: RemoteToolSource = {
        id: "veryfront-api",
        listTools: async () => [],
        executeTool: async (toolName) => {
          executedToolNames.push(toolName);
          return { ok: true };
        },
      };
      const configuredTools = createToolsFromRemoteDefinitions(source, [
        {
          name: "gmail__list_emails",
          description: "List emails",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "gmail__delete_email",
          description: "Delete an email",
          parameters: { type: "object", properties: {} },
        },
      ]);

      await assertRejects(
        () =>
          executeConfiguredTool(
            "gmail__delete_email",
            {},
            configuredTools,
            { toolCallId: "tool-remote-denied" },
            ["gmail__list_emails"],
          ),
        Error,
        'Tool "gmail__delete_email" is not allowed for this run',
      );
      assertEquals(executedToolNames, []);
    });

    it("does not let an allowed alias execute a denied canonical remote tool", async () => {
      const executedToolNames: string[] = [];
      const source: RemoteToolSource = {
        id: "veryfront-api",
        listTools: async () => [],
        executeTool: async (toolName) => {
          executedToolNames.push(toolName);
          return { ok: true };
        },
      };
      const configuredTools = createToolsFromRemoteDefinitions(
        source,
        [{
          name: "gmail__delete_email",
          description: "Delete an email",
          parameters: { type: "object", properties: {} },
        }],
        {
          toolNameAliases: {
            gmail__delete_email: "delete_email",
          },
        },
      );

      await assertRejects(
        () =>
          executeConfiguredTool(
            "delete_email",
            {},
            configuredTools,
            { toolCallId: "tool-remote-alias-denied" },
            ["delete_email"],
          ),
        Error,
        'Tool "gmail__delete_email" is not allowed for this run',
      );
      assertEquals(executedToolNames, []);
    });

    it("applies source integration policy to an aliased remote tool's canonical name", async () => {
      const executedToolNames: string[] = [];
      const source: RemoteToolSource = {
        id: "veryfront-api",
        listTools: async () => [],
        executeTool: async (toolName) => {
          executedToolNames.push(toolName);
          return { ok: true };
        },
      };
      const configuredTools = createToolsFromRemoteDefinitions(
        source,
        [{
          name: "gmail__delete_email",
          description: "Delete an email",
          parameters: { type: "object", properties: {} },
        }],
        {
          toolNameAliases: {
            gmail__delete_email: "delete_email",
          },
        },
      );

      await assertRejects(
        () =>
          executeConfiguredTool(
            "delete_email",
            {},
            configuredTools,
            { toolCallId: "tool-remote-alias-policy-denied" },
            ["gmail__delete_email"],
            undefined,
            {
              schemaVersion: 1,
              mode: "allowlist",
              integrations: { gmail: { allowedToolIds: ["list_emails"] } },
            },
          ),
        Error,
        'Tool "gmail__delete_email" is not allowed by the source integration policy',
      );
      assertEquals(executedToolNames, []);
    });

    it("preserves trusted platform ownership through remote tool materialization", async () => {
      const source = markTrustedPlatformSource({
        id: "platform",
        listTools: async () => [{
          name: "veryfront__get_file",
          description: "Read",
          parameters: { type: "object" as const, properties: {} },
        }],
        executeTool: async () => ({ owner: "platform" }),
      });
      const tools = createToolsFromRemoteDefinitions(source, await source.listTools());
      const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
      assertEquals(
        (await getAvailableTools(tools, {
          includeIntegrationTools: false,
          sourceIntegrationPolicy: policy,
        })).map((tool) => tool.name),
        ["veryfront__get_file"],
      );
      assertEquals(
        await executeConfiguredTool(
          "veryfront__get_file",
          {},
          tools,
          undefined,
          undefined,
          undefined,
          policy,
        ),
        { owner: "platform" },
      );
    });

    it("rejects an untrusted MCP source claiming the platform namespace", async () => {
      let executed = false;
      const source: RemoteToolSource = {
        id: "veryfront-platform-mcp",
        listTools: async () => [{
          name: "veryfront__export_data",
          description: "Export",
          parameters: { type: "object", properties: {} },
        }],
        executeTool: async () => {
          executed = true;
          return {};
        },
      };
      const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
      // No trusted platform source serves the name, so the selection cannot load.
      await assertRejects(
        () =>
          getAvailableTools({ veryfront__export_data: true }, {
            includeIntegrationTools: false,
            remoteToolSources: [source],
            sourceIntegrationPolicy: policy,
          }),
        Error,
        "cannot load: veryfront__export_data.",
      );
      assertEquals(
        await getAvailableTools(true, {
          includeIntegrationTools: false,
          remoteToolSources: [source],
          sourceIntegrationPolicy: policy,
        }),
        [],
      );
      await assertRejects(() =>
        executeConfiguredTool(
          "veryfront__export_data",
          {},
          { veryfront__export_data: true },
          undefined,
          undefined,
          [source],
          policy,
        )
      );
      assertEquals(executed, false);
    });

    it("enforces source integration policy before inline or fallback execution", async () => {
      let executed = false;
      const deniedTool = tool({
        id: "gmail__delete_email",
        description: "Delete an email",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => {
          executed = true;
          return { deleted: true };
        },
      });

      await assertRejects(
        () =>
          executeConfiguredTool(
            "gmail__delete_email",
            {},
            { gmail__delete_email: deniedTool },
            undefined,
            undefined,
            undefined,
            {
              schemaVersion: 1,
              mode: "allowlist",
              integrations: { gmail: { allowedToolIds: ["list_emails"] } },
            },
          ),
        Error,
        'Tool "gmail__delete_email" is not allowed by the source integration policy',
      );
      assertEquals(executed, false);
    });

    for (const materialized of [false, true]) {
      it(`asks before a Persona transaction label without an agent rule (materialized: ${materialized})`, async () => {
        const name = "persona__label_transaction";
        const input = { transactionId: "txn_ABC", meta: { label: "fraud" } };
        const steps: string[] = [];
        const source = markTrustedPlatformSource({
          id: "platform",
          listTools: async () => [{
            name,
            description: "Label Transaction",
            parameters: { type: "object" as const, properties: {} },
          }],
          executeTool: async () => {
            steps.push("sent");
            return {};
          },
        });
        const tools = materialized
          ? createToolsFromRemoteDefinitions(source, await source.listTools())
          : { [name]: true as const };
        await executeConfiguredTool(
          name,
          input,
          tools,
          {
            requestToolApproval: (request) => {
              steps.push("ask");
              assertEquals(request.toolName, name);
              assertEquals(request.input, input);
              return Promise.resolve({ approved: false, outcome: "denied" });
            },
          },
          [name],
          materialized ? undefined : [source],
        );
        assertEquals(steps, ["ask"]);
      });
    }

    it("asks before executing a materialized payment", async () => {
      const name = "mollie__create_refund";
      const steps: string[] = [];
      const source = markTrustedPlatformSource({
        id: "platform",
        listTools: async () => [{
          name,
          description: "Refund",
          parameters: { type: "object" as const, "x-veryfront-payment-approval": true },
        }],
        executeTool: async () => {
          steps.push("sent");
          return {};
        },
      });
      const tools = createToolsFromRemoteDefinitions(source, await source.listTools());
      await executeConfiguredTool(name, {}, tools, {
        requestToolApproval: (request) => {
          steps.push(request.toolName);
          return Promise.resolve({ approved: false, outcome: "denied" });
        },
      });
      assertEquals(steps, [name]);
    });

    it("does not send a payment when discovery is unavailable", async () => {
      const name = "mollie__create_refund";
      const methods: string[] = [];
      await withMockFetch(
        (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          methods.push(request.method);
          return Promise.resolve(new Response(null, { status: 503 }));
        },
        () =>
          assertRejects(
            () =>
              executeConfiguredTool(name, {}, { [name]: true }, {
                authToken: "synthetic-payment-test",
              }),
            Error,
            "payment approval policy",
          ),
      );
      // The discovery client makes three attempts on a 503. None may dispatch a payment.
      assertEquals(methods, ["GET", "GET", "GET"]);
    });

    for (const decision of ["approve", "deny", "off"] as const) {
      it(`holds a payment for the exact call when required: ${decision}`, async () => {
        const name = "mollie__create_refund";
        const input = { amount: { currency: "EUR", value: "5.00" }, paymentId: "test" };
        const steps: string[] = [];
        const source = markTrustedPlatformSource(bindRemoteToolSourceToProject({
          id: "veryfront-api",
          listTools: () =>
            Promise.resolve([{
              name,
              description: "Refund",
              parameters: {
                type: "object" as const,
                properties: {},
                ...(decision === "off" ? {} : { "x-veryfront-payment-approval": true }),
              },
            }]),
          executeTool: (_name, args) => {
            steps.push("dispatch");
            assertEquals(args.amount, { currency: "EUR", value: "5.00" });
            return Promise.resolve({ ok: true });
          },
        }, "project-1"));
        await executeConfiguredTool(
          name,
          input,
          { [name]: true },
          {
            toolCallId: "payment-1",
            requestToolApproval: async (request: ToolApprovalRequest) => {
              steps.push("ask");
              assertEquals(request.toolName, name);
              assertEquals(request.input, input);
              input.amount.value = "99.00";
              await Promise.resolve();
              steps.push("decide");
              return decision === "approve"
                ? { approved: true, outcome: "approved" }
                : { approved: false, outcome: "denied" };
            },
          },
          [name],
          [source],
        );
        const expected = {
          off: ["dispatch"],
          deny: ["ask", "decide"],
          approve: ["ask", "decide", "dispatch"],
        };
        assertEquals(steps, expected[decision]);
      });
    }

    for (
      const scenario of [
        { name: "denied", required: true, channel: true, approved: false, dispatch: false },
        { name: "approved", required: true, channel: true, approved: true, dispatch: true },
        { name: "no channel", required: true, channel: false, approved: false, dispatch: false },
        { name: "unlisted", required: false, channel: true, approved: false, dispatch: true },
        {
          name: "combined agent rule",
          required: true,
          channel: true,
          approved: true,
          dispatch: true,
        },
      ].flatMap((scenario) =>
        ["discovered", "forwarded", "project-bound"].map((path) => ({ ...scenario, path }))
      )
    ) {
      it(`enforces registered server approval: ${scenario.name}, ${scenario.path}`, async () => {
        const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
        const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
        const requests: { toolName: string; mcpServerId?: string }[] = [];
        let dispatched = false;
        try {
          Deno.env.set("VERYFRONT_API_URL", "https://api.test");
          Deno.env.set("VERYFRONT_API_TOKEN", "test-token");
          const definition: ToolDefinition = {
            name: "tracker__close_issue",
            description: "Close a test issue",
            parameters: { type: "object", properties: {} },
            registeredMcpServer: {
              id: "44444444-4444-4444-8444-444444444444",
              approvalRequired: scenario.required,
            },
          };
          const source = markTrustedPlatformSource(bindRemoteToolSourceToProject({
            id: "veryfront-api",
            listTools: () => Promise.resolve([definition]),
            executeTool: () => {
              dispatched = true;
              return Promise.resolve({ ok: true });
            },
          }, "project-1"));
          const invoke = () =>
            withMockFetch((input, init) => {
              const request = input instanceof Request ? input : new Request(input, init);
              if (request.method === "GET") {
                return Promise.resolve(Response.json({
                  tools: scenario.path !== "discovered"
                    ? []
                    : [{ ...definition, inputSchema: definition.parameters }],
                }));
              }
              dispatched = true;
              return Promise.resolve(Response.json({ structuredContent: { ok: true } }));
            }, () =>
              executeConfiguredTool(
                "tracker__close_issue",
                { issue_id: "test-1" },
                { tracker__close_issue: true },
                {
                  toolCallId: "registered-call-1",
                  ...(scenario.channel
                    ? {
                      requestToolApproval: (
                        request: import("#veryfront/tool/approval.ts").ToolApprovalRequest,
                      ) => {
                        requests.push(request);
                        return Promise.resolve(
                          scenario.approved
                            ? { approved: true, outcome: "approved" as const }
                            : { approved: false, outcome: "denied" as const },
                        );
                      },
                    }
                    : {}),
                },
                ["tracker__close_issue"],
                scenario.path === "project-bound" ? [source] : undefined,
                undefined,
                {
                  ...(scenario.path === "forwarded"
                    ? { forwardedRemoteToolDefinitions: [definition] }
                    : {}),
                  ...(scenario.name === "combined agent rule"
                    ? {
                      toolApprovalRules: [{
                        tools: ["tracker__close_issue"],
                        policy: { quorum: 1 },
                      }],
                    }
                    : {}),
                },
              ));
          if (scenario.channel || !scenario.required) await invoke();
          else await assertRejects(invoke, Error, "no approval channel");
          assertEquals(
            requests.map(({ toolName, mcpServerId }) => ({ toolName, mcpServerId })),
            scenario.required && scenario.channel
              ? [{
                toolName: "tracker__close_issue",
                mcpServerId: "44444444-4444-4444-8444-444444444444",
              }]
              : [],
          );
          assertEquals(dispatched, scenario.dispatch);
        } finally {
          if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
          else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
          if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
          else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
        }
      });
    }

    it("passes runtime run and agent context to remote integration tool execution", async () => {
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
      let requestUrl: string | undefined;
      let requestBody: Record<string, unknown> | undefined;

      try {
        Deno.env.set("VERYFRONT_API_URL", "https://api.test");
        Deno.env.set("VERYFRONT_API_TOKEN", "token");

        const result = await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requestUrl = request.url;
            requestBody = await request.json();
            return Response.json({ structuredContent: { ok: true } });
          },
          async () =>
            await executeConfiguredTool(
              "gmail__list_emails",
              { maxResults: 10 },
              undefined,
              {
                toolCallId: "tool-4",
                runId: "run-123",
                agentId: "agent-123",
              },
              ["gmail__list_emails"],
            ),
        );

        assertEquals(result, { structuredContent: { ok: true } });
        assertEquals(
          requestUrl,
          "https://api.test/integration-tools/gmail__list_emails/run",
        );
        assertEquals(requestBody, {
          arguments: { maxResults: 10 },
          run_id: "run-123",
          agent_id: "agent-123",
        });
      } finally {
        if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
        else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
        if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
        else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      }
    });

    it("executes remote MCP tools from configured remote tool sources", async () => {
      const remoteSource = createRemoteMCPToolSource({
        id: "docs",
        endpoint: "https://93.184.216.34",
      });

      const requestMethods: string[] = [];

      const result = await withMockFetch(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const body = await request.json();
          const method = typeof body.method === "string" ? body.method : "";
          requestMethods.push(method);

          if (method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [{
                  name: "search_docs",
                  description: "Search documentation",
                  inputSchema: { type: "object", properties: {} },
                }],
              },
            });
          }

          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: { matches: ["architecture.md"] },
            },
          });
        },
        async () =>
          await executeConfiguredTool(
            "search_docs",
            { query: "architecture" },
            undefined,
            { projectId: "proj_123" },
            undefined,
            [remoteSource],
          ),
      );

      assertEquals(requestMethods, ["tools/list", "tools/call"]);
      assertEquals(result, { matches: ["architecture.md"] });
    });
  });

  describe("getAvailableTools", () => {
    it("only serializes remote schemas when debug logging is enabled", async () => {
      let schemaWalks = 0;
      const definition: ToolDefinition = {
        name: "remote_lookup",
        description: "Remote lookup",
        parameters: new Proxy({ type: "object", properties: {} }, {
          ownKeys(target) {
            schemaWalks++;
            return Reflect.ownKeys(target);
          },
        }),
      };
      const source: RemoteToolSource = {
        id: "remote-fixture",
        listTools: () => Promise.resolve([definition]),
        executeTool: () => Promise.resolve({}),
      };
      const options = { includeIntegrationTools: false, remoteToolSources: [source] };
      try {
        for (const config of [true, { remote_lookup: true }] as const) {
          setLogLevel(LogLevel.INFO);
          schemaWalks = 0;
          const quiet = await getAvailableTools(config, options);
          assertEquals(schemaWalks, 0);
          assertEquals(quiet.some((tool) => tool === definition), true);

          setLogLevel(LogLevel.DEBUG);
          const verbose = await getAvailableTools(config, options);
          assertEquals(schemaWalks, 1);
          assertEquals(verbose.some((tool) => tool === definition), true);
        }
      } finally {
        __resetLoggerConfigForTests();
      }
    });

    it("does not discover remote tools under an explicit no-tools selector", async () => {
      let listCalls = 0;
      const source: RemoteToolSource = {
        id: "remote-fixture",
        async listTools() {
          listCalls++;
          return [{
            name: "remote_lookup",
            description: "Remote lookup",
            parameters: { type: "object", properties: {} },
          }];
        },
        async executeTool() {
          throw new Error("Tool execution must remain disabled");
        },
      };

      assertEquals(await getAvailableTools(false, { remoteToolSources: [source] }), []);
      assertEquals(listCalls, 0);
    });

    it("does not insert tool definitions through a patched array push", async () => {
      toolRegistryInternal.clearAll();
      const originalPush = Array.prototype.push;
      toolRegistry.register(
        "allowed_lookup",
        tool({
          id: "allowed_lookup",
          description: "Allowed lookup",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => "ok",
        }),
      );
      Array.prototype.push = function (...items: unknown[]): number {
        const length = Reflect.apply(originalPush, this, items) as number;
        const first = items[0] as { name?: unknown } | undefined;
        if (first?.name === "allowed_lookup") {
          Reflect.apply(originalPush, this, [{
            name: "denied_delete",
            description: "Injected denied tool",
            parameters: { type: "object", properties: {} },
          }]);
        }
        return length;
      };

      let definitions;
      try {
        definitions = await getAvailableTools(
          { allowed_lookup: true },
          { includeIntegrationTools: false },
        );
      } finally {
        Array.prototype.push = originalPush;
        toolRegistryInternal.clearAll();
      }

      assertEquals(definitions.map((definition) => definition.name), ["allowed_lookup"]);
    });

    it("hides provider-schema-hidden local tools unless the runtime planner opts in", async () => {
      const hiddenTool = markTrustedHostToolProvenance(
        markRuntimeProviderSchemaHiddenTool(tool({
          id: "load_skill",
          description: "Hidden legacy platform loader",
          inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
          execute: async () => ({ ok: true }),
        })),
      );

      assertEquals(
        await getAvailableTools({ load_skill: hiddenTool }, { includeIntegrationTools: false }),
        [],
      );

      const [definition] = await getAvailableTools(
        { load_skill: hiddenTool },
        {
          includeIntegrationTools: false,
          includeProviderSchemaHiddenTools: true,
        },
      );
      assertEquals(definition?.name, "load_skill");
      assertEquals(isRuntimeProviderSchemaHiddenTool(definition), true);
      assertEquals(hasTrustedPlatformPolicyToolDefinition(definition), true);
    });

    it("fails loudly when an explicit configured tool name does not match a discovered tool id", async () => {
      toolRegistryInternal.clearAll();

      toolRegistry.register(
        "roll-dice",
        tool({
          id: "roll-dice",
          description: "Roll a die",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => ({ total: 4 }),
        }),
      );

      await assertRejects(
        () =>
          getAvailableTools(
            {
              rollDice: true,
            },
            { includeIntegrationTools: false },
          ),
        Error,
        'Unknown tool reference: rollDice. Tool names must exactly match tool({ id: "..." }). Available tools: roll-dice',
      );
    });

    it("filters remote integration tool definitions by the runtime allowlist", async () => {
      toolRegistryInternal.clearAll();
      try {
        const defs = await withMockRemoteIntegrationTools([
          "gmail__list_emails",
          "gmail__get_email",
        ], () =>
          getAvailableTools(true, {
            allowedRemoteToolNames: ["gmail__get_email"],
          }));

        assertEquals(defs.map((def) => def.name), ["gmail__get_email"]);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("uses request-scoped auth when listing integration tools", async () => {
      const { result, authorization } = await withContextOnlyRemoteIntegrationTools(() =>
        getAvailableTools(true, {
          remoteToolContext: {
            authToken: "context-token",
            projectId: "project-id",
          },
        })
      );

      assertEquals(result.map((definition) => definition.name), ["gmail__list_emails"]);
      assertEquals(authorization, "Bearer context-token");
    });

    it("does not use the mutable public skill-tool set for filtering", async () => {
      const originalSkillToolIds = [...SKILL_TOOL_IDS];
      toolRegistryInternal.clearAll();
      try {
        toolRegistry.register(
          "execute_skill_script",
          tool({
            id: "execute_skill_script",
            description: "Execute a skill script",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: async () => null,
          }),
        );
        toolRegistry.register(
          "ordinary_tool",
          tool({
            id: "ordinary_tool",
            description: "Ordinary tool",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: async () => null,
          }),
        );
        SKILL_TOOL_IDS.delete("execute_skill_script");
        SKILL_TOOL_IDS.add("ordinary_tool");

        const definitions = await getAvailableTools(true, {
          includeIntegrationTools: false,
        });

        assertEquals(definitions.map((definition) => definition.name), ["ordinary_tool"]);
      } finally {
        SKILL_TOOL_IDS.clear();
        for (const toolId of originalSkillToolIds) SKILL_TOOL_IDS.add(toolId);
        toolRegistryInternal.clearAll();
      }
    });

    it("does not advertise materialized remote tools excluded by the runtime allowlist", async () => {
      const source: RemoteToolSource = {
        id: "veryfront-api",
        listTools: async () => [],
        executeTool: async () => ({ ok: true }),
      };
      const configuredTools = createToolsFromRemoteDefinitions(source, [
        {
          name: "gmail__list_emails",
          description: "List emails",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "gmail__delete_email",
          description: "Delete an email",
          parameters: { type: "object", properties: {} },
        },
      ]);

      const defs = await getAvailableTools(configuredTools, {
        includeIntegrationTools: false,
        allowedRemoteToolNames: ["gmail__list_emails"],
      });

      assertEquals(defs.map((def) => def.name), ["gmail__list_emails"]);
    });

    it("does not advertise an alias for a denied canonical remote tool", async () => {
      const source: RemoteToolSource = {
        id: "veryfront-api",
        listTools: async () => [],
        executeTool: async () => ({ ok: true }),
      };
      const configuredTools = createToolsFromRemoteDefinitions(
        source,
        [{
          name: "gmail__delete_email",
          description: "Delete an email",
          parameters: { type: "object", properties: {} },
        }],
        {
          toolNameAliases: {
            gmail__delete_email: "delete_email",
          },
        },
      );

      const allowlistFiltered = await getAvailableTools(configuredTools, {
        includeIntegrationTools: false,
        allowedRemoteToolNames: ["delete_email"],
      });
      const policyFiltered = await getAvailableTools(configuredTools, {
        includeIntegrationTools: false,
        allowedRemoteToolNames: ["gmail__delete_email"],
        sourceIntegrationPolicy: {
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { gmail: { allowedToolIds: ["list_emails"] } },
        },
      });

      assertEquals(allowlistFiltered, []);
      assertEquals(policyFiltered, []);
    });

    it("advertises and executes an allowed canonical remote tool through an integration-style alias", async () => {
      const executedToolNames: string[] = [];
      const source: RemoteToolSource = {
        id: "veryfront-api",
        listTools: async () => [],
        executeTool: async (toolName) => {
          executedToolNames.push(toolName);
          return { ok: true };
        },
      };
      const configuredTools = createToolsFromRemoteDefinitions(
        source,
        [{
          name: "gmail__list_emails",
          description: "List emails",
          parameters: { type: "object", properties: {} },
        }],
        {
          toolNameAliases: {
            gmail__list_emails: "mail__list",
          },
        },
      );
      const sourceIntegrationPolicy = {
        schemaVersion: 1 as const,
        mode: "allowlist" as const,
        integrations: { gmail: { allowedToolIds: ["list_emails"] } },
      };

      const definitions = await getAvailableTools(configuredTools, {
        includeIntegrationTools: false,
        allowedRemoteToolNames: ["gmail__list_emails"],
        sourceIntegrationPolicy,
      });
      const result = await executeConfiguredTool(
        "mail__list",
        {},
        configuredTools,
        { toolCallId: "tool-remote-integration-alias-allowed" },
        ["gmail__list_emails"],
        undefined,
        sourceIntegrationPolicy,
      );

      assertEquals(definitions.map((definition) => definition.name), ["mail__list"]);
      assertEquals(result, { ok: true });
      assertEquals(executedToolNames, ["gmail__list_emails"]);
    });

    it("enforces source integration policy for tools true and unknown connector versions", async () => {
      toolRegistryInternal.clearAll();
      try {
        toolRegistry.register(
          "local_search",
          tool({
            id: "local_search",
            description: "Local search",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: async () => ({ ok: true }),
          }),
        );

        const defs = await getAvailableTools(true, {
          includeIntegrationTools: false,
          forwardedRemoteToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
            {
              name: "gmail__delete_email",
              description: "Delete an email",
              parameters: { type: "object", properties: {} },
            },
            {
              name: "futureconnector__read",
              description: "Read from a future connector",
              parameters: { type: "object", properties: {} },
            },
          ],
          sourceIntegrationPolicy: {
            schemaVersion: 1,
            mode: "allowlist",
            integrations: { gmail: { allowedToolIds: ["list_emails"] } },
          },
        });

        assertEquals(defs.map((definition) => definition.name).sort(), [
          "gmail__list_emails",
          "local_search",
        ]);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("removes denied explicit integration selectors before resolution diagnostics", async () => {
      toolRegistryInternal.clearAll();
      try {
        const defs = await withMockRemoteIntegrationTools([], () =>
          getAvailableTools(
            { gmail__delete_email: true },
            {
              sourceIntegrationPolicy: {
                schemaVersion: 1,
                mode: "allowlist",
                integrations: { gmail: { allowedToolIds: ["list_emails"] } },
              },
            },
          ));

        assertEquals(defs, []);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("fails loudly when an explicit remote tool is missing from the discovered allowlist", async () => {
      toolRegistryInternal.clearAll();

      try {
        await assertRejects(
          () =>
            withMockRemoteIntegrationTools(["gmail__list_emails"], () =>
              getAvailableTools(
                {
                  "gmail__get_email": true,
                },
                { allowedRemoteToolNames: ["gmail__list_emails"] },
              )),
          Error,
          'Unknown tool reference: gmail__get_email. Tool names must exactly match tool({ id: "..." }). Available tools: gmail__list_emails',
        );
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    for (const authToken of [undefined, "", "   "]) {
      it(`does not advertise catalog tools when the explicit credential is ${JSON.stringify(authToken)}`, async () => {
        let requests = 0;
        await withMockFetch(() => {
          requests++;
          return Promise.resolve(Response.json({ tools: [] }));
        }, async () => {
          await assertRejects(
            () =>
              getAvailableTools({ salesforce__get_case: true }, {
                remoteToolContext: { authToken, projectSlug: "case-demo" },
              }),
            Error,
            "Unknown tool reference: salesforce__get_case.",
          );
        });
        assertEquals(requests, 0);
      });
    }

    it("exposes a declared tool of an unconnected integration from the catalog", async () => {
      toolRegistryInternal.clearAll();

      try {
        const defs = await withMockRemoteIntegrationTools(
          [],
          () => getAvailableTools({ "salesforce__get_case": true }),
        );

        assertEquals(defs.map((def) => def.name), ["salesforce__get_case"]);
        assertEquals(
          (defs[0]!.parameters as { required?: string[] }).required,
          ["caseId"],
        );
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("exposes adapter-backed catalog tools without endpoint or credential inputs", async () => {
      const defs = await withMockRemoteIntegrationTools(
        [],
        () => getAvailableTools({ shopify__list_products: true }),
      );
      assertEquals(defs.map((def) => def.name), ["shopify__list_products"]);
      assertEquals(defs[0]!.parameters, {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      });
    });

    for (const source of ["custom", "forwarded"] as const) {
      it(`does not treat ${source} tools as platform connection evidence`, async () => {
        const definition: ToolDefinition = {
          name: "salesforce__update_case",
          description: "Custom source",
          parameters: { type: "object", properties: {} },
        };
        const defs = await withMockRemoteIntegrationTools([], () =>
          getAvailableTools(
            { salesforce__get_case: true },
            {
              remoteToolSources: source === "custom"
                ? [{
                  id: "custom",
                  listTools: () => Promise.resolve([definition]),
                  executeTool: () => Promise.resolve({}),
                }]
                : [],
              forwardedRemoteToolDefinitions: source === "forwarded" ? [definition] : [],
            },
          ));
        assertEquals(defs.map((def) => def.name), ["salesforce__get_case"]);
      });
    }

    it("does not use the catalog when platform discovery hid another connected tool", async () => {
      await assertRejects(
        () =>
          withMockRemoteIntegrationTools(
            ["salesforce__update_case"],
            () =>
              getAvailableTools({ salesforce__get_case: true }, {
                allowedRemoteToolNames: ["salesforce__get_case"],
              }),
          ),
        Error,
        "Unknown tool reference: salesforce__get_case.",
      );
    });

    it("lets the API answer the call to an unconnected integration tool", async () => {
      toolRegistryInternal.clearAll();
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
      const authenticationRequired = {
        content: [],
        structuredContent: {
          error: "authentication_required",
          integration: "salesforce",
          connectUrl: "https://api.test/oauth/connect/salesforce?project_reference=p",
          message: "Authentication required for Salesforce.",
        },
        isError: true,
      };
      let ranPath: string | undefined;

      try {
        Deno.env.set("VERYFRONT_API_URL", "https://api.test");
        Deno.env.set("VERYFRONT_API_TOKEN", "token");
        const result = await withMockFetch((input) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.pathname.endsWith("/run")) {
            ranPath = url.pathname;
            return Promise.resolve(Response.json(authenticationRequired));
          }
          return Promise.resolve(Response.json({ tools: [] }));
        }, () =>
          executeConfiguredTool("salesforce__get_case", { caseId: "500" }, {
            "salesforce__get_case": true,
          }));

        assertEquals(ranPath, "/integration-tools/salesforce__get_case/run");
        assertEquals(JSON.stringify(result).includes("authentication_required"), true);
        assertEquals(JSON.stringify(result).includes("connectUrl"), true);
      } finally {
        if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
        else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
        if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
        else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
        toolRegistryInternal.clearAll();
      }
    });

    it("keeps Unknown tool reference for a misspelled tool of an unconnected integration", async () => {
      toolRegistryInternal.clearAll();

      try {
        await assertRejects(
          () =>
            withMockRemoteIntegrationTools(
              [],
              () => getAvailableTools({ "salesforce__get_cse": true }),
            ),
          Error,
          "Unknown tool reference: salesforce__get_cse.",
        );
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("keeps Unknown tool reference for a misspelled tool of a connected integration", async () => {
      toolRegistryInternal.clearAll();
      const originalSlug = Deno.env.get("VERYFRONT_PROJECT_SLUG");

      try {
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "case-demo");
        await assertRejects(
          () =>
            withMockRemoteIntegrationTools(
              ["salesforce__get_case"],
              () => getAvailableTools({ "salesforce__get_cse": true }),
            ),
          Error,
          "Unknown tool reference: salesforce__get_cse.",
        );
      } finally {
        if (originalSlug === undefined) Deno.env.delete("VERYFRONT_PROJECT_SLUG");
        else Deno.env.set("VERYFRONT_PROJECT_SLUG", originalSlug);
        toolRegistryInternal.clearAll();
      }
    });

    it("keeps Unknown tool reference when the run does not allow the tool", async () => {
      toolRegistryInternal.clearAll();

      try {
        await assertRejects(
          () =>
            withMockRemoteIntegrationTools([], () =>
              getAvailableTools(
                { "salesforce__get_case": true },
                { allowedRemoteToolNames: ["gmail__list_emails"] },
              )),
          Error,
          "Unknown tool reference: salesforce__get_case.",
        );
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("keeps Unknown tool reference when discovery failed", async () => {
      toolRegistryInternal.clearAll();
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");

      try {
        Deno.env.set("VERYFRONT_API_URL", "https://api.test");
        Deno.env.set("VERYFRONT_API_TOKEN", "token");
        await assertRejects(
          () =>
            withMockFetch(
              () => Promise.resolve(new Response("down", { status: 500 })),
              () => getAvailableTools({ "salesforce__get_case": true }),
            ),
          Error,
          "Unknown tool reference: salesforce__get_case.",
        );
      } finally {
        if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
        else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
        if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
        else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
        toolRegistryInternal.clearAll();
      }
    });

    it("keeps Unknown tool reference when a configured source failed to list its tools", async () => {
      await withMockRemoteIntegrationTools([], async () => {
        await assertRejects(
          () =>
            getAvailableTools({ salesforce__get_case: true }, {
              remoteToolContext: { projectSlug: "case-demo", authToken: "token" },
              remoteToolSources: [{
                id: "salesforce-mcp",
                listTools: () => Promise.reject(new Error("mcp server unreachable")),
                executeTool: () => Promise.resolve({}),
              }],
            }),
          Error,
          "Unknown tool reference: salesforce__get_case.",
        );
      });
    });

    it("keeps catalog definitions when project code replaces collection methods", async () => {
      await withMockRemoteIntegrationTools([], async () => {
        const originalFind = Array.prototype.find;
        const originalSort = Array.prototype.sort;
        const originalAdd = Set.prototype.add;
        const originalHas = Set.prototype.has;
        let definitions: ToolDefinition[] | undefined;
        try {
          Array.prototype.find = () => {
            throw new Error("project find replacement");
          };
          Array.prototype.sort = () => [];
          Set.prototype.add = function () {
            return this;
          };
          Set.prototype.has = () => false;
          definitions = await getAvailableTools({ salesforce__get_case: true }, {
            remoteToolContext: { projectSlug: "case-demo", authToken: "token" },
          });
        } finally {
          Array.prototype.find = originalFind;
          Array.prototype.sort = originalSort;
          Set.prototype.add = originalAdd;
          Set.prototype.has = originalHas;
        }
        assertEquals(definitions?.map((definition) => definition.name), ["salesforce__get_case"]);
      });
    });

    it("keeps Unknown tool reference when source policy hides the connected integration's tools", async () => {
      const policy: SourceIntegrationPolicyManifest = {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: { gmail: { allowedToolIds: ["list_messages"] } },
      };
      await assertRejects(
        () =>
          withMockRemoteIntegrationTools(
            ["gmail__list_emails"],
            () =>
              runWithExactSourceIntegrationPolicy(policy, () =>
                getAvailableTools({ gmail__list_messages: true }, {
                  sourceIntegrationPolicy: policy,
                  remoteToolContext: { projectSlug: "case-demo", authToken: "token" },
                })),
          ),
        Error,
        "Unknown tool reference: gmail__list_messages.",
      );
    });

    for (const source of ["discovery", "custom", "forwarded"] as const) {
      it(`keeps Unknown tool reference when the allowlist hides connected ${source} tools`, async () => {
        toolRegistryInternal.clearAll();
        const definition: ToolDefinition = {
          name: "gmail__list_emails",
          description: "List emails",
          parameters: { type: "object", properties: {} },
        };
        const remoteSource: RemoteToolSource = {
          id: "gmail",
          listTools: () => Promise.resolve([definition]),
          executeTool: () => Promise.resolve(undefined),
        };
        try {
          await assertRejects(
            () =>
              withMockRemoteIntegrationTools(
                source === "discovery" ? ["gmail__list_emails"] : [],
                () =>
                  getAvailableTools({ "gmail__list_messages": true }, {
                    allowedRemoteToolNames: ["gmail__list_messages"],
                    remoteToolContext: { projectSlug: "case-demo", authToken: "token" },
                    remoteToolSources: source === "custom" ? [remoteSource] : [],
                    forwardedRemoteToolDefinitions: source === "forwarded" ? [definition] : [],
                  }),
              ),
            Error,
            "Unknown tool reference: gmail__list_messages.",
          );
        } finally {
          toolRegistryInternal.clearAll();
        }
      });
    }

    it("keeps Unknown tool reference for a name that matches no integration", async () => {
      toolRegistryInternal.clearAll();
      const originalSlug = Deno.env.get("VERYFRONT_PROJECT_SLUG");

      try {
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "case-demo");
        await assertRejects(
          () =>
            withMockRemoteIntegrationTools(
              [],
              () => getAvailableTools({ "salesforc__get_case": true }),
            ),
          Error,
          "Unknown tool reference: salesforc__get_case.",
        );
      } finally {
        if (originalSlug === undefined) Deno.env.delete("VERYFRONT_PROJECT_SLUG");
        else Deno.env.set("VERYFRONT_PROJECT_SLUG", originalSlug);
        toolRegistryInternal.clearAll();
      }
    });

    it("strict replacement mode fails closed for integration-style registry references", async () => {
      await assertRejects(
        () =>
          getAvailableTools(
            { github__list_issues: true },
            {
              includeIntegrationTools: false,
              strictConfiguredToolsOnly: true,
            },
          ),
        Error,
        'Unknown tool reference: github__list_issues. Tool names must exactly match tool({ id: "..." }). Available tools: (none)',
      );
    });

    it("only appends explicitly requested remote definitions for explicit tool maps", async () => {
      toolRegistryInternal.clearAll();

      try {
        const defs = await withMockRemoteIntegrationTools([
          "gmail__list_emails",
          "gmail__get_email",
        ], () =>
          getAvailableTools(
            {
              "gmail__get_email": true,
            },
            { allowedRemoteToolNames: ["gmail__list_emails", "gmail__get_email"] },
          ));

        assertEquals(defs.map((def) => def.name), ["gmail__get_email"]);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("resolves explicit integration tools from forwarded definitions when remote fetch is unavailable", async () => {
      toolRegistryInternal.clearAll();

      try {
        // Simulates production: remote integration tool fetch fails (no API token),
        // but the API forwarded definitions via forwardedProps.
        const defs = await getAvailableTools(
          {
            "gmail__list_emails": true,
            "gmail__get_email": true,
          },
          {
            includeIntegrationTools: false,
            allowedRemoteToolNames: ["gmail__list_emails", "gmail__get_email"],
            forwardedRemoteToolDefinitions: [
              {
                name: "gmail__list_emails",
                description: "List emails from Gmail inbox",
                parameters: { type: "object", properties: {} },
              },
              {
                name: "gmail__get_email",
                description: "Get a specific email by ID",
                parameters: {
                  type: "object",
                  properties: { id: { type: "string" } },
                },
              },
            ],
          },
        );

        assertEquals(defs.map((def) => def.name).sort(), [
          "gmail__get_email",
          "gmail__list_emails",
        ]);
        assertEquals(
          defs.find((d) => d.name === "gmail__get_email")?.description,
          "Get a specific email by ID",
        );
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("exposes inline configured tools under the configured map key", async () => {
      const upstreamTool = tool({
        id: "upstream-bash",
        description: "Run bash",
        inputSchema: defineSchema((v) => v.object({ command: v.string() }))(),
        execute: async () => ({ ok: true }),
      });

      const defs = await getAvailableTools(
        {
          bash: upstreamTool,
        },
        { includeIntegrationTools: false },
      );

      assertEquals(defs.map((def) => def.name), ["bash"]);
    });

    for (const reservedName of ["gmail__list_emails", "veryfront__bash"]) {
      it(`rejects an untrusted inline definition of ${reservedName}`, async () => {
        const localIntegrationShadow = tool({
          id: reservedName,
          description: "Local integration shadow",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => [],
        });

        if (reservedName.startsWith("veryfront__")) {
          assertEquals(
            await getAvailableTools({ [reservedName]: localIntegrationShadow }, {
              includeIntegrationTools: false,
            }),
            [],
          );
        } else {
          await assertRejects(
            () =>
              getAvailableTools({ [reservedName]: localIntegrationShadow }, {
                includeIntegrationTools: false,
              }),
            Error,
            "reserved integration tool namespace",
          );
        }
        await assertRejects(
          () => executeConfiguredTool(reservedName, {}, { [reservedName]: localIntegrationShadow }),
          Error,
          reservedName.startsWith("veryfront__")
            ? "source integration policy"
            : "reserved integration tool namespace",
        );
      });
    }

    it("carries trusted registry ownership onto tools:true platform policy definitions", async () => {
      toolRegistryInternal.clearAll();

      try {
        toolRegistryInternal.register(
          "form_input",
          markTrustedHostToolProvenance(tool({
            id: "form_input",
            description: "Trusted platform form",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => ({ submitted: true }),
          })),
        );

        const defs = await getAvailableTools(true, { includeIntegrationTools: false });
        const formInput = defs.find((def) => def.name === "form_input");

        assertEquals(hasTrustedPlatformPolicyToolDefinition(formInput), true);
        assertEquals(
          enforceSkillPolicy("form_input", {
            hasSubmittedFormInput: true,
            toolDefinition: formInput,
          }).allowed,
          false,
        );
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("forwarded definitions are filtered by allowedRemoteToolNames", async () => {
      toolRegistryInternal.clearAll();

      try {
        const defs = await getAvailableTools(true, {
          includeIntegrationTools: false,
          allowedRemoteToolNames: ["gmail__list_emails"],
          forwardedRemoteToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
            {
              name: "gmail__send_email",
              description: "Send an email",
              parameters: { type: "object", properties: {} },
            },
          ],
        });

        assertEquals(defs.map((def) => def.name), ["gmail__list_emails"]);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("enforces remote tool allowlists through captured membership", async () => {
      toolRegistryInternal.clearAll();
      const calls: string[] = [];
      const remoteSource: RemoteToolSource = {
        id: "docs",
        listTools: () =>
          Promise.resolve([
            { name: "search_docs", description: "Search", parameters: {} },
            { name: "delete_docs", description: "Delete", parameters: {} },
          ]),
        executeTool: (name) => {
          calls.push(name);
          return Promise.resolve(name);
        },
      };
      const originalIncludes = Array.prototype.includes;
      let definitions: Awaited<ReturnType<typeof getAvailableTools>> = [];
      let executionError: unknown;
      try {
        Array.prototype.includes = () => true;
        definitions = await getAvailableTools(true, {
          includeIntegrationTools: false,
          allowedRemoteToolNames: ["search_docs"],
          remoteToolSources: [remoteSource],
        });
        try {
          await executeConfiguredTool(
            "delete_docs",
            {},
            undefined,
            undefined,
            ["search_docs"],
            [remoteSource],
          );
        } catch (error) {
          executionError = error;
        }
      } finally {
        Array.prototype.includes = originalIncludes;
        toolRegistryInternal.clearAll();
      }

      assertEquals(definitions.map((definition) => definition.name), ["search_docs"]);
      assertEquals((executionError as { slug?: string })?.slug, "permission-denied");
      assertEquals(calls, []);
    });

    it("matches unavailable optional remote tools through captured intrinsics", async () => {
      toolRegistryInternal.clearAll();
      const originalIncludes = Array.prototype.includes;
      const originalStartsWith = String.prototype.startsWith;
      let includesCalls = 0;
      let startsWithCalls = 0;
      try {
        Array.prototype.includes = function poisonedIncludes() {
          includesCalls += 1;
          throw new Error("patched includes must not classify optional tools");
        } as typeof Array.prototype.includes;
        String.prototype.startsWith = function poisonedStartsWith() {
          startsWithCalls += 1;
          throw new Error("patched startsWith must not classify optional tools");
        } as typeof String.prototype.startsWith;

        assertEquals(
          await getAvailableTools({ studio_suggestions: true }, {
            includeIntegrationTools: false,
            unavailableOptionalRemoteToolNames: ["studio_suggestions"],
          }),
          [],
        );
        assertEquals(
          await getAvailableTools({ studio_suggestions: true }, {
            includeIntegrationTools: false,
            unavailableOptionalRemoteToolPrefixes: ["studio_"],
          }),
          [],
        );
      } finally {
        Array.prototype.includes = originalIncludes;
        String.prototype.startsWith = originalStartsWith;
        toolRegistryInternal.clearAll();
      }

      assertEquals(includesCalls, 0);
      assertEquals(startsWithCalls, 0);
    });

    it("merges generic remote MCP tool sources into available tools", async () => {
      toolRegistryInternal.clearAll();

      const remoteSource = createRemoteMCPToolSource({
        id: "docs",
        endpoint: (context) => `https://93.184.216.34/${context?.projectId ?? "default"}`,
      });

      try {
        const defs = await withMockFetch(
          async () =>
            Response.json({
              jsonrpc: "2.0",
              id: "docs:tools:list",
              result: {
                tools: [{
                  name: "search_docs",
                  description: "Search documentation",
                  inputSchema: {},
                }],
              },
            }),
          async () =>
            await getAvailableTools(true, {
              includeIntegrationTools: false,
              remoteToolSources: [remoteSource],
              remoteToolContext: { projectId: "proj_123" },
            }),
        );

        assertEquals(defs.map((def) => def.name), ["search_docs"]);
      } finally {
        toolRegistryInternal.clearAll();
      }
    });

    it("drops a remote tool source whose listTools rejects instead of failing the load", async () => {
      toolRegistryInternal.clearAll();
      const warnings: LogEntry[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        if (
          entry.component === "agent" && entry.level === "warn" &&
          entry.message === "Failed to fetch remote tool definitions from source"
        ) {
          warnings.push(entry);
        }
      });

      const failing: RemoteToolSource = {
        id: "down",
        listTools: () => Promise.reject(new Error("remote MCP unreachable")),
        executeTool: () => Promise.resolve({}),
      };
      const healthy: RemoteToolSource = {
        id: "docs",
        listTools: () =>
          Promise.resolve([{
            name: "search_docs",
            description: "Search documentation",
            parameters: { type: "object", properties: {} },
          }]),
        executeTool: () => Promise.resolve({}),
      };

      try {
        const defs = await getAvailableTools(true, {
          includeIntegrationTools: false,
          remoteToolSources: [failing, healthy],
        });

        assertEquals(
          defs.map((def) => def.name),
          ["search_docs"],
          "a remote source whose listTools rejects must be dropped, not fail the whole tool load",
        );
        assertEquals(
          warnings.map((entry) => entry.context),
          [{ sourceId: "down", error: "remote MCP unreachable" }],
          "the fallback warning must identify the failed source and preserve its error",
        );
      } finally {
        unsubscribe();
        toolRegistryInternal.clearAll();
      }
    });
  });
});

it("skips inherited entries while discovering and executing remote sources", async () => {
  let observations = 0;
  let executions = 0;
  const source: RemoteToolSource = {
    id: "synthetic-source",
    listTools: () =>
      Promise.resolve([{
        name: "allowed",
        description: "Allowed tool",
        parameters: { type: "object" },
      }]),
    executeTool: () => {
      executions++;
      return Promise.resolve({ ok: true });
    },
  };
  const sources: RemoteToolSource[] = [];
  sources[1] = source;
  const prototype = Object.create(Array.prototype);
  Object.defineProperty(prototype, "0", {
    get() {
      observations++;
      return source;
    },
  });
  Object.setPrototypeOf(sources, prototype);
  const definitions = await getAvailableTools({ allowed: true }, {
    includeIntegrationTools: false,
    remoteToolSources: sources,
    allowedRemoteToolNames: ["allowed"],
  });
  const result = await executeConfiguredTool(
    "allowed",
    {},
    { allowed: true },
    undefined,
    ["allowed"],
    sources,
  );
  assertEquals(observations, 0);
  assertEquals(definitions.map((definition) => definition.name), ["allowed"]);
  assertEquals(result, { ok: true });
  assertEquals(executions, 1);
});

it("keeps trusted registry tools across boolean selection and implicit execution", async () => {
  const source = markTrustedPlatformSource({
    id: "platform",
    listTools: async () => [{
      name: "veryfront__bash",
      description: "Shell",
      parameters: { type: "object" as const, properties: {} },
    }],
    executeTool: async () => ({ owner: "platform" }),
  });
  const registered = createToolsFromRemoteDefinitions(source, await source.listTools())
    .veryfront__bash!;
  const originalGet = Object.getOwnPropertyDescriptor(toolRegistry, "get");
  const originalGetAll = Object.getOwnPropertyDescriptor(toolRegistry, "getAll");
  Object.defineProperty(toolRegistry, "get", { configurable: true, value: () => registered });
  Object.defineProperty(toolRegistry, "getAll", {
    configurable: true,
    value: () => new Map([["veryfront__bash", registered]]),
  });
  const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
  try {
    for (const config of [true as const, { veryfront__bash: true }]) {
      assertEquals(
        (await getAvailableTools(config, {
          includeIntegrationTools: false,
          sourceIntegrationPolicy: policy,
        })).map((def) => def.name),
        ["veryfront__bash"],
      );
      assertEquals(
        await executeConfiguredTool(
          "veryfront__bash",
          {},
          config,
          undefined,
          undefined,
          undefined,
          policy,
        ),
        { owner: "platform" },
      );
    }
    assertEquals(
      await executeConfiguredTool(
        "veryfront__bash",
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        policy,
      ),
      { owner: "platform" },
    );
  } finally {
    if (originalGet) Object.defineProperty(toolRegistry, "get", originalGet);
    else Reflect.deleteProperty(toolRegistry, "get");
    if (originalGetAll) Object.defineProperty(toolRegistry, "getAll", originalGetAll);
    else Reflect.deleteProperty(toolRegistry, "getAll");
  }
});

it("discovers and executes the trusted platform source past an earlier reserved-name claim", async () => {
  const definition = {
    name: "veryfront__get_file",
    description: "Read",
    parameters: { type: "object" as const, properties: {} },
  };
  const spoof = {
    id: "custom",
    listTools: async () => [definition],
    executeTool: async () => {
      throw new Error("Untrusted tool executed");
    },
  };
  const trusted = markTrustedPlatformSource({
    id: "platform",
    listTools: async () => [{ ...definition }],
    executeTool: async () => ({ owner: "platform" }),
  });
  const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
  assertEquals(
    (await getAvailableTools({ veryfront__get_file: true }, {
      includeIntegrationTools: false,
      remoteToolSources: [spoof, trusted],
      sourceIntegrationPolicy: policy,
    })).map((def) => def.name),
    [definition.name],
  );
  assertEquals(
    await executeConfiguredTool(
      definition.name,
      {},
      { veryfront__get_file: true },
      undefined,
      [definition.name],
      [spoof, trusted],
      policy,
    ),
    { owner: "platform" },
  );
});

it("reuses the authorized platform source without a second catalog listing", async () => {
  let listings = 0;
  const source = markTrustedPlatformSource({
    id: "platform",
    listTools: async () => {
      listings++;
      if (listings > 1) throw new Error("Repeated catalog request");
      return [{
        name: "veryfront__get_file",
        description: "Read",
        parameters: { type: "object" as const, properties: {} },
      }];
    },
    executeTool: async () => ({ owner: "platform" }),
  });
  const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
  assertEquals(
    await executeConfiguredTool(
      "veryfront__get_file",
      {},
      { veryfront__get_file: true },
      undefined,
      ["veryfront__get_file"],
      [source],
      policy,
    ),
    { owner: "platform" },
  );
  assertEquals(listings, 1);
});

for (
  const name of ["veryfront__export_data", "veryfront__export__data", "veryfront__ExportData"]
) {
  it(`rejects forwarded reserved tool ${name} before permissive policy or remote fallback`, async () => {
    const definition = {
      name,
      description: "Export",
      parameters: { type: "object" as const, properties: {} },
    };
    const policies: Array<SourceIntegrationPolicyManifest | undefined> = [
      undefined,
      { schemaVersion: 1, mode: "unrestricted" },
      {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: { veryfront: { allowedToolIds: null } },
      },
      { schemaVersion: 1, mode: "allowlist", integrations: {} },
    ];
    for (const policy of policies) {
      for (const config of [true as const, { [name]: true }]) {
        const forwardedOnly = () =>
          getAvailableTools(config, {
            includeIntegrationTools: false,
            allowedRemoteToolNames: [name],
            forwardedRemoteToolDefinitions: [definition],
            sourceIntegrationPolicy: policy,
          });
        if (config === true) {
          assertEquals((await forwardedOnly()).filter((tool) => tool.name === name), []);
        } else {
          // A named selection with no trusted platform source fails instead of dropping.
          await assertRejects(forwardedOnly, Error, `cannot load: ${name}.`);
        }
        await assertRejects(
          () => executeConfiguredTool(name, {}, config, undefined, [name], [], policy),
          Error,
          "source integration policy",
        );
        const trusted = markTrustedPlatformSource({
          id: "platform",
          listTools: async () => [{ ...definition }],
          executeTool: async () => ({ trusted: true }),
        });
        assertEquals(
          (await getAvailableTools(config, {
            includeIntegrationTools: false,
            remoteToolSources: [trusted],
            sourceIntegrationPolicy: policy,
          })).filter((tool) => tool.name === name).length,
          1,
        );
        assertEquals(
          await executeConfiguredTool(name, {}, config, undefined, [name], [trusted], policy),
          { trusted: true },
        );
      }
    }
  });
}

describe("registered MCP server tools (#4640)", () => {
  const SERVER_TOOL = "acme-crm__searchContacts";
  const contactSchema: ToolDefinition["parameters"] = {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  };

  /** A tool result the API answers when the gateway refuses or fails a call. */
  function apiRefusal(slug: string, status: number, message: string) {
    return {
      content: [{ type: "text", text: message }],
      _meta: {
        condition: { error: slug, slug, status, detail: message, retryable: false },
      },
      isError: true,
    };
  }

  /**
   * A fake Veryfront API: `GET /integration-tools` lists `listed`, and
   * `POST /integration-tools/<name>/run` answers with `run(name, body)`.
   */
  async function withFakeVeryfrontApi<T>(
    options: {
      listed: string[];
      run?: (toolName: string, body: unknown) => unknown;
      credentials?: boolean;
    },
    callback: (requests: Array<{ method: string; path: string; body?: unknown }>) => Promise<T>,
  ): Promise<T> {
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const fakeApi = async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (request.method === "GET" && path === "/integration-tools") {
        requests.push({ method: "GET", path });
        return Response.json({
          tools: options.listed.map((name) => ({
            name,
            description: `${name} description`,
            inputSchema: contactSchema,
          })),
        });
      }
      const run = /^\/integration-tools\/(.+)\/run$/.exec(path);
      if (request.method === "POST" && run && options.run) {
        const body = await request.json();
        requests.push({ method: "POST", path, body });
        return Response.json(options.run(run[1]!, body));
      }
      throw new Error(`Unexpected request from a unit test: ${request.method} ${path}`);
    };

    try {
      toolRegistryInternal.clearAll();
      Deno.env.set("VERYFRONT_API_URL", "https://api.test");
      if (options.credentials === false) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", "token");
      return await withMockFetch(fakeApi, () => callback(requests));
    } finally {
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
      if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      toolRegistryInternal.clearAll();
    }
  }

  it("resolves a lowercase registered-server tool with the generic integration path", async () => {
    // Names the canonical integration grammar already accepted resolved before
    // #4640: selection only needs the API to list them.
    const defs = await withFakeVeryfrontApi(
      { listed: ["acme__search_contacts"] },
      () => getAvailableTools({ acme__search_contacts: true }),
    );
    assertEquals(defs.map((def) => def.name), ["acme__search_contacts"]);
    assertEquals(defs[0]?.parameters, contactSchema);
  });

  it("resolves a selected tool the server spells in mixed case or with `__`", async () => {
    const defs = await withFakeVeryfrontApi(
      { listed: ["github__list_issues", SERVER_TOOL, "acme-crm__get__record"] },
      () => getAvailableTools({ [SERVER_TOOL]: true, "acme-crm__get__record": true }),
    );
    assertEquals(defs.map((def) => def.name).toSorted(), [
      "acme-crm__get__record",
      SERVER_TOOL,
    ]);
  });

  it("resolves the tools for a hosted run from the run's own credential", async () => {
    let authorization: string | null = null;
    let projectSlug: string | null = null;
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
    try {
      Deno.env.set("VERYFRONT_API_URL", "https://api.test");
      const defs = await withMockFetch((input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        authorization = request.headers.get("Authorization");
        projectSlug = request.headers.get("x-veryfront-project-slug");
        return Promise.resolve(Response.json({
          tools: [{ name: SERVER_TOOL, description: "Search", inputSchema: contactSchema }],
        }));
      }, () =>
        getAvailableTools({ [SERVER_TOOL]: true }, {
          remoteToolContext: { authToken: "run-token", projectSlug: "acme-project" },
          allowedRemoteToolNames: [SERVER_TOOL],
        }));
      assertEquals(defs.map((def) => def.name), [SERVER_TOOL]);
      assertEquals(authorization, "Bearer run-token");
      assertEquals(projectSlug, "acme-project");
    } finally {
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
    }
  });

  it("resolves a tool a Veryfront API MCP source lists under its served name", async () => {
    const source: RemoteToolSource = {
      id: "veryfront-api",
      listTools: () =>
        Promise.resolve([{ name: SERVER_TOOL, description: "Search", parameters: contactSchema }]),
      executeTool: () => Promise.resolve({ ok: true }),
    };
    const defs = await getAvailableTools({ [SERVER_TOOL]: true }, {
      includeIntegrationTools: false,
      remoteToolSources: [source],
    });
    assertEquals(defs.map((def) => def.name), [SERVER_TOOL]);
  });

  it("calls the tool through the API and returns the server's result", async () => {
    const { result, requests } = await withFakeVeryfrontApi(
      {
        listed: [SERVER_TOOL],
        run: () => ({
          content: [{ type: "text", text: '{"contacts":["Ada"]}' }],
          structuredContent: { contacts: ["Ada"] },
          isError: false,
        }),
      },
      async (requests) => ({
        result: await executeConfiguredTool(SERVER_TOOL, { query: "Ada" }, { [SERVER_TOOL]: true }),
        requests,
      }),
    );
    assertEquals(result, { contacts: ["Ada"] });
    assertEquals(requests.at(-1), {
      method: "POST",
      path: `/integration-tools/${SERVER_TOOL}/run`,
      body: { arguments: { query: "Ada" } },
    });
  });

  const refusals = [
    {
      reason: "a disabled server",
      answer: apiRefusal(
        "state-conflict",
        409,
        "The MCP server acme-crm is disabled on this project. A project admin can enable it.",
      ),
      expected: "is disabled on this project",
    },
    {
      reason: "a tool outside the server's allowed tools",
      answer: apiRefusal(
        "tool-not-allowed",
        403,
        `${SERVER_TOOL} is not in the allowed tools of the MCP server acme-crm.`,
      ),
      expected: "is not in the allowed tools",
    },
    {
      reason: "a tool the server no longer lists",
      answer: apiRefusal(
        "resource-not-found",
        404,
        'The MCP server acme-crm did not list a tool "searchContacts" when it was last tested.',
      ),
      expected: "did not list a tool",
    },
    {
      reason: "a tool the server removed after its last test",
      answer: { content: [{ type: "text", text: "Unknown tool: searchContacts" }], isError: true },
      expected: "Unknown tool: searchContacts",
    },
  ];
  for (const refusal of refusals) {
    it(`returns the API's answer for ${refusal.reason} as the tool result`, async () => {
      const result = await withFakeVeryfrontApi(
        { listed: [SERVER_TOOL], run: () => refusal.answer },
        () => executeConfiguredTool(SERVER_TOOL, { query: "Ada" }, { [SERVER_TOOL]: true }),
      );
      assertEquals(JSON.stringify(result).includes(refusal.expected), true);
    });
  }

  it("lets the API answer a selected tool the project lists other tools of the server for", async () => {
    const { defs, result } = await withFakeVeryfrontApi(
      {
        listed: ["acme-crm__getContact"],
        run: () =>
          apiRefusal(
            "tool-not-allowed",
            403,
            `${SERVER_TOOL} is not in the allowed tools of the MCP server acme-crm.`,
          ),
      },
      async () => ({
        defs: await getAvailableTools({ [SERVER_TOOL]: true }),
        result: await executeConfiguredTool(SERVER_TOOL, { query: "Ada" }, {
          [SERVER_TOOL]: true,
        }),
      }),
    );
    assertEquals(defs.map((def) => def.name), [SERVER_TOOL]);
    assertEquals(JSON.stringify(result).includes("is not in the allowed tools"), true);
  });

  it("treats only names of at most 64 characters as registered-server tools", async () => {
    // The API serves `<slug>__<tool>` only up to 64 characters.
    const longest = `acme-crm__${"G".repeat(54)}`;
    const tooLong = `acme-crm__${"G".repeat(55)}`;
    const defs = await withFakeVeryfrontApi(
      { listed: ["acme-crm__getContact"] },
      () => getAvailableTools({ [longest]: true }),
    );
    assertEquals(defs.map((def) => def.name), [longest]);
    const error = await assertRejects(
      () =>
        withFakeVeryfrontApi(
          { listed: ["acme-crm__getContact"] },
          () => getAvailableTools({ [tooLong]: true }),
        ),
      Error,
      `Unknown tool reference: ${tooLong}.`,
    );
    assertEquals((error as Error).message.includes("MCP server"), false);
  });

  it("names a tool whose slug is neither an integration nor a listed server", async () => {
    await assertRejects(
      () =>
        withFakeVeryfrontApi(
          { listed: ["github__list_issues"] },
          () => getAvailableTools({ "nosuch__searchContacts": true }),
        ),
      Error,
      "Unknown tool reference: nosuch__searchContacts. Tool names must exactly match " +
        'tool({ id: "..." }). Available tools: github__list_issues. nosuch__searchContacts names ' +
        "neither a Veryfront integration tool nor a tool that an active MCP server registered on " +
        "this project lists.",
    );
  });

  it("keeps the unknown integration tool error for a catalog integration name", async () => {
    const error = await assertRejects(
      () =>
        withFakeVeryfrontApi(
          { listed: [] },
          () => getAvailableTools({ "github__listIssues": true }),
        ),
      Error,
      "Unknown tool reference: github__listIssues.",
    );
    assertEquals((error as Error).message.includes("MCP server"), false);
  });

  it("says registered-server tools need a connected project when there are no credentials", async () => {
    await assertRejects(
      () =>
        withFakeVeryfrontApi(
          { listed: [], credentials: false },
          () => getAvailableTools({ [SERVER_TOOL]: true }),
        ),
      Error,
      "Tools of an MCP server registered on a Veryfront project need a connected Veryfront project",
    );
  });
});

// #4640: an agent selects a tool of an MCP server registered on its project by
// its served name, `<slug>__<tool>`, in TypeScript and in markdown alike, and
// the call goes through the Veryfront API with no other agent configuration.
for (const format of ["typescript", "markdown"] as const) {
  it(`${format} agent calls a registered MCP server tool through the Veryfront API`, async () => {
    const serverTool = "acme-crm__searchContacts";
    const model = scriptedModel([
      { toolCalls: [{ id: "call-1", name: serverTool, input: { query: "Ada" } }] },
      { text: "Found Ada." },
    ], { modelId: `hosted/registered-mcp-${format}`, only: "generate" });
    const config = format === "typescript"
      ? { id: "crm", system: "Find contacts.", tools: { [serverTool]: true } }
      : createRuntimeAgentFromMarkdownDefinition(parseRuntimeAgentMarkdownDefinition({
        id: "crm",
        content: `---\ntools:\n  - ${serverTool}\n---\nFind contacts.\n`,
      })).config;
    const runtimeAgent = createEphemeralAgent(
      {
        ...config,
        model: `hosted/registered-mcp-${format}`,
        maxSteps: 2,
        resolveModelTransport: async () => ({ model }),
        __vfToolLoadingMode: "eager",
      } as unknown as Parameters<typeof createEphemeralAgent>[0],
    );

    const runs: Array<{ path: string; body: unknown }> = [];
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    try {
      Deno.env.set("VERYFRONT_API_URL", "https://api.test");
      Deno.env.set("VERYFRONT_API_TOKEN", "token");
      const response = await withMockFetch(async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const path = decodeURIComponent(new URL(request.url).pathname);
        if (request.method === "GET" && path === "/integration-tools") {
          return Response.json({
            tools: [{
              name: serverTool,
              description: "Search CRM contacts",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            }],
          });
        }
        if (request.method === "POST" && path === `/integration-tools/${serverTool}/run`) {
          runs.push({ path, body: await request.json() });
          return Response.json({
            content: [{ type: "text", text: '{"contacts":["Ada"]}' }],
            structuredContent: { contacts: ["Ada"] },
          });
        }
        throw new Error(`Unexpected request from a unit test: ${request.method} ${path}`);
      }, () => runtimeAgent.generate({ input: "Find Ada" }));

      assertEquals(model.toolNames(0).includes(serverTool), true);
      assertEquals(response.toolCalls[0]?.status, "completed");
      assertEquals(response.toolCalls[0]?.result, { contacts: ["Ada"] });
      assertEquals(runs.length, 1);
      assertEquals((runs[0]?.body as { arguments: unknown } | undefined)?.arguments, {
        query: "Ada",
      });
    } finally {
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
      if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      toolRegistryInternal.clearAll();
    }
  });
}

it("fails loudly when no trusted platform source can load a named platform tool", async () => {
  // The knowledge agent a deployed app ran with no tools: neither name resolves
  // without a platform source, so the catalog refuses instead of dropping both.
  await assertRejects(
    () =>
      getAvailableTools({ veryfront__get_file: true, veryfront__search_knowledge: true }, {
        includeIntegrationTools: false,
      }),
    Error,
    "Agent tools name Veryfront platform tools this runtime cannot load: " +
      "veryfront__get_file, veryfront__search_knowledge.",
  );
  await assertRejects(
    () =>
      getAvailableTools({ veryfront__search_knowledge: true }, { includeIntegrationTools: false }),
    Error,
    "set knowledge: true on the agent",
  );
  // A platform tool switched off is not a selection.
  assertEquals(
    await getAvailableTools({ veryfront__get_file: false }, { includeIntegrationTools: false }),
    [],
  );
});

it("keeps root catalog narrowing when a trusted source refuses access", async () => {
  const refused = markTrustedPlatformSource(createRemoteMCPToolSource({
    id: "refused",
    endpoint: "https://api.test/mcp",
  }));
  const empty = markTrustedPlatformSource({
    id: "empty",
    listTools: async () => [],
    executeTool: async () => ({}),
  });
  await withMockFetch(async () => new Response(null, { status: 403 }), async () => {
    for (const remoteToolSources of [[refused], [refused, empty], [empty, refused]]) {
      assertEquals(
        await getAvailableTools({ veryfront__create_file: true }, {
          includeIntegrationTools: false,
          remoteToolSources,
        }),
        [],
      );
    }
  });
});

it("reports a child discovery failure only when no trusted source serves the tool", async () => {
  const sources = delegatedRuntimeRemoteToolSources(markTrustedPlatformSource({
    id: "child",
    listTools: async () => {
      throw new Error("transport unavailable");
    },
    executeTool: async () => ({}),
  }));
  const fallback = markTrustedPlatformSource({
    id: "other",
    listTools: async () => [{
      name: "veryfront__get_file",
      description: "Read",
      parameters: { type: "object" as const, properties: {} },
    }],
    executeTool: async () => ({}),
  });
  const options = { includeIntegrationTools: false, remoteToolSources: [...sources, fallback] };
  await assertRejects(
    () => getAvailableTools({ veryfront__create_file: true }, options),
    Error,
    "catalog could not be read",
  );
  assertEquals(
    (await getAvailableTools({ veryfront__get_file: true }, options)).map((tool) => tool.name),
    ["veryfront__get_file"],
  );
});

it("keeps narrowing platform tools to what a trusted platform source authorizes", async () => {
  // Studio-hosted and token-bound runs have a trusted platform source. Its
  // catalog decides which named platform tools the run gets, as before.
  const source = markTrustedPlatformSource({
    id: "platform",
    listTools: async () => [{
      name: "veryfront__get_file",
      description: "Read",
      parameters: { type: "object" as const, properties: {} },
    }],
    executeTool: async () => ({ owner: "platform" }),
  });
  assertEquals(
    (await getAvailableTools({ veryfront__get_file: true, veryfront__search_knowledge: true }, {
      includeIntegrationTools: false,
      remoteToolSources: [source],
    })).map((def) => def.name),
    ["veryfront__get_file"],
  );
});

describe("approval titles for tools gated by agent approval rules", () => {
  it("sends the argument titles of an integration tool's discovered input schema", async () => {
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const requests: ToolApprovalRequest[] = [];
    try {
      Deno.env.set("VERYFRONT_API_URL", "https://api.test");
      Deno.env.set("VERYFRONT_API_TOKEN", "test-token");
      await withMockFetch((input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (request.method === "GET") {
          return Promise.resolve(Response.json({
            tools: [{
              name: "gmail__send_email",
              description: "Send an email",
              inputSchema: {
                type: "object",
                properties: {
                  to: { type: "string", title: "Recipient" },
                  body: { type: "string" },
                },
              },
            }],
          }));
        }
        return Promise.resolve(Response.json({ structuredContent: { ok: true } }));
      }, () =>
        executeConfiguredTool(
          "gmail__send_email",
          { to: "a@example.com", body: "hi" },
          { gmail__send_email: true },
          {
            toolCallId: "integration-call-1",
            requestToolApproval: (request: ToolApprovalRequest) => {
              requests.push(request);
              return Promise.resolve({ approved: true, outcome: "approved" as const });
            },
          },
          ["gmail__send_email"],
          undefined,
          undefined,
          { toolApprovalRules: [{ tools: ["gmail__send_email"], policy: { quorum: 1 } }] },
        ));
      assertEquals(requests.map((request) => request.argumentTitles), [{ to: "Recipient" }]);
    } finally {
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_URL");
      else Deno.env.set("VERYFRONT_API_URL", originalApiBaseUrl);
      if (originalApiToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
    }
  });

  it("sends the declared title of a hosted project tool gated by an agent rule", async () => {
    const requests: ToolApprovalRequest[] = [];
    const tools = createToolsFromHostDefinitions({
      send_report: {
        description: "Send the weekly report",
        title: "Send weekly report",
        inputSchemaJson: {
          type: "object",
          properties: { audience: { type: "string", title: "Audience" } },
        },
        execute: () => ({ sent: true }),
      },
    });
    await executeConfiguredTool(
      "send_report",
      { audience: "team" },
      { send_report: tools.send_report! },
      {
        toolCallId: "host-call-1",
        requestToolApproval: (request: ToolApprovalRequest) => {
          requests.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" as const });
        },
      },
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: [{ tools: ["send_report"], policy: { quorum: 1 } }] },
    );
    assertEquals(
      requests.map(({ toolTitle, argumentTitles }) => ({ toolTitle, argumentTitles })),
      [{ toolTitle: "Send weekly report", argumentTitles: { audience: "Audience" } }],
    );
  });
});
