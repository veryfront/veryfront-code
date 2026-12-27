import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import type { AgentMcpToolPolicy } from "./types.ts";
import { withPlatformMcpPolicyAliases } from "./platform-mcp-tool-source.ts";
import {
  createMcpToolPolicyGate,
  mergeMcpToolApproval,
  wrapHostToolSetWithMcpPolicy,
  wrapRemoteToolSourceWithMcpPolicy,
} from "./mcp-tool-policy.ts";
import {
  type HostToolSet,
  list,
  type RemoteToolSource,
  role,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
} from "#veryfront/tool";

const emptyParameters = { type: "object" as const, properties: {} };

function remoteTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    parameters: emptyParameters,
  };
}

function remoteSource(tools: ToolDefinition[], calls: string[] = []): RemoteToolSource {
  return {
    id: "docs",
    listTools: () => Promise.resolve(tools),
    executeTool: (toolName, args, context) => {
      calls.push(`${toolName}:${String(args.value)}:${String(context?.projectId)}`);
      return Promise.resolve({ ok: true, toolName });
    },
  };
}

function remoteSourceWithNonEnumerableId(
  tools: ToolDefinition[],
  calls: string[] = [],
): RemoteToolSource {
  const source = {
    listTools: () => Promise.resolve(tools),
    executeTool: (toolName: string, args: Record<string, unknown>, context) => {
      calls.push(`${toolName}:${String(args.value)}:${String(context?.projectId)}`);
      return Promise.resolve({ ok: true, toolName });
    },
  } as RemoteToolSource;

  Object.defineProperty(source, "id", {
    enumerable: false,
    get: () => "docs",
  });

  return source;
}

function hostToolSet(
  calls: string[] = [],
  execContexts: Array<ToolExecutionContext | undefined> = [],
): HostToolSet {
  return {
    search_docs: {
      description: "Search docs",
      execute: (input: unknown, execOptions?: ToolExecutionContext) => {
        calls.push(`search_docs:${String((input as Record<string, unknown>).value)}`);
        execContexts.push(execOptions);
        return { ok: true, toolName: "search_docs" };
      },
    },
    delete_docs: {
      description: "Delete docs",
      execute: (input: unknown) => {
        calls.push(`delete_docs:${String((input as Record<string, unknown>).value)}`);
        return { ok: true, toolName: "delete_docs" };
      },
    },
    hidden_without_execute: {
      description: "Metadata only",
    },
  };
}

function assertPermissionDenied(error: unknown, detail: string) {
  if (!(error instanceof VeryfrontError)) {
    throw new Error("Expected VeryfrontError");
  }

  assertEquals(error.slug, "permission-denied");
  assertEquals(error.message, detail);
  assertEquals(error.detail, detail);
}

function captureThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }

  throw new Error("Expected function to throw");
}

