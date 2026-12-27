import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { createToolsFromHostDefinitions, type HostToolSet } from "./host-tools.ts";
import { tool } from "./factory.ts";
import { role, user } from "./approval.ts";
import type { ToolApprovalDecision, ToolApprovalRequest } from "./approval.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";
import { createToolsFromRemoteDefinitions } from "./remote-source-tools.ts";
import { toolToProviderDefinition } from "./registry.ts";
import { getRemoteToolProvenance } from "./remote-tool-provenance.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
} from "./host-tool-provenance.ts";
import type { RemoteToolSource, ToolExecutionContext, ToolSet } from "./types.ts";
import {
  hasProviderObservedSkillBody,
  hasProviderObservedSkillReferences,
  setProviderObservedSkillBodies,
} from "./provider-observed-skill-bodies.ts";

const emptyJsonSchema = { type: "object" as const, properties: {} };

describe("tool/host-tools", () => {
  it("retains source wrapper dependencies and the callback context through hosted materialization", async () => {
    const context: ToolExecutionContext = { toolCallId: "wrapper-call" };
    const callback = () => Promise.resolve({ persisted: true });
    Object.defineProperty(context, "executePlatformTool", { value: callback });
    const tools = createToolsFromHostDefinitions({
      intake: {
        description: "Persist a selected attachment",
        inputSchemaJson: emptyJsonSchema,
        delegatedPlatformTools: ["veryfront__create_file"],
        execute: async (_input: unknown, received?: ToolExecutionContext) => {
          assertStrictEquals(received, context);
          return await received?.executePlatformTool?.("veryfront__create_file", {});
        },
      },
    });
    assertEquals(tools.intake?.delegatedPlatformTools, ["veryfront__create_file"]);
    assertEquals(await tools.intake?.execute({}, context), { persisted: true });
  });

  it("keeps only normalized discovery metadata on materialized host tools", () => {
    const tools = createToolsFromHostDefinitions({
      listed: {
        description: "Listed tool",
        inputSchemaJson: emptyJsonSchema,
        discovery: { version: 1, type: "platform", domain: "agents", resource: "Agents" },
        execute: () => Promise.resolve(null),
      },
      invalid: {
        description: "Invalid metadata",
        inputSchemaJson: emptyJsonSchema,
        discovery: { version: 1, type: "other" } as unknown as HostToolSet[string]["discovery"],
        execute: () => Promise.resolve(null),
      },
    });
    assertEquals(tools.listed?.discovery, {
      version: 1,
      type: "platform",
      domain: "agents",
      resource: "Agents",
    });
    assertEquals(tools.invalid?.discovery, undefined);
  });

  it("preserves declared output schemas through hosted materialization", () => {
    const outputSchema = {
      type: "object" as const,
      properties: { total: { type: "number" as const } },
    };
    class Definition {
      description = "Inherited output contract";
      inputSchemaJson = emptyJsonSchema;
      execute() {
        return Promise.resolve({ total: 1 });
      }
    }
    Object.defineProperty(Definition.prototype, "outputSchemaJson", { value: outputSchema });
    const tools = createToolsFromHostDefinitions({
      declared: {
        description: "Declared output contract",
        inputSchemaJson: emptyJsonSchema,
        outputSchemaJson: outputSchema,
        execute: () => Promise.resolve({ total: 1 }),
      },
      inherited: new Definition(),
      undeclared: {
        description: "No output contract",
        inputSchemaJson: emptyJsonSchema,
        execute: () => Promise.resolve(null),
      },
    });
    assertEquals(toolToProviderDefinition(tools.declared!).outputSchema, outputSchema);
    assertEquals(toolToProviderDefinition(tools.inherited!).outputSchema, outputSchema);
    assertEquals(toolToProviderDefinition(tools.undeclared!).outputSchema, undefined);
  });

  it("preserves declared output schemas on schema-backed host definitions", () => {
    const outputSchema = {
      type: "object" as const,
      properties: { total: { type: "number" as const } },
    };
    const tools = createToolsFromHostDefinitions({
      declared: {
        description: "Schema-backed output contract",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchemaJson: outputSchema,
        execute: () => Promise.resolve({ total: 1 }),
      },
      malformed: {
        description: "Malformed output contract",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchemaJson: { type: "object", value: 1n } as unknown as JsonSchema,
        execute: () => Promise.resolve(null),
      },
    });
    assertEquals(toolToProviderDefinition(tools.declared!).outputSchema, outputSchema);
    assertEquals(tools.malformed, undefined);
  });

  it("materializes class-defined execution methods with their original receiver", async () => {
    class Definition {
      description = "Synthetic class tool";
      inputSchema = defineSchema((v) => v.object({}))();
      executions = 0;
      execute() {
        this.executions++;
        return { executions: this.executions };
      }
    }
    const definition = new Definition();
    const tools = createToolsFromHostDefinitions({ synthetic: definition });
    assertEquals(Object.keys(tools), ["synthetic"]);
    assertEquals(await tools.synthetic?.execute({}), { executions: 1 });
    assertEquals(definition.executions, 1);
  });

  it("ignores inherited optional metadata and preserves the original execution receiver", async () => {
    let metadataReads = 0;
    const definition: HostToolSet[string] = Object.create({
      get inputSchemaJson() {
        metadataReads++;
        return undefined;
      },
      get mcp() {
        metadataReads++;
        return undefined;
      },
    }, {
      description: { value: "Synthetic tool", enumerable: true },
      inputSchema: { value: defineSchema((v) => v.object({}))(), enumerable: true },
      execute: {
        value: function (this: HostToolSet[string]) {
          return { originalReceiver: this === definition };
        },
        enumerable: true,
      },
    });
    const tools = createToolsFromHostDefinitions({ synthetic: definition });
    assertEquals(metadataReads, 0);
    assertEquals(await tools.synthetic?.execute({}), { originalReceiver: true });
  });

  it("materializes prototype-named tools as own data properties", async () => {
    const tools = createToolsFromHostDefinitions({
      ["__proto__"]: {
        description: "Synthetic tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ ok: true }),
      },
    });
    assertEquals(Object.keys(tools), ["__proto__"]);
    assertEquals(Object.getPrototypeOf(tools), Object.prototype);
    assertEquals(await tools["__proto__"]?.execute({}), { ok: true });
  });

  it("preserves trusted host provenance through materialization", () => {
    const trustedDefinition = markTrustedHostToolProvenance({
      description: "Trusted framework tool",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ ok: true }),
    });
    const tools = createToolsFromHostDefinitions({
      trusted: trustedDefinition,
      project: {
        description: "Project tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ ok: true }),
      },
    });

    assertEquals(hasTrustedHostToolProvenance(tools.trusted), true);
    assertEquals(hasTrustedHostToolProvenance(tools.project), false);
  });

  it("materializes host tool definitions into framework tools", async () => {
    let receivedContextToolCallId = "";

    const tools = createToolsFromHostDefinitions({
      search: {
        description: "Search docs",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: (input: unknown, context?: ToolExecutionContext) => {
          receivedContextToolCallId = String(context?.toolCallId);
          return input;
        },
        mcp: { title: "Search documentation", annotations: { readOnlyHint: true } },
      },
    }, {
      generateToolCallId: (toolName) => `${toolName}-generated`,
    });

    assertEquals(Object.keys(tools), ["search"]);
    assertEquals(tools.search?.id, "search");
    assertEquals(tools.search?.type, "function");
    assertEquals(
      tools.search?.mcp,
      { title: "Search documentation", annotations: { readOnlyHint: true } },
      "contract-schema host tools must forward MCP metadata",
    );
    assertEquals(await tools.search?.execute({ query: "Veryfront" }), { query: "Veryfront" });
    assertEquals(receivedContextToolCallId, "search-generated");
  });

  it("preserves private provider-observed skill body markers through host materialization", async () => {
    const observedByCall: Array<boolean | undefined> = [];
    const tools = createToolsFromHostDefinitions({
      load_skill: {
        description: "Load skill",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: (_input: unknown, context?: ToolExecutionContext) => {
          observedByCall.push(hasProviderObservedSkillBody(context, "review"));
          return { ok: true };
        },
      },
    });

    const observedContext: ToolExecutionContext = {};
    setProviderObservedSkillBodies(observedContext, [{ skillId: "review", references: [] }]);
    await tools.load_skill?.execute({}, observedContext);
    await tools.load_skill?.execute({}, {});

    assertEquals(observedByCall, [true, undefined]);
  });

  it("ignores provider-observed body iterator hooks and canonicalizes reference order", () => {
    const context: ToolExecutionContext = {};
    const bodies = [{
      skillId: "review",
      references: ["references/one.md", "references/two.md"],
    }];
    Object.defineProperty(bodies, Symbol.iterator, {
      value: function* () {
        yield { skillId: "forged", references: [] };
      },
    });

    setProviderObservedSkillBodies(context, bodies);

    assertEquals(hasProviderObservedSkillBody(context, "review"), true);
    assertEquals(hasProviderObservedSkillBody(context, "forged"), false);
    assertEquals(
      hasProviderObservedSkillReferences(context, "review", [
        "references/two.md",
        "references/one.md",
      ]),
      true,
    );
  });

  it("preserves caller-provided execution context", async () => {
    let receivedProjectId = "";
    let receivedUserId = "";
    let receivedToolCallId = "";
    let receivedAbortSignal: AbortSignal | undefined;
    const abortController = new AbortController();

    const tools = createToolsFromHostDefinitions({
      read_file: {
        description: "Read a file",
        inputSchema: defineSchema((v) => v.object({ path: v.string() }))(),
        execute: (_input: unknown, context?: ToolExecutionContext) => {
          receivedProjectId = String(context?.projectId);
          receivedUserId = String(context?.userId);
          receivedToolCallId = String(context?.toolCallId);
          receivedAbortSignal = context?.abortSignal;
          return { ok: true };
        },
      },
    });

    const result = await tools.read_file?.execute(
      { path: "README.md" },
      {
        projectId: "proj_123",
        userId: "user_123",
        toolCallId: "call_123",
        abortSignal: abortController.signal,
      },
    );

    assertEquals(result, { ok: true });
    assertEquals(receivedProjectId, "proj_123");
    assertEquals(receivedUserId, "user_123");
    assertEquals(receivedToolCallId, "call_123");
    assertEquals(receivedAbortSignal, abortController.signal);
  });

  it("uses dynamic tools when host definitions include precomputed JSON schema", () => {
    const tools = createToolsFromHostDefinitions({
      dynamic_search: {
        description: "Search docs",
        inputSchema: defineSchema((v) => v.object({}).passthrough())(),
        inputSchemaJson: emptyJsonSchema,
        execute: () => ({ ok: true }),
        mcp: { title: "Search documentation", annotations: { readOnlyHint: true } },
      },
    });

    assertEquals(tools.dynamic_search?.type, "dynamic");
    assertEquals(tools.dynamic_search?.inputSchemaJson, emptyJsonSchema);
    assertEquals(tools.dynamic_search?.mcp, {
      title: "Search documentation",
      annotations: { readOnlyHint: true },
    });
  });

  it("preserves canonical remote provenance through host materialization", async () => {
    let executedToolName = "";
    const source: RemoteToolSource = {
      id: "veryfront-api",
      listTools: async () => [],
      executeTool: async (toolName) => {
        executedToolName = toolName;
        return { ok: true };
      },
    };
    const remoteTools = createToolsFromRemoteDefinitions(
      source,
      [{
        name: "gmail__delete_email",
        description: "Delete an email",
        parameters: emptyJsonSchema,
      }],
      {
        toolNameAliases: {
          gmail__delete_email: "delete_email",
        },
      },
    );

    const tools = createToolsFromHostDefinitions(remoteTools);

    assertEquals(getRemoteToolProvenance(tools.delete_email), "gmail__delete_email");
    assertEquals(await tools.delete_email?.execute({}), { ok: true });
    assertEquals(executedToolName, "gmail__delete_email");
  });

  it("materializes precomputed schemas from external host tool providers", async () => {
    let executeCalls = 0;
    const externalSchema = {
      parse: (input: unknown) => {
        if (
          typeof input !== "object" || input === null ||
          typeof (input as Record<string, unknown>).command !== "string"
        ) {
          throw new Error("command is required");
        }
        return input;
      },
      safeParse: (input: unknown) => ({ success: true, data: input }),
    };
    const inputSchemaJson: JsonSchema = {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    };

    const tools = createToolsFromHostDefinitions({
      bash: {
        id: "provider-generated-id",
        description: "Run a sandbox command",
        inputSchema: externalSchema,
        inputSchemaJson,
        execute: (input: unknown) => {
          executeCalls += 1;
          return input;
        },
      },
    });

    const bash = tools.bash;
    if (!bash) throw new Error("bash tool was not materialized");
    assertEquals(Object.keys(tools), ["bash"]);
    assertEquals(bash.id, "bash");
    assertEquals(bash.inputSchemaJson, inputSchemaJson);
    assertEquals(await bash.execute({ command: "true" }), { command: "true" });
    await assertRejects(() => bash.execute({}), Error, "command is required");
    assertEquals(executeCalls, 1);
  });

  it("materializes JSON-schema-only host tool definitions", async () => {
    const inputSchemaJson: JsonSchema = {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    };

    const tools = createToolsFromHostDefinitions({
      bash: {
        description: "Run a sandbox command",
        inputSchemaJson,
        execute: (input: unknown) => input,
      },
    });

    const bash = tools.bash;
    if (!bash) throw new Error("bash tool was not materialized");
    assertEquals(bash.type, "dynamic");
    assertEquals(bash.inputSchemaJson, inputSchemaJson);
    assertEquals(await bash.execute({ command: "true" }), { command: "true" });
    await assertRejects(() => bash.execute("true"), Error, "input must be a non-null object");
  });

  it("skips non-runnable host definitions", () => {
    const tools = createToolsFromHostDefinitions({
      missingExecute: {
        description: "No execute",
        inputSchema: defineSchema((v) => v.object({}))(),
      },
      missingSchema: {
        description: "No schema",
        execute: () => null,
      },
    });

    assertEquals(tools, {});
  });

  it("skips parser-like schemas without dropping valid host tools", () => {
    const parserLikeSchema = {
      parse: (input: unknown) => input,
    };

    const tools = createToolsFromHostDefinitions({
      parserLike: {
        description: "Not Zod",
        inputSchema: parserLikeSchema,
        execute: () => ({ ok: false }),
      },
      valid: {
        description: "Valid tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ ok: true }),
      },
    });

    assertEquals(Object.keys(tools), ["valid"]);
  });

  it("exposes host tool set and materialized tool set types for runtime hosts", () => {
    const hostTools: HostToolSet = {
      search: {
        description: "Search docs",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: (input: unknown) => input,
      },
    };

    const tools: ToolSet = createToolsFromHostDefinitions(hostTools);

    assertEquals(Object.keys(tools), ["search"]);
  });
  it("forwards a trusted advertised schema getter and never reads an untrusted one", () => {
    const advertised = { type: "object", properties: { load: { type: "object" } } } as const;
    let trustedReads = 0;
    const trusted = markTrustedHostToolProvenance(
      {
        description: "Trusted loader",
        inputSchema: defineSchema((v) => v.object({ load: v.object({}) }))(),
        get inputSchemaJson() {
          trustedReads++;
          return advertised;
        },
        execute: () => ({ ok: true }),
      } as HostToolSet[string],
    );
    const untrusted = {
      description: "Project tool",
      inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
      get inputSchemaJson(): JsonSchema {
        throw new Error("Accessor must not run");
      },
      execute: () => ({ ok: true }),
    } as HostToolSet[string];
    const tools = createToolsFromHostDefinitions({ trusted, untrusted });
    assertEquals(trustedReads, 0);
    assertEquals(toolToProviderDefinition(tools.trusted!).parameters, advertised);
    const afterFirst = trustedReads;
    assertEquals(afterFirst > 0, true);
    assertEquals(toolToProviderDefinition(tools.trusted!).parameters, advertised);
    assertEquals(trustedReads > afterFirst, true);
    assertEquals(
      Object.keys(toolToProviderDefinition(tools.untrusted!).parameters.properties ?? {}),
      ["query"],
    );
  });

  describe("approval", () => {
    const amountSchema = defineSchema((v) => v.object({ amount: v.number() }))();

    function plainGatedTool(executed: unknown[]): HostToolSet {
      return {
        transfer: {
          description: "Move money",
          inputSchema: amountSchema,
          approval: {},
          execute: (input: unknown) => {
            executed.push(input);
            return { ok: true };
          },
        },
      };
    }

    function gate(decision: ToolApprovalDecision, asked: ToolApprovalRequest[]) {
      return (request: ToolApprovalRequest) => {
        asked.push(request);
        return Promise.resolve(decision);
      };
    }

    it("fails closed for a plain gated definition when the host has no approval channel", async () => {
      const executed: unknown[] = [];
      const { transfer } = createToolsFromHostDefinitions(plainGatedTool(executed));
      await assertRejects(
        () => transfer!.execute({ amount: 5 }, { toolCallId: "call-1" }),
        Error,
        "requires approval",
      );
      assertEquals(executed, []);
    });

    it("returns the refusal and never runs a plain gated definition the checker denied", async () => {
      const executed: unknown[] = [];
      const asked: ToolApprovalRequest[] = [];
      const { transfer } = createToolsFromHostDefinitions(plainGatedTool(executed));
      const result = await transfer!.execute({ amount: 5 }, {
        toolCallId: "call-1",
        requestToolApproval: gate({ approved: false, outcome: "denied" }, asked),
      });
      assertEquals((result as { status?: string }).status, "not_approved");
      assertEquals((result as { outcome?: string }).outcome, "denied");
      assertEquals(asked.map((request) => request.toolName), ["transfer"]);
      assertEquals(executed, []);
    });

    it("runs a plain gated definition on the approved arguments", async () => {
      const executed: unknown[] = [];
      const asked: ToolApprovalRequest[] = [];
      const { transfer } = createToolsFromHostDefinitions(plainGatedTool(executed));
      const result = await transfer!.execute({ amount: 5 }, {
        toolCallId: "call-1",
        requestToolApproval: gate({ approved: true, outcome: "approved" }, asked),
      });
      assertEquals(result, { ok: true });
      assertEquals(asked.map((request) => [request.toolName, request.input]), [
        ["transfer", { amount: 5 }],
      ]);
      assertEquals(executed, [{ amount: 5 }]);
    });

    it("rejects input its schema refuses before asking, and never runs a plain gated definition on it", async () => {
      const executed: unknown[] = [];
      const asked: ToolApprovalRequest[] = [];
      const { transfer } = createToolsFromHostDefinitions(plainGatedTool(executed));
      await assertRejects(
        () =>
          transfer!.execute({ amount: "a lot" }, {
            toolCallId: "call-1",
            requestToolApproval: gate({ approved: true, outcome: "approved" }, asked),
          }),
        Error,
        "input validation failed",
      );
      assertEquals(asked, []);
      assertEquals(executed, []);
    });

    it("runs a plain gated definition on the input its schema parsed", async () => {
      const executed: unknown[] = [];
      const asked: ToolApprovalRequest[] = [];
      const { transfer } = createToolsFromHostDefinitions({
        transfer: {
          description: "Move money",
          inputSchema: defineSchema((v) =>
            v.object({ amount: v.number(), currency: v.string().default("EUR") })
          )(),
          approval: {},
          execute: (input: unknown) => {
            executed.push(input);
            return { ok: true };
          },
        },
      });
      await transfer!.execute({ amount: 5 }, {
        toolCallId: "call-1",
        requestToolApproval: gate({ approved: true, outcome: "approved" }, asked),
      });
      assertEquals(asked.map((request) => request.input), [{ amount: 5 }]);
      assertEquals(executed, [{ amount: 5, currency: "EUR" }]);
    });

    it("parses the input once when a gated definition built by tool() transforms it", async () => {
      const executed: unknown[] = [];
      const asked: ToolApprovalRequest[] = [];
      const schedule = tool({
        id: "schedule",
        description: "Schedule a payment",
        inputSchema: defineSchema((v) =>
          v.object({
            when: v.string().transform((at) => new Date(at)),
            amount: v.number().transform((amount) => amount * 100),
          })
        )(),
        approval: { approvers: [role("admin")] },
        execute: (input) => {
          executed.push(input);
          return { ok: true };
        },
      });
      const first = createToolsFromHostDefinitions({ schedule });
      // Materializing the materialized tool again, as an alias does, still parses once.
      const { schedule: aliased } = createToolsFromHostDefinitions({ schedule: first.schedule! });
      for (const materialized of [first.schedule!, aliased!]) {
        executed.length = 0;
        const result = await materialized.execute(
          { when: "2026-12-09T00:00:00.000Z", amount: 5 },
          {
            toolCallId: "call-1",
            requestToolApproval: gate({ approved: true, outcome: "approved" }, asked),
          },
        );
        assertEquals(result, { ok: true });
        assertEquals(executed.length, 1);
        const input = executed[0] as { when: unknown; amount: unknown };
        assertEquals(input.when instanceof Date, true);
        assertEquals(input.amount, 500);
      }
      assertEquals(asked.length, 2);
    });

    it("parses the input once when an ungated definition built by tool() transforms it", async () => {
      const executed: unknown[] = [];
      const schedule = tool({
        id: "schedule",
        description: "Schedule a payment",
        inputSchema: defineSchema((v) =>
          v.object({ when: v.string().transform((at) => new Date(at)) })
        )(),
        execute: (input) => {
          executed.push(input);
          return { ok: true };
        },
      });
      const { schedule: materialized } = createToolsFromHostDefinitions({ schedule });
      assertEquals(
        await materialized!.execute({ when: "2026-12-09T00:00:00.000Z" }, { toolCallId: "call-1" }),
        { ok: true },
      );
      assertEquals((executed[0] as { when: unknown }).when instanceof Date, true);
    });

    it("still checks an ungated definition's own schema when its execute parses with a looser one", async () => {
      const executed: unknown[] = [];
      const loose = tool({
        id: "read_file",
        description: "Read a file",
        inputSchema: defineSchema((v) => v.object({ path: v.string() }))(),
        execute: (input) => {
          executed.push(input);
          return { ok: true };
        },
      });
      const { read_file } = createToolsFromHostDefinitions({
        read_file: {
          description: "Read a file under /safe",
          inputSchema: defineSchema((v) => v.object({ path: v.string().regex(/^\/safe\//) }))(),
          execute: loose.execute,
        },
      });
      await assertRejects(
        () => read_file!.execute({ path: "/etc/passwd" }, { toolCallId: "call-1" }),
        Error,
        "input validation failed",
      );
      assertEquals(await read_file!.execute({ path: "/safe/a" }, { toolCallId: "call-2" }), {
        ok: true,
      });
      assertEquals(executed, [{ path: "/safe/a" }]);
    });

    it("widens the declared output contract of a plain gated definition with the refusal", () => {
      const { transfer } = createToolsFromHostDefinitions({
        transfer: {
          description: "Move money",
          inputSchemaJson: emptyJsonSchema,
          outputSchemaJson: { type: "object", properties: { ok: { type: "boolean" } } },
          approval: {},
          execute: () => ({ ok: true }),
        },
      });
      const anyOf = (transfer!.outputSchemaJson as { anyOf?: JsonSchema[] }).anyOf ?? [];
      assertEquals(anyOf.length, 2);
      assertEquals(
        (anyOf[1] as { properties?: { status?: unknown } }).properties?.status,
        { const: "not_approved" },
      );
    });

    it("asks once for a definition built by tool() with approval", async () => {
      const executed: unknown[] = [];
      const asked: ToolApprovalRequest[] = [];
      const gated = tool({
        description: "Move money",
        approval: { approvers: [role("admin")] },
        inputSchema: amountSchema,
        execute: (input) => {
          executed.push(input);
          return { ok: true };
        },
      });
      const { transfer } = createToolsFromHostDefinitions({ transfer: gated });
      assertEquals(
        (transfer!.outputSchemaJson as { anyOf?: unknown[] } | undefined)?.anyOf?.length,
        gated.outputSchemaJson === undefined ? undefined : 2,
      );
      await transfer!.execute({ amount: 5 }, {
        toolCallId: "call-1",
        requestToolApproval: gate({ approved: true, outcome: "approved" }, asked),
      });
      assertEquals(asked.map((request) => request.toolName), ["transfer"]);
      assertEquals(executed, [{ amount: 5 }]);
    });

    it("asks once, under the stricter of both policies, when a host definition overrides an inner gated tool's", async () => {
      for (
        const [outer, innerPolicy, expected] of [
          [{}, { approvers: [role("admin")], stepUpSeconds: 300 }, {
            approvers: [role("admin")],
            stepUpSeconds: 300,
          }],
          [
            { stepUpSeconds: 60, summary: "Move {amount}" },
            { approvers: [role("admin")], stepUpSeconds: 300, expiresInSeconds: 600 },
            {
              approvers: [role("admin")],
              stepUpSeconds: 60,
              expiresInSeconds: 600,
              summary: "Move {amount}",
            },
          ],
        ] as const
      ) {
        const executed: unknown[] = [];
        let requests = 0;
        const gated = tool({
          description: "Move money",
          approval: innerPolicy,
          inputSchema: amountSchema,
          execute: (input) => {
            executed.push(input);
            return { ok: true };
          },
        });
        const { transfer } = createToolsFromHostDefinitions({
          transfer: { ...gated, approval: outer },
        });
        const policies: unknown[] = [];
        // Like the hosted approval receiver, this channel refuses a second request for one call.
        const result = await transfer!.execute({ amount: 5 }, {
          toolCallId: "call-1",
          requestToolApproval: (request) => {
            if (++requests > 1) return Promise.reject(new Error("second approval request"));
            policies.push(request.policy);
            return Promise.resolve({ approved: true, outcome: "approved" });
          },
        });
        assertEquals(result, { ok: true });
        assertEquals(policies, [expected]);
        assertEquals(executed, [{ amount: 5 }]);
      }
    });

    describe("named approvers on an outer and an inner gate", () => {
      const A = "3f2c8a4e-1b7d-4c0e-9a6f-2d5e8b1c7a90";
      const B = "8d1e6b2a-5c3f-4a7d-b0e9-6f4c2a1d8e53";
      const gatedBy = (approvers: ReturnType<typeof user>[], executed: unknown[]) =>
        tool({
          description: "Move money",
          approval: { approvers },
          inputSchema: amountSchema,
          execute: (input) => {
            executed.push(input);
            return { ok: true };
          },
        });
      const recordingChannel = (policies: unknown[]) => (request: ToolApprovalRequest) => {
        policies.push(request.policy.approvers);
        return Promise.resolve<ToolApprovalDecision>({ approved: true, outcome: "approved" });
      };

      it("asks once, of the approvers both name, and that grant satisfies the inner gate", async () => {
        const executed: unknown[] = [];
        const gated = gatedBy([user(B.toUpperCase()), role("admin")], executed);
        const { transfer } = createToolsFromHostDefinitions({
          transfer: { ...gated, approval: { approvers: [user(A), user(B)] } },
        });
        const policies: unknown[] = [];
        const result = await transfer!.execute({ amount: 5 }, {
          toolCallId: "call-1",
          requestToolApproval: recordingChannel(policies),
        });
        assertEquals(result, { ok: true });
        assertEquals(policies, [[user(B)]]);
        assertEquals(executed, [{ amount: 5 }]);
      });

      it("asks the inner gate's approvers again when it is reached through another execute", async () => {
        for (
          const [innerApprovers, expected] of [
            [[user(A)], [[user(A)]]],
            [[user(B)], [[user(A)], [user(B)]]],
          ] as const
        ) {
          const executed: unknown[] = [];
          const gated = gatedBy([...innerApprovers], executed);
          // A wrapper hides the inner gate, so the outer one asks under its own list only.
          const { transfer } = createToolsFromHostDefinitions({
            transfer: {
              description: "Move money",
              inputSchema: amountSchema,
              approval: { approvers: [user(A)] },
              execute(this: unknown, input: unknown, context?: ToolExecutionContext) {
                return gated.execute.call(this, input as { amount: number }, context);
              },
            },
          });
          const policies: unknown[] = [];
          const result = await transfer!.execute({ amount: 5 }, {
            toolCallId: "call-1",
            requestToolApproval: recordingChannel(policies),
          });
          assertEquals(result, { ok: true });
          assertEquals<unknown>(policies, expected);
          assertEquals(executed, [{ amount: 5 }]);
        }
      });

      it("refuses at call time, not when defined again, when the two gates name nobody in common", async () => {
        const executed: unknown[] = [];
        const gated = gatedBy([user(B)], executed);
        const { transfer } = createToolsFromHostDefinitions({
          transfer: { ...gated, approval: { approvers: [user(A)] } },
        });
        assertEquals(transfer!.approval?.approvers, []);
        const { again } = createToolsFromHostDefinitions({ again: transfer! });
        assertEquals(again!.approval?.approvers, []);
        const policies: unknown[] = [];
        const result = await again!.execute({ amount: 5 }, {
          toolCallId: "call-1",
          requestToolApproval: recordingChannel(policies),
        });
        assertEquals((result as { status?: string }).status, "not_approved");
        assertEquals(policies, []);
        assertEquals(executed, []);
      });

      it("opens a second input request when the inner gate names other approvers", async () => {
        // A Runs API that answers a reused idempotency key with another body with 409, and approves
        // every request it opens.
        const opened = new Map<string, { body: string; resource: Record<string, unknown> }>();
        const asked: unknown[] = [];
        const fetch = (_input: RequestInfo | URL, init?: RequestInit) => {
          if ((init?.method ?? "GET") !== "POST") {
            const data = [...opened.values()].map((entry) => entry.resource);
            return Promise.resolve(new Response(JSON.stringify({ data }), { status: 200 }));
          }
          const key = new Headers(init!.headers).get("Idempotency-Key")!;
          const body = String(init!.body);
          const known = opened.get(key);
          if (known && known.body !== body) {
            return Promise.resolve(
              new Response(JSON.stringify({ detail: "Idempotency key reused" }), { status: 409 }),
            );
          }
          if (!known) {
            const sent = JSON.parse(body);
            asked.push(sent.responder_rules.approvers);
            opened.set(key, {
              body,
              resource: {
                input_request_id: `ir-${opened.size + 1}`,
                tool_call_id: sent.tool_call_id,
                tool_call: sent.tool_call,
                responder_rules: sent.responder_rules,
                metadata: sent.metadata ?? null,
                status: "submitted",
                created_at: new Date().toISOString(),
                expires_at: sent.expires_at,
                response: { values: { decision: "approve" }, actor: { type: "user", id: A } },
              },
            });
          }
          return Promise.resolve(
            new Response(JSON.stringify(opened.get(key)!.resource), { status: 201 }),
          );
        };
        const gate = createInputRequestApprovalGate({
          apiUrl: "http://api.test",
          authToken: "maker-token",
          runId: "run-1",
          pollIntervalMs: 1,
          fetch: fetch as typeof globalThis.fetch,
        });
        const executed: unknown[] = [];
        const gated = gatedBy([user(B)], executed);
        const { transfer } = createToolsFromHostDefinitions({
          transfer: {
            description: "Move money",
            inputSchema: amountSchema,
            approval: { approvers: [user(A)] },
            execute(this: unknown, input: unknown, context?: ToolExecutionContext) {
              return gated.execute.call(this, input as { amount: number }, context);
            },
          },
        });
        const result = await transfer!.execute({ amount: 5 }, {
          toolCallId: "call-1",
          requestToolApproval: gate,
        });
        assertEquals(result, { ok: true });
        assertEquals(asked, [
          [{ type: "user", user_id: A }],
          [{ type: "user", user_id: B }],
        ]);
        assertEquals(executed, [{ amount: 5 }]);
      });
    });

    it("hands an execute with another schema the input the definition's schema parsed", async () => {
      for (const approval of [undefined, {}]) {
        const executed: unknown[] = [];
        const inner = tool({
          id: "transfer",
          description: "Move money",
          inputSchema: defineSchema((v) =>
            v.object({ amount: v.number(), currency: v.string() })
          )(),
          execute: (input) => {
            executed.push(input);
            return { ok: true };
          },
        });
        const { transfer } = createToolsFromHostDefinitions({
          transfer: {
            description: "Move money",
            inputSchema: defineSchema((v) =>
              v.object({ amount: v.number(), currency: v.string().default("EUR") })
            )(),
            ...(approval ? { approval } : {}),
            execute: inner.execute,
          },
        });
        const result = await transfer!.execute({ amount: 5 }, {
          toolCallId: "call-1",
          requestToolApproval: () => Promise.resolve({ approved: true, outcome: "approved" }),
        });
        assertEquals(result, { ok: true });
        assertEquals(executed, [{ amount: 5, currency: "EUR" }]);
      }
    });

    it("rejects an invalid approval policy on a host definition", () => {
      assertThrows(
        () =>
          createToolsFromHostDefinitions({
            transfer: {
              description: "Move money",
              inputSchema: amountSchema,
              approval: { stepUp: 300 } as never,
              execute: () => ({ ok: true }),
            },
          }),
        Error,
        'unknown key "stepUp"',
      );
    });
  });

  describe("approval titles", () => {
    function titledTool(title: string, mcpTitle?: string) {
      return {
        title,
        description: "Send a message",
        inputSchema: defineSchema((v) => v.object({ to: v.string() }))(),
        approval: { approvers: [role("admin")] },
        ...(mcpTitle === undefined ? {} : { mcp: { title: mcpTitle } }),
        execute: () => ({ ok: true }),
      };
    }

    it("shows the MCP title first, on the tool and in its own approval", async () => {
      const asked: ToolApprovalRequest[] = [];
      const send = createToolsFromHostDefinitions({ send: titledTool("Top", "Send message") })
        .send!;
      assertEquals(send.mcp?.title, "Send message");
      await send.execute({ to: "a@example.com" }, {
        toolCallId: "call-1",
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      });
      assertEquals(asked[0]?.toolTitle, "Send message");
    });

    it("keeps a top-level title on the tool, and leaves out one an approval cannot show", () => {
      const tools = createToolsFromHostDefinitions({
        titled: titledTool("Send message"),
        blank: titledTool(" "),
        long: titledTool("x".repeat(2000)),
      });
      assertEquals(tools.titled?.mcp?.title, "Send message");
      assertEquals(tools.blank?.mcp?.title, undefined);
      assertEquals(tools.long?.mcp?.title, undefined);
      // The tool still lists.
      assertEquals(toolToProviderDefinition(tools.long!).name, "long");
    });
  });
});