describe("agent/mcp-tool-policy", () => {
  it("createMcpToolPolicyGate(undefined) allows all names", () => {
    const gate = createMcpToolPolicyGate(undefined);

    assertEquals(gate.allows("search_docs"), true);
    assertEquals(gate.allows("delete_docs"), true);
    assertEquals(gate.filterDefinitions([remoteTool("search_docs"), remoteTool("delete_docs")]), [
      remoteTool("search_docs"),
      remoteTool("delete_docs"),
    ]);
    gate.assertAllowed("delete_docs");
  });

  it("deny wins over allow", () => {
    const gate = createMcpToolPolicyGate({
      allow: ["search_docs", "delete_docs"],
      deny: ["delete_docs"],
    });

    assertEquals(gate.allows("search_docs"), true);
    assertEquals(gate.allows("delete_docs"), false);
    assertEquals(gate.filterDefinitions([remoteTool("search_docs"), remoteTool("delete_docs")]), [
      remoteTool("search_docs"),
    ]);
  });

  it("allow filters definition order without sorting", () => {
    const gate = createMcpToolPolicyGate({
      allow: ["beta", "alpha"],
    });

    assertEquals(
      gate.filterDefinitions([remoteTool("gamma"), remoteTool("alpha"), remoteTool("beta")]).map((
        tool,
      ) => tool.name),
      ["alpha", "beta"],
    );
  });

  it('approval: "never" does not affect allow and deny behavior', () => {
    const gate = createMcpToolPolicyGate({
      allow: ["search_docs"],
      deny: ["delete_docs"],
      approval: "never",
    });

    assertEquals(gate.allows("search_docs"), true);
    assertEquals(gate.allows("delete_docs"), false);
    assertEquals(gate.allows("list_docs"), false);
  });

  it("reads policy mutations after gate creation", () => {
    const policy: AgentMcpToolPolicy = { allow: ["search_docs"], deny: ["delete_docs"] };
    const gate = createMcpToolPolicyGate(policy, {
      deniedDetail: (toolName) => `Denied ${toolName}`,
    });

    assertEquals(gate.allows("search_docs"), true);
    assertEquals(gate.allows("write_docs"), false);

    policy.allow?.push("write_docs");
    policy.deny = ["search_docs"];

    assertEquals(gate.allows("search_docs"), false);
    assertEquals(gate.allows("write_docs"), true);
    assertEquals(
      gate.filterDefinitions([remoteTool("search_docs"), remoteTool("write_docs")]).map((tool) =>
        tool.name
      ),
      ["write_docs"],
    );

    const error = captureThrown(() => gate.assertAllowed("search_docs"));
    assertPermissionDenied(error, "Denied search_docs");
  });

  it("keeps gate callbacks usable when detached from the gate object", () => {
    const gate = createMcpToolPolicyGate({ allow: ["search_docs"] }, {
      deniedDetail: (toolName) => `Detached ${toolName}`,
    });
    const { filterDefinitions, assertAllowed } = gate;

    assertEquals(
      filterDefinitions([remoteTool("search_docs"), remoteTool("delete_docs")]).map((tool) =>
        tool.name
      ),
      ["search_docs"],
    );
    assertAllowed("search_docs");

    const error = captureThrown(() => assertAllowed("delete_docs"));
    assertPermissionDenied(error, "Detached delete_docs");
  });

  it("wrapRemoteToolSourceWithMcpPolicy returns the same source for empty policy", () => {
    const source = remoteSource([remoteTool("search_docs")]);

    assertStrictEquals(wrapRemoteToolSourceWithMcpPolicy(source, undefined), source);
    assertStrictEquals(wrapRemoteToolSourceWithMcpPolicy(source, {}), source);
    assertStrictEquals(wrapRemoteToolSourceWithMcpPolicy(source, { approval: "never" }), source);
  });

  it("wrapped remote listTools filters dynamically", async () => {
    const policy: AgentMcpToolPolicy = { allow: ["search_docs"] };
    const source = remoteSource([remoteTool("search_docs"), remoteTool("delete_docs")]);
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(source, policy);

    assertStrictEquals(wrapped.id, source.id);
    assertEquals((await wrapped.listTools()).map((tool) => tool.name), ["search_docs"]);

    policy.allow = ["delete_docs"];

    assertEquals((await wrapped.listTools()).map((tool) => tool.name), ["delete_docs"]);
  });

  it("expands platform selectors once per listing and checks revocation before dispatch", async () => {
    const allow = ["get_file", "get_skill_source", "delete_file"];
    const deny = ["delete_file"];
    const approval = { tools: ["get_skill_source"] };
    const reads = { allow: 0, deny: 0, approval: 0 };
    const policy = withPlatformMcpPolicyAliases({
      get allow() {
        reads.allow++;
        return allow;
      },
      get deny() {
        reads.deny++;
        return deny;
      },
      get approval() {
        reads.approval++;
        return approval;
      },
      approvalPolicy: { approvers: [role("admin")] },
    });
    const definitions = ["get_file", "read_skill_source", "delete_file", "other"].map((name) => ({
      ...remoteTool(`veryfront__${name}`),
      outputSchema: emptyParameters,
    }));
    const calls: string[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(remoteSource(definitions, calls), policy);
    const list = async () => {
      reads.allow = reads.deny = reads.approval = 0;
      const tools = await wrapped.listTools();
      assertEquals(reads, { allow: 1, deny: 1, approval: 1 });
      return tools.map((tool) => [tool.name, "anyOf" in tool.outputSchema!]);
    };
    assertEquals(await list(), [
      ["veryfront__get_file", false],
      ["veryfront__read_skill_source", true],
    ]);

    deny.push("get_file");
    const error = captureThrown(() => wrapped.executeTool("veryfront__get_file", {}));
    assertPermissionDenied(error, 'Tool "veryfront__get_file" is not allowed for this run');
    assertEquals(calls, []);

    allow.push("other");
    approval.tools[0] = "other";
    assertEquals(await list(), [
      ["veryfront__read_skill_source", false],
      ["veryfront__other", true],
    ]);
  });

  it("wrapped remote source preserves a non-enumerable id", () => {
    const source = remoteSourceWithNonEnumerableId([
      remoteTool("search_docs"),
      remoteTool("delete_docs"),
    ]);
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(source, { deny: ["delete_docs"] }, {
      deniedDetail: (toolName, sourceId) => `Tool ${toolName} denied for ${sourceId}`,
    });

    assertEquals(Object.keys(source).includes("id"), false);
    assertStrictEquals(wrapped.id, "docs");

    const error = captureThrown(() =>
      wrapped.executeTool("delete_docs", { value: "blocked" }, { projectId: "project-1" })
    );
    assertPermissionDenied(error, "Tool delete_docs denied for docs");
  });

  it("wrapped remote executeTool blocks denied names before calling the source", async () => {
    const calls: string[] = [];
    const source = remoteSource([remoteTool("search_docs"), remoteTool("delete_docs")], calls);
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(source, { deny: ["delete_docs"] }, {
      deniedDetail: (toolName, sourceId) => `Tool ${toolName} denied for ${sourceId}`,
    });
    const detail = "Tool delete_docs denied for docs";

    assertStrictEquals(wrapped.id, source.id);
    const error = captureThrown(() =>
      wrapped.executeTool("delete_docs", { value: "blocked" }, { projectId: "project-1" })
    );
    assertPermissionDenied(error, detail);
    assertEquals(calls, []);

    assertEquals(
      await wrapped.executeTool("search_docs", { value: "allowed" }, { projectId: "project-1" }),
      {
        ok: true,
        toolName: "search_docs",
      },
    );
    assertEquals(calls, ["search_docs:allowed:project-1"]);
  });

  it("wrapHostToolSetWithMcpPolicy filters visible Tools and blocks execution after policy mutation", async () => {
    const calls: string[] = [];
    const execContexts: Array<ToolExecutionContext | undefined> = [];
    const abortSignal = new AbortController().signal;
    const policy: AgentMcpToolPolicy = { allow: ["search_docs", "hidden_without_execute"] };
    const wrapped = wrapHostToolSetWithMcpPolicy(hostToolSet(calls, execContexts), policy, {
      deniedDetail: (toolName) => `Host tool ${toolName} denied`,
    });

    assertEquals(Object.keys(wrapped), ["search_docs", "hidden_without_execute"]);
    assertEquals(
      await wrapped.search_docs?.execute?.({ value: "first" }, {
        projectId: "project-1",
        authToken: "token-1",
        abortSignal,
      }),
      {
        ok: true,
        toolName: "search_docs",
      },
    );
    assertEquals(
      execContexts,
      [{ projectId: "project-1", authToken: "token-1", abortSignal }],
      "the policy wrapper must forward the caller's tool execution context unchanged",
    );

    policy.deny = ["search_docs"];

    const error = captureThrown(() => wrapped.search_docs!.execute!({ value: "second" }));
    assertPermissionDenied(error, "Host tool search_docs denied");
    assertEquals(calls, ["search_docs:first"]);
  });

  it("detail builder preserves exact caller-provided denial text", () => {
    const detail = 'Tool "delete_docs" is not allowed for MCP server "docs"';
    const gate = createMcpToolPolicyGate({ deny: ["delete_docs"] }, {
      deniedDetail: () => detail,
    });

    const error = captureThrown(() => gate.assertAllowed("delete_docs"));

    assertPermissionDenied(error, detail);
  });
});

type RecordedCall = { toolName: string; args: Record<string, unknown> };

function recordingSource(calls: RecordedCall[]): RemoteToolSource {
  return {
    id: "crm",
    listTools: () =>
      Promise.resolve([
        remoteTool("search_contacts"),
        {
          ...remoteTool("delete_contact"),
          outputSchema: { type: "object", properties: { deleted: { type: "boolean" } } },
        },
      ]),
    executeTool: (toolName, args) => {
      calls.push({ toolName, args });
      return Promise.resolve({ ok: true, toolName });
    },
  };
}

function approvalContext(
  decision: Partial<ToolApprovalDecision> & Pick<ToolApprovalDecision, "outcome">,
  requests: ToolApprovalRequest[],
): ToolExecutionContext {
  return {
    toolCallId: "call-1",
    requestToolApproval: (request) => {
      requests.push(request);
      return Promise.resolve({ approved: decision.outcome === "approved", ...decision });
    },
  };
}

async function captureRejected(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject");
}

describe("agent/mcp-tool-policy approval", () => {
  it('omitted approval and "never" call the source without asking', async () => {
    for (const policy of [{ allow: ["delete_contact"] }, { approval: "never" as const }]) {
      const calls: RecordedCall[] = [];
      const requests: ToolApprovalRequest[] = [];
      const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource(calls), policy);

      assertEquals(
        await wrapped.executeTool(
          "delete_contact",
          { id: "c-1" },
          approvalContext({ outcome: "denied" }, requests),
        ),
        { ok: true, toolName: "delete_contact" },
      );
      assertEquals(calls, [{ toolName: "delete_contact", args: { id: "c-1" } }]);
      assertEquals(requests, []);
    }
  });

  it('"always" asks before every tool and runs an approved call once with unchanged arguments', async () => {
    const calls: RecordedCall[] = [];
    const requests: ToolApprovalRequest[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource(calls), {
      approval: "always",
      approvalPolicy: { approvers: [role("admin")] },
    });
    const args = { id: "c-1", tags: ["a", "b"], nested: { keep: true } };

    assertEquals(
      await wrapped.executeTool(
        "search_contacts",
        args,
        approvalContext({ outcome: "approved" }, requests),
      ),
      { ok: true, toolName: "search_contacts" },
    );
    assertEquals(
      await wrapped.executeTool(
        "delete_contact",
        { id: "c-2" },
        approvalContext({ outcome: "approved" }, requests),
      ),
      { ok: true, toolName: "delete_contact" },
    );

    assertEquals(calls, [
      {
        toolName: "search_contacts",
        args: { id: "c-1", tags: ["a", "b"], nested: { keep: true } },
      },
      { toolName: "delete_contact", args: { id: "c-2" } },
    ]);
    assertEquals(requests.map((request) => request.toolName), [
      "search_contacts",
      "delete_contact",
    ]);
    assertEquals(requests[0]?.input, args);
    assertEquals(requests[0]?.toolCallId, "call-1");
    assertEquals(requests[0]?.mcpServerId, "crm");
    assertEquals(requests[0]?.policy, { approvers: [role("admin")] });
  });

  it("shows the checker the title and argument titles the server lists the tool with for this call", async () => {
    const requests: ToolApprovalRequest[] = [];
    const listedFor: unknown[] = [];
    const source: RemoteToolSource = {
      id: "crm",
      listTools: (context) => {
        listedFor.push(context?.toolCallId);
        return Promise.resolve([remoteTool("search_contacts"), {
          ...remoteTool("delete_contact"),
          title: "Delete contact",
          parameters: {
            type: "object",
            properties: { id: { type: "string", title: "Contact ID" } },
          },
        }]);
      },
      executeTool: (toolName) => Promise.resolve({ ok: true, toolName }),
    };
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(source, {
      approval: "always",
      approvalPolicy: { approvers: [role("admin")] },
    });

    await wrapped.executeTool(
      "delete_contact",
      { id: "c-1" },
      approvalContext({ outcome: "approved" }, requests),
    );

    assertEquals(listedFor, ["call-1"]);
    assertEquals(requests[0]?.mcpServerId, "crm");
    assertEquals(requests[0]?.toolTitle, "Delete contact");
    assertEquals(requests[0]?.argumentTitles, { id: "Contact ID" });
  });

  it("still asks, without titles, when the server's listing fails", async () => {
    const requests: ToolApprovalRequest[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy({
      id: "crm",
      listTools: () => Promise.reject(new Error("tools/list failed")),
      executeTool: (toolName) => Promise.resolve({ ok: true, toolName }),
    }, { approval: "always", approvalPolicy: { approvers: [role("admin")] } });

    assertEquals(
      await wrapped.executeTool(
        "delete_contact",
        { id: "c-1" },
        approvalContext({ outcome: "approved" }, requests),
      ),
      { ok: true, toolName: "delete_contact" },
    );
    assertEquals(requests[0]?.mcpServerId, "crm");
    assertEquals(requests[0]?.toolTitle, undefined);
  });

  it("shows the checker a host tool's title and argument titles", async () => {
    const requests: ToolApprovalRequest[] = [];
    const tools: HostToolSet = {
      delete_contact: {
        description: "Delete a contact",
        inputSchema: {},
        inputSchemaJson: {
          type: "object",
          properties: { id: { type: "string", title: "Contact ID" } },
        },
        mcp: { title: "Delete contact" },
        execute: () => ({ ok: true }),
      },
    };
    const wrapped = wrapHostToolSetWithMcpPolicy(tools, {
      approval: "always",
      approvalPolicy: { approvers: [role("admin")] },
    }, { serverId: "crm" });

    await wrapped.delete_contact!.execute!(
      { id: "c-1" },
      approvalContext({ outcome: "approved" }, requests),
    );

    assertEquals(requests[0]?.mcpServerId, "crm");
    assertEquals(requests[0]?.toolTitle, "Delete contact");
    assertEquals(requests[0]?.argumentTitles, { id: "Contact ID" });
  });

  it("{ tools } asks only for the named tools", async () => {
    const calls: RecordedCall[] = [];
    const requests: ToolApprovalRequest[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource(calls), {
      approval: { tools: ["delete_contact"] },
      approvalPolicy: { approvers: [role("admin")] },
    });

    await wrapped.executeTool(
      "search_contacts",
      { q: "x" },
      approvalContext({ outcome: "approved" }, requests),
    );
    assertEquals(requests, []);
    await wrapped.executeTool(
      "delete_contact",
      { id: "c-1" },
      approvalContext({ outcome: "approved" }, requests),
    );
    assertEquals(requests.map((request) => request.toolName), ["delete_contact"]);
    assertEquals(calls.map((call) => call.toolName), ["search_contacts", "delete_contact"]);
  });

  it("a denied or expired call returns the refusal and never reaches the source", async () => {
    for (const outcome of ["denied", "expired"] as const) {
      const calls: RecordedCall[] = [];
      const requests: ToolApprovalRequest[] = [];
      const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource(calls), {
        approval: "always",
        approvalPolicy: { approvers: [role("admin")] },
      });

      const result = await wrapped.executeTool(
        "delete_contact",
        { id: "c-1" },
        approvalContext({ outcome, comment: "no" }, requests),
      );

      assertEquals((result as { status: string }).status, "not_approved");
      assertEquals((result as { outcome: string }).outcome, outcome);
      assertEquals(requests.length, 1);
      assertEquals(calls, []);
    }
  });

  it("fails closed when the host provides no approval channel", async () => {
    const calls: RecordedCall[] = [];
    let listings = 0;
    const source = recordingSource(calls);
    const listTools = source.listTools;
    source.listTools = (context) => {
      listings++;
      return listTools(context);
    };
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(source, {
      approval: { tools: ["delete_contact"] },
      approvalPolicy: { approvers: [role("admin")] },
    });

    for (const context of [undefined, { projectId: "p-1" }]) {
      const error = await captureRejected(() =>
        wrapped.executeTool("delete_contact", { id: "c-1" }, context)
      );
      assertPermissionDenied(
        error,
        'Tool "delete_contact" requires approval, but this runtime has no approval channel',
      );
    }
    assertEquals(calls, []);
    // The listing only labels a request, so a call that fails locally never reads it.
    assertEquals(listings, 0);
  });

  it("deny and allow still decide before approval is asked", () => {
    const calls: RecordedCall[] = [];
    const requests: ToolApprovalRequest[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource(calls), {
      allow: ["search_contacts", "delete_contact"],
      deny: ["delete_contact"],
      approval: "always",
      approvalPolicy: { approvers: [role("admin")] },
    }, { deniedDetail: (toolName) => `Denied ${toolName}` });

    for (const toolName of ["delete_contact", "export_contacts"]) {
      const error = captureThrown(() =>
        wrapped.executeTool(toolName, {}, approvalContext({ outcome: "approved" }, requests))
      );
      assertPermissionDenied(error, `Denied ${toolName}`);
    }
    assertEquals(requests, []);
    assertEquals(calls, []);
  });

  it("listing keeps gated tools and widens their output contract for a refusal", async () => {
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource([]), {
      approval: { tools: ["delete_contact"] },
      approvalPolicy: { approvers: [role("admin")] },
    });

    const tools = await wrapped.listTools();
    assertEquals(tools.map((tool) => tool.name), ["search_contacts", "delete_contact"]);
    assertEquals(tools[0], remoteTool("search_contacts"));
    const branches = (tools[1]?.outputSchema as { anyOf?: unknown[] } | undefined)?.anyOf;
    assertEquals(branches?.length, 2);
    assertEquals(branches?.[0], { type: "object", properties: { deleted: { type: "boolean" } } });
  });

  it("passes approvalPolicy to the gate", async () => {
    const requests: ToolApprovalRequest[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(recordingSource([]), {
      approval: "always",
      approvalPolicy: {
        approvers: [role("admin")],
        stepUpSeconds: 300,
        quorum: 2,
        expiresInSeconds: 600,
        escalation: { afterSeconds: 300, approvers: [list("on-call")] },
      },
    });

    await wrapped.executeTool(
      "search_contacts",
      {},
      approvalContext({ outcome: "approved" }, requests),
    );
    assertEquals(requests[0]?.policy, {
      approvers: [{ kind: "role", role: "admin" }],
      stepUpSeconds: 300,
      quorum: 2,
      expiresInSeconds: 600,
      escalation: { afterSeconds: 300, approvers: [{ kind: "list", name: "on-call" }] },
    });
  });

  it("rejects an invalid approvalPolicy, or one without a gated approval, when it wraps", () => {
    const source = recordingSource([]);
    for (
      const policy of [
        { approval: "always", approvalPolicy: { stepUpSeconds: 0 } },
        { approval: "always", approvalPolicy: { approvers: [] } },
        { approval: "always", approvalPolicy: { summary: "Delete {id}" } },
        { approval: "always", approvalPolicy: { quorum: 2 } },
        {
          approval: "always",
          approvalPolicy: {
            approvers: [role("admin")],
            expiresInSeconds: 600,
            escalation: { afterSeconds: 600, approvers: [role("owner")] },
          },
        },
        { approvalPolicy: { stepUpSeconds: 60 } },
        { approval: "sometimes" },
        { approval: { tools: "delete_contact" } },
      ]
    ) {
      const error = captureThrown(() =>
        wrapRemoteToolSourceWithMcpPolicy(source, policy as unknown as AgentMcpToolPolicy)
      );
      assertEquals((error as VeryfrontError).slug, "config-invalid");
    }
  });

  // There is no default approver (inbox#5942): a gating toolPolicy names who decides.
  it("rejects a gating approval whose approvalPolicy names no approvers, showing the fix", () => {
    const source = recordingSource([]);
    for (
      const policy of [
        { approval: "always" },
        { approval: { tools: ["delete_contact"] } },
        { approval: "always", approvalPolicy: { stepUpSeconds: 60 } },
      ] as AgentMcpToolPolicy[]
    ) {
      const error = captureThrown(() => wrapRemoteToolSourceWithMcpPolicy(source, policy));
      assertEquals((error as VeryfrontError).slug, "config-invalid");
      assertEquals(
        (error as VeryfrontError).detail,
        'MCP server "crm" toolPolicy.approvalPolicy names no approvers. There is no default approver: name who may approve, for example approvers: [role("admin")]',
      );
    }
  });

  it("platform aliases cover approval tool names", async () => {
    const requests: ToolApprovalRequest[] = [];
    const calls: RecordedCall[] = [];
    const source: RemoteToolSource = {
      ...recordingSource(calls),
      listTools: () => Promise.resolve([remoteTool("veryfront__delete_file")]),
    };
    const wrapped = wrapRemoteToolSourceWithMcpPolicy(
      source,
      withPlatformMcpPolicyAliases({
        approval: { tools: ["delete_file"] },
        approvalPolicy: { approvers: [role("admin")] },
      }),
    );

    await wrapped.executeTool(
      "veryfront__delete_file",
      {},
      approvalContext({ outcome: "approved" }, requests),
    );
    await wrapped.executeTool(
      "delete_file",
      {},
      approvalContext({ outcome: "approved" }, requests),
    );
    assertEquals(requests.map((request) => request.toolName), [
      "veryfront__delete_file",
      "delete_file",
    ]);
  });

  it("wrapHostToolSetWithMcpPolicy gates host tools with the server id", async () => {
    const calls: string[] = [];
    const requests: ToolApprovalRequest[] = [];
    const wrapped = wrapHostToolSetWithMcpPolicy(hostToolSet(calls), {
      approval: { tools: ["delete_docs"] },
      approvalPolicy: { approvers: [role("admin")] },
    }, { serverId: "studio-mcp" });

    assertEquals(Object.keys(wrapped), ["search_docs", "delete_docs", "hidden_without_execute"]);
    await wrapped.search_docs!.execute!(
      { value: "s" },
      approvalContext({ outcome: "approved" }, requests),
    );
    assertEquals(requests, []);

    const refusal = await wrapped.delete_docs!.execute!(
      { value: "d" },
      approvalContext({ outcome: "denied" }, requests),
    );
    assertEquals((refusal as { status: string }).status, "not_approved");
    assertEquals(calls, ["search_docs:s"]);

    const error = await captureRejected(async () =>
      await wrapped.delete_docs!.execute!({ value: "d" }, {})
    );
    assertPermissionDenied(
      error,
      'Tool "delete_docs" requires approval, but this runtime has no approval channel',
    );

    await wrapped.delete_docs!.execute!(
      { value: "d" },
      approvalContext({ outcome: "approved" }, requests),
    );
    assertEquals(calls, ["search_docs:s", "delete_docs:d"]);
    assertEquals(requests.map((request) => request.mcpServerId), ["studio-mcp", "studio-mcp"]);
  });

  it("mergeMcpToolApproval keeps the stricter gate of two layers", () => {
    assertEquals(mergeMcpToolApproval(undefined, undefined), undefined);
    assertEquals(mergeMcpToolApproval("never", undefined), "never");
    assertEquals(mergeMcpToolApproval("never", { tools: ["a"] }), { tools: ["a"] });
    assertEquals(mergeMcpToolApproval({ tools: ["a"] }, "always"), "always");
    assertEquals(mergeMcpToolApproval({ tools: ["a", "b"] }, { tools: ["b", "c"] }), {
      tools: ["a", "b", "c"],
    });
  });
});
