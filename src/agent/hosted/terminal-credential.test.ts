import { bindHostedToolRunAuthorization } from "./terminal-credential.ts";
import finalizeConditions from "./fixtures/finalize-conditions.json" with { type: "json" };
import {
  getHostedToolApprovalRunId,
  hasHostedToolRunAuthorization,
} from "./tool-run-authorization.ts";
import "#veryfront/schemas/_test-setup.ts";
import { prepareRemoteToolCall } from "#veryfront/tool/prepared-remote-call.ts";
import {
  createHostedConversationRunChunkMirrorFromCapability,
  createHostedRunEventWriterCapability,
  runWithHostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";
import { createTerminalRunControl } from "#veryfront/agent/runtime/terminal-run-control.ts";
import { bindRuntimeRemoteToolSourcesToCredentialOwner } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  getRemoteMCPSharedDiscoveryScope,
  type RemoteMCPToolSourceConfig,
} from "#veryfront/tool/remote-mcp.ts";
import type { RemoteToolSource, ToolExecutionContext } from "#veryfront/tool/types.ts";
import {
  acceptInheritedRunAdmission,
  acceptWorkflowInheritedRunAdmission,
  hostedAcceptedChildEvidence,
  hostedInheritedRootRunId,
  hostedInheritedTaskInput,
  hostedInheritedTerminalReceipt,
  hostedTerminalToolSourceFactory,
  registerHostedTerminalCredential,
  RUN_TERMINAL_TOKEN_HEADER,
  RUN_TERMINAL_TOOL_CALL_ID_HEADER,
  transferHostedTerminalAuthority,
} from "./terminal-credential.ts";

import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { encodeHostedTaskInput, type HostedTaskInput } from "./task-input.ts";

const rootContext = (fields: Record<string, unknown> = {}) =>
  createTerminalRunControl({ runId: "run-1", ...fields }).context;

const request = () =>
  ({
    projectId: "project-1",
    durableRootRun: { runId: "run-1" },
  }) as ParsedHostedChatRequest;

function recorder() {
  const calls: Array<{ endpoint: unknown; headers: Headers; name: string; args: unknown }> = [];
  const fallback = (config: RemoteMCPToolSourceConfig): RemoteToolSource => ({
    id: config.id ?? "platform",
    listTools: async () => [{
      name: "ordinary",
      description: "ordinary",
      parameters: { type: "object", properties: {} },
    }],
    executeTool: async (name, args, context) => {
      const headers = typeof config.headers === "function"
        ? await config.headers(context)
        : config.headers;
      const endpoint = typeof config.endpoint === "function"
        ? await config.endpoint(context)
        : config.endpoint;
      calls.push({ endpoint, headers: new Headers(headers), name, args });
      return { accepted: true };
    },
  });
  return { calls, fallback };
}

describe("private terminal credential routing", () => {
  it("does not activate terminal authority for an unbound or invalid request", () => {
    const { fallback } = recorder();
    assertEquals(
      hostedTerminalToolSourceFactory(undefined, "https://api.example/mcp", fallback),
      fallback,
    );
    for (
      const [value, token] of [
        [request(), undefined],
        [request(), ""],
        [request(), "x".repeat(16385)],
        [{ durableRootRun: { runId: "run-1" } }, "test-authority"],
        [{ projectId: "project-1" }, "test-authority"],
      ] as const
    ) {
      registerHostedTerminalCredential(value as ParsedHostedChatRequest, token);
      assertEquals(
        hostedTerminalToolSourceFactory(
          value as ParsedHostedChatRequest,
          "https://api.example/mcp",
          fallback,
        ),
        fallback,
      );
    }
  });

  it("advertises only current-run arguments on hosted terminal tools", async () => {
    const value = request();
    registerHostedTerminalCredential(value, "test-authority");
    const names = [
      "finalize_run",
      "veryfront__finalize_run",
      "finalize",
      "veryfront__finalize",
      "succeed_run",
      "veryfront__succeed_run",
      "fail_run",
      "veryfront__fail_run",
    ];
    const parameters = {
      type: "object" as const,
      properties: {
        run_id: { type: "string" as const },
        idempotency_key: { type: "string" as const },
        status: { type: "string" as const },
        output: { type: "object" as const, properties: { run_id: { type: "string" as const } } },
        error: { type: "object" as const },
      },
      required: ["run_id", "status"],
    };
    const catalog = [...names, "get_run"].map((name) => ({ name, description: name, parameters }));
    const { fallback } = recorder();
    const factory = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", (config) => ({
      ...fallback(config),
      listTools: async () => catalog,
    }));
    const config = { endpoint: "https://api.example/mcp" };
    const hosted = await factory(config, { kind: "veryfront-api" }).listTools();
    for (const tool of hosted.slice(0, names.length)) {
      assertEquals(Object.keys(tool.parameters.properties!), ["status", "output", "error"]);
      assertEquals(tool.parameters.required, ["status"]);
      assertEquals(tool.parameters.additionalProperties, false);
      assertEquals(tool.parameters.properties!.output, parameters.properties.output);
    }
    assertStrictEquals(hosted.at(-1), catalog.at(-1));
    assertEquals(await factory(config).listTools(), catalog);
    assertEquals(parameters.required, ["run_id", "status"]);
    assertEquals(parameters.properties.run_id.type, "string");
  });

  it("removes host fields from both branches of the platform finalize schema", async () => {
    const value = request();
    registerHostedTerminalCredential(value, "test-authority");
    const hostFields = { run_id: {}, idempotency_key: {} };
    const input = { anyOf: [{ properties: { output: { properties: hostFields } } }] };
    const parameters = {
      type: "object" as const,
      properties: { ...hostFields, input, status: {}, output: {} },
      ...finalizeConditions,
    };
    const { fallback } = recorder();
    const factory = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", (config) => ({
      ...fallback(config),
      listTools: async () => [{ name: "veryfront__finalize_run", description: "", parameters }],
    }));
    const [tool] = await factory({ endpoint: "https://api.example/mcp" }, {
      kind: "veryfront-api",
    }).listTools();
    assertEquals(tool!.parameters.properties, { input, status: {}, output: {} });
    assertEquals(tool!.parameters.if, { required: ["input"] });
    assertEquals(tool!.parameters.then, {
      properties: { input: {} },
      required: ["input"],
      additionalProperties: false,
    });
    assertEquals(tool!.parameters.else, {
      oneOf: [{
        properties: { status: { enum: ["completed"] }, output: {} },
        required: ["status"],
        additionalProperties: false,
      }],
    });
    assertEquals(parameters.then.properties, { ...hostFields, input: {} });
  });

  for (const asyncHeaders of [false, true]) {
    it(`pins finalize to its bound project while preserving ordinary routing; asyncHeaders=${asyncHeaders}`, async () => {
      const value = request();
      registerHostedTerminalCredential(value, "test-authority");
      assert(!JSON.stringify(value).includes("test-authority"));
      const { calls, fallback } = recorder();
      const original = { Authorization: "Bearer test-invocation" };
      const factory = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback);
      const source = factory({
        id: "custom-platform",
        endpoint: () => "https://active.example/mcp",
        headers: asyncHeaders ? async () => original : original,
      }, { kind: "veryfront-api" });
      assertEquals(source.id, "custom-platform");
      assertEquals((await source.listTools()).map((tool) => tool.name), ["ordinary"]);
      for (
        const name of [
          "finalize",
          "veryfront__finalize",
          "succeed_run",
          "veryfront__succeed_run",
          "fail_run",
          "veryfront__fail_run",
        ]
      ) {
        await source.executeTool(name, {}, rootContext());
        const call = calls.at(-1)!;
        assertEquals(call.endpoint, "https://api.example/projects/project-1/mcp");
        assertEquals(call.headers.get(RUN_TERMINAL_TOKEN_HEADER), "test-authority");
        assertEquals(call.headers.get("Authorization"), original.Authorization);
      }
      for (const context of [{ runId: "run-other" }, { runId: "run-1" }]) {
        await source.executeTool("ordinary", {}, context);
        assertEquals(calls.at(-1)!.endpoint, "https://active.example/mcp");
        assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
      }
      await source.executeTool("finalize", {}, { runId: "run-other" });
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
      await source.executeTool("finalize", {}, undefined);
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
      assertEquals(Object.keys(original), ["Authorization"]);
    });
  }

  it("disposes every constituent source and shares discovery state between them", async () => {
    const value = request();
    registerHostedTerminalCredential(value, "test-authority");
    const configs: RemoteMCPToolSourceConfig[] = [];
    const disposed: Array<{ endpoint: unknown; runId?: string }> = [];
    const fallback = (config: RemoteMCPToolSourceConfig): RemoteToolSource => {
      configs.push(config);
      return {
        id: config.id ?? "platform",
        listTools: async () => [],
        executeTool: async () => undefined,
        dispose: async (context) => {
          disposed.push({ endpoint: config.endpoint, runId: context?.runId });
        },
      };
    };
    const source = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback)(
      { id: "platform", endpoint: "https://active.example/mcp" },
      { kind: "veryfront-api" },
    );
    await source.dispose!({ runId: "run-1" });
    assertEquals(disposed, [
      { endpoint: "https://active.example/mcp", runId: "run-1" },
      { endpoint: "https://api.example/projects/project-1/mcp", runId: "run-1" },
    ]);
    const tokens = configs.map((config) =>
      Object.getOwnPropertySymbols(config).map((key) => Reflect.get(config, key))
    );
    assertEquals(tokens[0]!.length, 1);
    for (const token of tokens) assertStrictEquals(token[0], tokens[0]![0]);
  });

  it("names the finalize call beside its terminal credential so the API can close it", async () => {
    const value = request();
    registerHostedTerminalCredential(value, "test-authority");
    const { calls, fallback } = recorder();
    const source = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback)(
      { id: "platform", endpoint: "https://active.example/mcp" },
      { kind: "veryfront-api" },
    );
    await source.executeTool("veryfront__finalize", {}, rootContext({ toolCallId: "call_fin" }));
    assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), "call_fin");
    const key = calls.at(-1)!.headers.get("Idempotency-Key");
    assertEquals(key!.length, 64);
    await source.executeTool("veryfront__finalize", {}, rootContext({ toolCallId: "call_fin" }));
    assertEquals(calls.at(-1)!.headers.get("Idempotency-Key"), key);
    await source.executeTool("finalize", {}, { runId: "run-other", toolCallId: "call_fin" });
    assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), null);
    await source.executeTool("ordinary", {}, { runId: "run-1", toolCallId: "call_other" });
    assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), null);
    for (const context of [rootContext(), rootContext({ toolCallId: "call\nfin" })]) {
      await source.executeTool("finalize", {}, context);
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), "test-authority");
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), null);
    }
  });

  it("withholds root authority from an in-process delegate despite credential-owner rebinding", async () => {
    const value = request();
    registerHostedTerminalCredential(value, "test-authority");
    const { calls, fallback } = recorder();
    const source = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback)(
      { endpoint: "https://api.example/mcp" },
      { kind: "veryfront-api" },
    );
    const root = rootContext();
    const child = createTerminalRunControl({ runId: "run-child" }).context;
    const inherited = bindRuntimeRemoteToolSourcesToCredentialOwner([source], root)![0]!;
    const unowned = bindRuntimeRemoteToolSourcesToCredentialOwner([source], {
      runId: "run-1",
    })![0]!;
    await unowned.executeTool("finalize", {}, root);
    assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
    const grandchild = createTerminalRunControl({ runId: "run-grandchild" }).context;
    const deepInherited = bindRuntimeRemoteToolSourcesToCredentialOwner([inherited], child)![0]!;
    for (
      const name of [
        "finalize",
        "veryfront__finalize",
        "succeed_run",
        "veryfront__succeed_run",
        "fail_run",
        "veryfront__fail_run",
      ]
    ) {
      await deepInherited.executeTool(name, {}, grandchild);
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
      await inherited.executeTool(name, {
        status: "failed",
        error: { code: "FAILED", message: "Failed" },
      }, child);
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
      await source.executeTool(name, {}, root);
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), "test-authority");
    }
  });

  it("binds canonical run admission to the current durable parent and tool invocation", async () => {
    const value = request();
    const canonicalRunId = "33333333-3333-4333-8333-333333333333";
    const token = `header.${
      btoa(JSON.stringify({
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        runId: "run-1",
        canonicalRunId,
        dispatchNonce: "dispatch-1",
      }))
    }.signature`;
    registerHostedTerminalCredential(value, token);
    const { calls, fallback } = recorder();
    const capability = createHostedRunEventWriterCapability({
      apiUrl: "https://api.example",
      runId: "run-1",
      canonicalRunId,
      runEventAppendToken: "synthetic-event-authority",
      inheritedAdmitter: () => async () => {
        throw new Error("Ordinary admission retains its transport");
      },
      fetch: (async () =>
        Response.json({
          run_id: canonicalRunId,
          latest_event_id: 1,
          latest_external_event_sequence: 1,
          appended_count: 1,
        })) as typeof fetch,
    });
    const mirror = createHostedConversationRunChunkMirrorFromCapability(capability, {
      expectedRunId: "run-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      latestEventId: 0,
      latestExternalEventSequence: 0,
    })!;
    await mirror.handleChunk({
      type: "tool-input-start",
      toolCallId: "call-task",
      toolName: "create_run",
    });
    const source = runWithHostedRunEventWriterCapability(
      capability,
      () =>
        hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback)(
          { endpoint: "https://active.example/mcp" },
          { kind: "veryfront-api" },
        ),
    );

    const target = { type: "task", id: "echo" };
    const args = {
      input: { project_id: "project-1", target, input: { marker: "ok" } },
      idempotency_key: "task-once",
    };
    const flat = {
      project_reference: "project-1",
      target,
      idempotency_key: "task-once",
    };
    const explicit = { ...flat, parent_run_id: "supplied-parent", tool_call_id: "supplied-call" };
    const context = rootContext({ toolCallId: "call-task" });
    for (const name of ["create_run", "veryfront__create_run"]) {
      for (
        const [called, expected] of [
          [flat, flat],
          [{ project_reference: "project-1", input: { target } }, {
            project_reference: "project-1",
            target,
          }],
          [explicit, explicit],
          [{ ...flat, input: { target: "business" } }, { ...flat, input: { target: "business" } }],
          [args, { ...flat, input: { marker: "ok" } }],
          [{ ...args, project_reference: "project-1" }, { ...flat, input: { marker: "ok" } }],
        ] as const
      ) {
        const sent = { parent_run_id: canonicalRunId, tool_call_id: "call-task", ...expected };
        await source.executeTool(name, called, context);
        assertEquals(calls.at(-1)!.args, sent);
        assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);

        const before = calls.length;
        const prepared = await prepareRemoteToolCall(source, name, called, context);
        assertEquals(prepared?.input, sent);
        assertEquals(calls.length, before);
        await prepared!.execute(context);
        assertEquals(calls.length, before + 1);
        assertEquals(calls.at(-1)!.args, sent);
      }
      const saved = {
        project_reference: "project-1",
        source: { type: "webhook", id: "hook" },
        input: { target: "business" },
      };
      for (
        const unchanged of [
          saved,
          { ...flat, node_id: "step", parent_run_id: canonicalRunId },
          { input: { ...args.input, node_id: "step", parent_run_id: canonicalRunId } },
          { ...args, project_reference: "other-project" },
          { ...args, extra: "invalid" },
          { input: { ...args.input, idempotency_key: "nested" } },
          { input: { ...args.input, project_reference: "nested" } },
        ]
      ) {
        assertEquals(await prepareRemoteToolCall(source, name, unchanged, context), undefined);
        await source.executeTool(name, unchanged, context);
        assertEquals(calls.at(-1)!.args, unchanged);
      }
    }
    assertEquals(args.input, {
      project_id: "project-1",
      target: { type: "task", id: "echo" },
      input: { marker: "ok" },
    });
    for (
      const context of [
        { runId: "run-1", toolCallId: "unowned" },
        rootContext({ runId: "run-other", toolCallId: "other" }),
      ]
    ) {
      for (const called of [args, flat]) {
        await source.executeTool("create_run", called, context);
        assertEquals(calls.at(-1)!.args, called);
      }
    }
    mirror.dispose();
  });

  for (
    const [name, shape] of [
      ["create_run", "flat"],
      ["veryfront__create_run", "flat"],
      ["create_run", "wrapped"],
      ["veryfront__create_run", "wrapped"],
      ["create_run", "hydrated"],
      ["veryfront__create_run", "hydrated"],
    ] as const
  ) {
    it(`waits for durable tool start before forwarding ${shape} ${name}`, async () => {
      const value = request();
      const token = `header.${
        btoa(JSON.stringify({
          tokenUse: "run_event_writer",
          writerPurpose: "current_run_terminal",
          runId: "run-1",
          canonicalRunId: "33333333-3333-4333-8333-333333333333",
          dispatchNonce: "dispatch-1",
        }))
      }.signature`;
      registerHostedTerminalCredential(value, token);
      let acknowledge!: () => void;
      const acknowledgement = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      let cursor = 0;
      const capability = createHostedRunEventWriterCapability({
        apiUrl: "https://api.example",
        runId: "run-1",
        canonicalRunId: "33333333-3333-4333-8333-333333333333",
        runEventAppendToken: "synthetic-event-authority",
        inheritedAdmitter: () => async () => {
          throw new Error("Ordinary admission must retain its transport");
        },
        fetch: (async (_url, init) => {
          assert(init && "body" in init, "fetch must receive request options");
          await acknowledgement;
          const count =
            JSON.parse(String(init && "body" in init ? init.body : undefined)).events.length;
          cursor += count;
          return Response.json({
            run_id: "33333333-3333-4333-8333-333333333333",
            latest_event_id: cursor,
            latest_external_event_sequence: cursor,
            appended_count: count,
          });
        }) as typeof fetch,
      });
      const mirror = createHostedConversationRunChunkMirrorFromCapability(capability, {
        expectedRunId: "run-1",
        conversationId: "11111111-1111-4111-8111-111111111111",
        latestEventId: 0,
        latestExternalEventSequence: 0,
      })!;
      const { calls, fallback } = recorder();
      const factory = runWithHostedRunEventWriterCapability(
        capability,
        () => hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback),
      );
      // Project routing can assemble its actual source after the private setup scope ends.
      const source = factory({ endpoint: "https://active.example/mcp" }, { kind: "veryfront-api" });
      const direct = { target: { type: "task", id: "echo" } };
      const inputs = {
        flat: direct,
        wrapped: { input: direct },
        hydrated: { project_reference: "project-1", input: direct },
      };
      const admission = source.executeTool(
        name,
        inputs[shape],
        rootContext({ toolCallId: "call-task" }),
      );
      let persistence: Promise<void> | undefined;
      try {
        await Promise.resolve();
        assertEquals(calls.length, 0);
        persistence = mirror.handleChunk({
          type: "tool-input-start",
          toolCallId: "call-task",
          toolName: name,
        });
        await Promise.resolve();
        assertEquals(calls.length, 0);
        acknowledge();
        await persistence;
        await admission;
        assertEquals(calls.length, 1);
        assertEquals(
          (calls[0]!.args as { tool_call_id: string }).tool_call_id,
          "call-task",
        );
      } finally {
        acknowledge();
        await persistence?.catch(() => {});
        mirror.dispose();
        await admission.catch(() => {});
      }
    });
  }

  for (const parent of [undefined, "run-other"]) {
    it(`rejects admission without exact parent persistence authority: ${parent ?? "missing"}`, async () => {
      const value = request();
      const token = `header.${
        btoa(
          JSON.stringify({
            tokenUse: "run_event_writer",
            writerPurpose: "current_run_terminal",
            runId: "run-1",
            canonicalRunId: "33333333-3333-4333-8333-333333333333",
            dispatchNonce: "dispatch-1",
          }),
        )
      }.signature`;
      registerHostedTerminalCredential(value, token);
      const capability = parent
        ? createHostedRunEventWriterCapability({
          apiUrl: "https://api.example",
          runId: parent,
          runEventAppendToken: "synthetic-other-authority",
        })
        : undefined;
      const { calls, fallback } = recorder();
      const source = runWithHostedRunEventWriterCapability(
        capability,
        () =>
          hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback)({
            endpoint: "https://active.example/mcp",
          }, { kind: "veryfront-api" }),
      );
      const direct = { target: { type: "task", id: "echo" } };
      for (const args of [direct, { input: direct }]) {
        await assertRejects(
          () => source.executeTool("create_run", args, rootContext({ toolCallId: "call-task" })),
          Error,
          "Parent tool start persistence authority is required",
        );
      }
      assertEquals(calls.length, 0);
    });
  }

  it("never forwards terminal credentials to a non-platform source", async () => {
    const value = request();
    registerHostedTerminalCredential(value, "test-authority");
    const { calls, fallback } = recorder();
    const factory = hostedTerminalToolSourceFactory(value, "https://api.example/mcp", fallback);
    const source = factory({ endpoint: "https://third-party.example/mcp" });
    await source.executeTool(
      "veryfront__finalize",
      {},
      { runId: "run-1" } as ToolExecutionContext,
    );
    assertEquals(calls[0]!.endpoint, "https://third-party.example/mcp");
    assertEquals(calls[0]!.headers.get(RUN_TERMINAL_TOKEN_HEADER), null);
  });
});

const inheritedParentId = "33333333-3333-4333-8333-333333333333";
const inheritedChildId = "44444444-4444-4444-8444-444444444444";
const inheritedConversationId = "55555555-5555-4555-8555-555555555555";
const inheritedToken = `header.${
  btoa(JSON.stringify({
    tokenUse: "run_event_writer",
    writerPurpose: "current_run_terminal",
    runId: "child-run",
    canonicalRunId: inheritedChildId,
    dispatchNonce: "child-dispatch",
  }))
}.signature`;

function inheritedExecutionResponse(
  value: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  status = 202,
) {
  return Response.json({
    version: 1,
    projectId: "project-1",
    parentRunId: inheritedParentId,
    agentId: "child",
    canonicalRunId: inheritedChildId,
    dispatchNonce: "child-dispatch",
    conversationId: inheritedConversationId,
    outputMessageId: "66666666-6666-4666-8666-666666666666",
    status: "running",
    ...value,
  }, {
    status,
    headers: {
      "Content-Type": "application/vnd.veryfront.inherited-run+json",
      "Cache-Control": "no-store",
      [RUN_TERMINAL_TOKEN_HEADER]: inheritedToken,
      "X-Veryfront-Run-Invocation-Token": "child-auth",
      "X-Veryfront-Run-Renewal-Token": "child-renewal",
      "X-Veryfront-Run-Event-Token": "child-writer",
      "X-Veryfront-Run-Event-Sequence": "0",
      "X-Veryfront-Run-External-Event-Sequence": "0",
      ...headers,
    },
  });
}

type FetchTransport = typeof globalThis.fetch;

function inheritedBinding(
  fetch: FetchTransport = () => Promise.reject(new Error("Unexpected fetch")),
) {
  return {
    projectId: "project-1",
    parentRunId: inheritedParentId,
    agentId: "child",
    apiUrl: "https://api.example/v1/",
    fetch,
  };
}

describe("inherited execution input and receipt authority", () => {
  it("restores immutable task input only from exact admission and signed writer binding", async () => {
    const taskInput: HostedTaskInput = {
      version: 1,
      projectId: "project-1",
      rootRunId: "root-run",
      runId: "child-run",
      payload: { record: { path: "note.txt" } },
    };
    const digest = await computeHash(encodeHostedTaskInput(taskInput));
    const verification = {
      verified: true as const,
      rootRunId: "root-run",
      taskInputRootRunId: "root-run",
      taskInputSha256: digest,
    };
    const binding = { ...inheritedBinding(), verifyRunEventAppendToken: async () => verification };
    const run = await acceptInheritedRunAdmission(
      inheritedExecutionResponse({ taskInput }),
      binding,
    );
    assertEquals(run.runId, "child-run");
    const restored = hostedInheritedTaskInput(run, "project-1");
    assertEquals(restored, taskInput);
    assert(Object.isFrozen(restored));
    assert(Object.isFrozen(restored?.payload.record));
    assertEquals(hostedInheritedRootRunId(run, "project-1"), "root-run");
    assertEquals(hostedInheritedTaskInput({ ...run }, "project-1"), undefined);
    assertEquals(hostedInheritedRootRunId({ ...run }, "project-1"), undefined);
    assertThrows(() => hostedInheritedTaskInput(run, "foreign"), Error, "project mismatch");
    assertThrows(() => hostedInheritedRootRunId(run, "foreign"), Error, "project mismatch");
    const plain = await acceptInheritedRunAdmission(
      inheritedExecutionResponse(),
      inheritedBinding(),
    );
    assertEquals(hostedInheritedTaskInput(plain, "project-1"), undefined);
    for (
      const proof of [
        false,
        { ...verification, verified: false },
        {
          ...verification,
          taskInputRootRunId: "foreign-root",
        },
        { ...verification, rootRunId: "foreign-root" },
        { ...verification, taskInputSha256: "wrong" },
      ]
    ) {
      await assertRejects(
        () =>
          acceptInheritedRunAdmission(inheritedExecutionResponse({ taskInput }), {
            ...inheritedBinding(),
            verifyRunEventAppendToken: async () => proof,
          }),
        Error,
        "signed binding mismatch",
      );
    }
    await assertRejects(
      () => acceptInheritedRunAdmission(inheritedExecutionResponse(), binding),
      Error,
      "signed binding mismatch",
    );
    await assertRejects(() =>
      acceptInheritedRunAdmission(
        inheritedExecutionResponse({ taskInput: { ...taskInput, projectId: "foreign" } }),
        binding,
      )
    );
  });

  it("names the agent and the API's cause when child admission is refused (#5672)", async () => {
    const detail =
      "Canonical platform selector veryfront__ingest_knowledge has no registered platform identity. Remove it from the agent's tools.";
    const refused = () =>
      new Response(
        JSON.stringify({ type: "about:blank", status: 400, code: "RUN_INVALID_INPUT", detail }),
        { status: 400, headers: { "Content-Type": "application/problem+json" } },
      );
    await assertRejects(
      () => acceptInheritedRunAdmission(refused(), inheritedBinding()),
      Error,
      `Inherited child admission for agent "child" failed (400 RUN_INVALID_INPUT): ${detail}`,
    );
    await assertRejects(
      () =>
        acceptInheritedRunAdmission(
          new Response("upstream unavailable", { status: 502 }),
          inheritedBinding(),
        ),
      Error,
      'Inherited child admission for agent "child" failed (502)',
    );
    await assertRejects(
      () =>
        acceptWorkflowInheritedRunAdmission(
          new Response("upstream unavailable", { status: 502 }),
          inheritedBinding(),
        ),
      Error,
      'Inherited child admission for agent "child" failed (502)',
    );
    await assertRejects(
      () => acceptWorkflowInheritedRunAdmission(refused(), inheritedBinding()),
      Error,
      `failed (400 RUN_INVALID_INPUT): ${detail}`,
    );
  });

  it("rejects inherited envelopes with conflicting identity, generation or resource scope", async () => {
    for (
      const patch of [
        { version: 2 },
        { parentRunId: inheritedChildId },
        { projectId: "foreign" },
        { agentId: "other" },
        { canonicalRunId: inheritedParentId },
        { dispatchNonce: "old-generation" },
        { conversationId: "not-uuid" },
        { outputMessageId: null },
        { status: "unknown" },
        { status: "completed" },
        { error: { code: 1, message: "bad" } },
      ]
    ) {
      await assertRejects(
        () => acceptInheritedRunAdmission(inheritedExecutionResponse(patch), inheritedBinding()),
        Error,
        "binding mismatch",
      );
    }
    for (
      const headers of [
        { "Cache-Control": "public" } as Record<string, string>,
        { [RUN_TERMINAL_TOKEN_HEADER]: "malformed" },
      ]
    ) {
      await assertRejects(
        () =>
          acceptInheritedRunAdmission(inheritedExecutionResponse({}, headers), inheritedBinding()),
        Error,
        "binding mismatch",
      );
    }
    await assertRejects(
      () =>
        acceptInheritedRunAdmission(inheritedExecutionResponse({}, {}, 403), inheritedBinding()),
      Error,
      "binding mismatch",
    );
    await assertRejects(
      () =>
        acceptInheritedRunAdmission(
          new Response("bad-json", {
            headers: { "Content-Type": "application/vnd.veryfront.inherited-run+json" },
          }),
          inheritedBinding(),
        ),
      Error,
      "binding mismatch",
    );
    await assertRejects(
      () =>
        acceptInheritedRunAdmission(inheritedExecutionResponse(), {
          ...inheritedBinding(),
          conversationId: inheritedParentId,
        }),
      Error,
      "binding mismatch",
    );
    await assertRejects(
      () =>
        acceptInheritedRunAdmission(
          inheritedExecutionResponse({ outputFormat: "text-data-v1" }),
          inheritedBinding(),
        ),
      Error,
      "binding mismatch",
    );
  });

  it("retains terminal receipts without restoring execution authority", async () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      const error = status === "failed" ? { code: "CHILD_FAILED", message: "Failure" } : undefined;
      const response = () =>
        inheritedExecutionResponse({
          status,
          output: { saved: true },
          ...(error ? { error } : {}),
        });
      const workflow = await acceptWorkflowInheritedRunAdmission(response(), inheritedBinding());
      assertEquals(workflow, {
        terminalReceipt: { status, output: { saved: true }, ...(error ? { error } : {}) },
      });
      assertEquals(hostedInheritedTaskInput(workflow as { runId: string }, "project-1"), undefined);
      const run = await acceptInheritedRunAdmission(response(), inheritedBinding());
      assertEquals(hostedInheritedTerminalReceipt(run), {
        status,
        output: { saved: true },
        ...(error ? { error } : {}),
      });
      assertEquals(hostedInheritedTerminalReceipt({ ...run }), undefined);
    }
    const running = await acceptWorkflowInheritedRunAdmission(
      inheritedExecutionResponse(),
      inheritedBinding(),
    );
    assertEquals("runId" in running && running.runId, "child-run");
  });

  it("carries canonical output provenance only from the authenticated execution receipt", async () => {
    const response = () =>
      inheritedExecutionResponse({
        status: "completed",
        output: { data: { text: "business" } },
        outputFormat: "text-data-v1",
      });
    const workflow = await acceptWorkflowInheritedRunAdmission(response(), inheritedBinding());
    assertEquals(workflow, {
      terminalReceipt: {
        status: "completed",
        output: { data: { text: "business" } },
        outputFormat: "text-data-v1",
      },
    });
    const run = await acceptInheritedRunAdmission(response(), inheritedBinding());
    assertEquals(hostedInheritedTerminalReceipt(run), {
      status: "completed",
      output: { data: { text: "business" } },
      outputFormat: "text-data-v1",
    });

    await assertRejects(
      () =>
        acceptWorkflowInheritedRunAdmission(
          inheritedExecutionResponse({
            status: "completed",
            output: null,
            outputFormat: "future-format",
          }),
          inheritedBinding(),
        ),
      Error,
      "binding mismatch",
    );
  });
});

describe("authenticated accepted child evidence readers", () => {
  const versionId = "77777777-7777-4777-8777-777777777777";
  function readers(send: typeof globalThis.fetch, signal?: AbortSignal) {
    const owner = { ...request(), authToken: "parent-auth" };
    const token = `header.${
      btoa(
        JSON.stringify({
          tokenUse: "run_event_writer",
          writerPurpose: "current_run_terminal",
          runId: "run-1",
          canonicalRunId: inheritedParentId,
          dispatchNonce: "parent-dispatch",
        }),
      )
    }.signature`;
    const writer = `header.${
      btoa(
        JSON.stringify({
          projectId: "project-1",
          runId: "run-1",
          workerGeneration: {
            projectId: "project-1",
            runId: "run-1",
            canonicalRunId: inheritedParentId,
          },
        }),
      )
    }.signature`;
    registerHostedTerminalCredential(
      owner,
      token,
      writer,
      () => Promise.resolve({ verified: true }),
    );
    return {
      owner,
      evidence: hostedAcceptedChildEvidence(owner, "project-1", signal, {
        apiUrl: "https://api.example/v1///",
        fetch: send,
      }),
    };
  }
  it("reads only canonical parent results and exact immutable versions with private credentials", async () => {
    const calls: Request[] = [];
    const row = {
      run_id: inheritedParentId,
      event_type: "TOOL_CALL_RESULT",
      event_id: 7,
      result: { saved: true },
    };
    const { owner, evidence } = readers((input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      return Promise.resolve(
        Response.json(
          calls.length === 1
            ? { data: [row], page_info: { next: null } }
            : { path: "notes/a b.txt", id: versionId, content: "pinned bytes" },
        ),
      );
    });
    const rows = await evidence.readParentToolResults();
    assertEquals(rows, [row]);
    assert(Object.isFrozen(rows));
    assert(Object.isFrozen(rows[0]));
    assertEquals(
      calls[0]?.url,
      `https://api.example/v1/runs/${inheritedParentId}/events?event_type=TOOL_CALL_RESULT&limit=100&sort_order=desc&include_descendants=false`,
    );
    assertEquals(await evidence.readCommittedVersion("notes/a b.txt", versionId), {
      path: "notes/a b.txt",
      versionId,
      content: "pinned bytes",
    });
    assertEquals(
      calls[1]?.url,
      `https://api.example/v1/projects/project-1/files/notes%2Fa%20b.txt/versions/${versionId}`,
    );
    for (const request of calls) {
      assertEquals(request.headers.get("authorization"), "Bearer parent-auth");
      assertEquals(request.headers.get("accept"), "application/json");
      assertEquals(request.redirect, "error");
    }
    assertThrows(
      () =>
        hostedAcceptedChildEvidence({ ...owner }, "project-1", undefined, {
          apiUrl: "https://api.example",
        }),
      Error,
      "exact parent authority",
    );
    assertThrows(
      () =>
        hostedAcceptedChildEvidence(owner, "foreign", undefined, { apiUrl: "https://api.example" }),
      Error,
      "exact parent authority",
    );
  });
  it("rejects incomplete or wrongly scoped parent event pages", async () => {
    const row = { run_id: inheritedParentId, event_type: "TOOL_CALL_RESULT", event_id: 1 };
    for (
      const page of [
        { data: [], page_info: { next: "cursor" } },
        { data: [] },
        { data: {}, page_info: { next: null } },
        { data: Array.from({ length: 101 }, () => row), page_info: { next: null } },
        ...[null, { ...row, run_id: inheritedChildId }, { ...row, event_type: "RUN_FINISHED" }, {
          ...row,
          event_id: 0,
        }, { ...row, event_id: 1.5 }].map((entry) => ({
          data: [entry],
          page_info: { next: null },
        })),
      ]
    ) {
      const { evidence } = readers(() => Promise.resolve(Response.json(page)));
      await assertRejects(() => evidence.readParentToolResults(), Error, "receipt evidence");
    }
  });
  it("rejects bad version references before fetch and mismatched historical identity after fetch", async () => {
    let calls = 0;
    const { evidence } = readers(() => {
      calls++;
      return Promise.resolve(Response.json({ path: "note.txt", id: versionId, content: "bytes" }));
    });
    for (
      const [path, version] of [["", versionId], ["x".repeat(513), versionId], ["note.txt", "main"]]
    ) {
      await assertRejects(
        () => evidence.readCommittedVersion(path!, version!),
        Error,
        "Invalid accepted artifact reference",
      );
    }
    assertEquals(calls, 0);
    for (const patch of [{ path: "other" }, { id: inheritedChildId }, { content: 1 }]) {
      const { evidence } = readers(() =>
        Promise.resolve(
          Response.json({ path: "note.txt", id: versionId, content: "bytes", ...patch }),
        )
      );
      await assertRejects(
        () => evidence.readCommittedVersion("note.txt", versionId),
        Error,
        "Historical artifact identity mismatch",
      );
    }
  });
  it("fails closed on status errors, invalid JSON, oversized bodies and cancellation", async () => {
    for (
      const response of [
        new Response("denied", { status: 403 }),
        new Response("not-json"),
        new Response("x".repeat(3_000_001)),
      ]
    ) {
      const { evidence } = readers(() => Promise.resolve(response));
      await assertRejects(() => evidence.readParentToolResults());
    }
    const controller = new AbortController();
    controller.abort(new Error("parent cancelled"));
    const { evidence } = readers((_input, init) => {
      new Request("https://api.example", init).signal.throwIfAborted();
      return Promise.resolve(Response.json({ data: [], page_info: { next: null } }));
    }, controller.signal);
    await assertRejects(() => evidence.readParentToolResults(), Error, "parent cancelled");
    const noAuth = request();
    registerHostedTerminalCredential(noAuth, inheritedToken);
    assertThrows(
      () =>
        hostedAcceptedChildEvidence(noAuth, "project-1", undefined, {
          apiUrl: "https://api.example",
        }),
      Error,
      "exact parent authority",
    );
  });
});

it("verifies signed task input before returning every terminal workflow receipt", async () => {
  const taskInput: HostedTaskInput = {
    version: 1,
    projectId: "project-1",
    rootRunId: "root-run",
    runId: "child-run",
    payload: { record: "accepted" },
  };
  const proof = {
    verified: true as const,
    rootRunId: "root-run",
    taskInputRootRunId: "root-run",
    taskInputSha256: await computeHash(encodeHostedTaskInput(taskInput)),
  };
  for (const status of ["completed", "failed", "cancelled"] as const) {
    const response = () =>
      inheritedExecutionResponse({ status, output: { saved: true }, taskInput });
    const result = await acceptWorkflowInheritedRunAdmission(response(), {
      ...inheritedBinding(),
      verifyRunEventAppendToken: async () => proof,
    });
    assertEquals("terminalReceipt" in result && result.terminalReceipt.status, status);
    assertEquals(hostedInheritedTaskInput(result as { runId: string }, "project-1"), undefined);
    for (
      const invalid of [
        { ...proof, taskInputSha256: "wrong" },
        { ...proof, rootRunId: "foreign" },
        { ...proof, taskInputRootRunId: "foreign" },
      ]
    ) {
      await assertRejects(
        () =>
          acceptWorkflowInheritedRunAdmission(response(), {
            ...inheritedBinding(),
            verifyRunEventAppendToken: async () => invalid,
          }),
        Error,
        "signed binding mismatch",
      );
    }
    await assertRejects(
      () => acceptWorkflowInheritedRunAdmission(response(), inheritedBinding()),
      Error,
      "signed binding mismatch",
    );
    await assertRejects(
      () =>
        acceptWorkflowInheritedRunAdmission(inheritedExecutionResponse({ status, output: null }), {
          ...inheritedBinding(),
          verifyRunEventAppendToken: async () => proof,
        }),
      Error,
      "signed binding mismatch",
    );
  }
});

it("retains the verified agent binding when inherited evidence authority transfers", async () => {
  const writer = `header.${
    btoa(
      JSON.stringify({
        projectId: "project-1",
        runId: "child-run",
      }),
    )
  }.signature`;
  let verifications = 0;
  let terminalVerifications = 0;
  const binding = {
    ...inheritedBinding(),
    verifyRunTerminalToken: (input: { token: string; projectId: string; runId: string }) => {
      assertEquals(input, { token: inheritedToken, projectId: "project-1", runId: "child-run" });
      terminalVerifications++;
      return Promise.resolve(true);
    },
    verifyRunEventAppendToken: (
      input: { token: string; projectId: string; runId: string; agentId?: string },
    ) => {
      assertEquals(input, {
        token: writer,
        projectId: "project-1",
        runId: "child-run",
        agentId: "child",
      });
      verifications++;
      return Promise.resolve({ verified: true });
    },
    fetch: ((input: string | URL | Request) => {
      assertEquals(
        String(input),
        `https://api.example/v1/runs/${inheritedChildId}/events?event_type=TOOL_CALL_RESULT&limit=100&sort_order=desc&include_descendants=false`,
      );
      return Promise.resolve(Response.json({ data: [], page_info: { next: null } }));
    }) as typeof fetch,
  };
  const run = await acceptInheritedRunAdmission(
    inheritedExecutionResponse({}, { "X-Veryfront-Run-Event-Token": writer }),
    binding,
  );
  const transferred = { runId: run.runId };
  transferHostedTerminalAuthority(run, transferred);
  assertEquals(
    await hostedAcceptedChildEvidence(transferred, "project-1").readParentToolResults(),
    [],
  );
  assertEquals(verifications, 2);
  assertEquals(terminalVerifications, 1);
});

it("reads the current exact-owner bearer for existing first-party MCP sources", async () => {
  const value = request();
  registerHostedTerminalCredential(value, "test-terminal", "test-events");
  let current: string | undefined = "child-invocation-admission";
  const sent: string[] = [];
  const fallback = (config: RemoteMCPToolSourceConfig): RemoteToolSource => {
    const send = async (context?: ToolExecutionContext) => {
      const headers = new Headers(
        typeof config.headers === "function" ? await config.headers(context) : config.headers,
      );
      sent.push(headers.get("Authorization") ?? "");
    };
    return {
      id: "test-platform",
      listTools: async (context) => {
        await send(context);
        return [];
      },
      executeTool: async (_name, _args, context) => {
        await send(context);
        return {};
      },
    };
  };
  const factory = hostedTerminalToolSourceFactory(
    value,
    "https://api.example/mcp",
    fallback,
    () => current,
  );
  const config = {
    endpoint: "https://api.example/mcp",
    headers: { Authorization: "Bearer stale" },
  };
  const source = factory(config, { kind: "veryfront-api" });
  current = "child-invocation-1";
  await source.listTools();
  current = "child-invocation-2";
  await source.executeTool("ordinary", {}, rootContext());
  await source.executeTool("update_file", {}, rootContext());
  await source.executeTool("finalize", {}, rootContext());
  assertEquals(sent, [
    "Bearer child-invocation-1",
    "Bearer child-invocation-2",
    "Bearer child-invocation-2",
    "Bearer child-invocation-2",
  ]);
  current = undefined;
  await assertRejects(() => source.listTools(), Error, "authority is unavailable");
  await assertRejects(
    () => source.executeTool("ordinary", {}, rootContext()),
    Error,
    "authority is unavailable",
  );
  assertEquals(sent.length, 4);
  const thirdParty = factory(config);
  await thirdParty.executeTool("ordinary", {}, rootContext());
  assertEquals(sent.at(-1), "Bearer stale");
});

it("tool authorization rejects public identifiers, invalid terminal authority, and mutated identities", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  for (
    const variant of [
      "canonical",
      "unbound",
      "invalid-token",
      "project-mismatch",
      "run-mismatch",
    ] as const
  ) {
    const value = request();
    value.durableRootRun = { runId, messageId: "message-1" };
    if (variant !== "unbound") {
      registerHostedTerminalCredential(
        value,
        variant === "invalid-token" ? "invalid" : `header.${
          btoa(JSON.stringify({
            runId,
            canonicalRunId: runId,
            tokenUse: "run_event_writer",
            writerPurpose: "current_run_terminal",
            dispatchNonce: "fixture-generation",
          }))
        }.signature`,
      );
    }
    const target = {
      projectId: variant === "project-mismatch" ? "other-project" : "project-1",
      runId: variant === "run-mismatch" ? "other-run" : runId,
    };
    bindHostedToolRunAuthorization(target, value);
    assertEquals(hasHostedToolRunAuthorization(target, target), variant === "canonical");
    const spoofed = { ...target, runIdBindsToolAuthorization: true };
    assertEquals(hasHostedToolRunAuthorization(spoofed, target), false);
  }
});

it("binds an account chat run's tools with no project only after its run project verified", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const homeProject = "22222222-2222-4222-8222-222222222222";
  const terminalToken = `header.${
    btoa(JSON.stringify({
      runId,
      canonicalRunId: runId,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      dispatchNonce: "fixture-generation",
    }))
  }.signature`;
  for (
    const variant of [
      "account-chat",
      "unverified-run-project",
      "target-names-a-project",
    ] as const
  ) {
    const value = {
      projectId: null,
      durableRootRun: { runId, messageId: "message-1" },
      ...(variant === "unverified-run-project" ? {} : { serverResolvedRunProjectId: homeProject }),
    } as unknown as ParsedHostedChatRequest;
    registerHostedTerminalCredential(value, terminalToken);
    const target = {
      projectId: variant === "target-names-a-project" ? homeProject : null,
      runId,
    };
    bindHostedToolRunAuthorization(target, value);
    const bound = variant === "account-chat";
    // The tool context of an account chat names no project, as null or absent.
    assertEquals(hasHostedToolRunAuthorization(target, { projectId: null, runId }), bound);
    assertEquals(hasHostedToolRunAuthorization(target, { runId }), bound);
    assertEquals(getHostedToolApprovalRunId(target, { runId }), bound ? runId : undefined);
    // The run's own project is never a tool context's project.
    assertEquals(hasHostedToolRunAuthorization(target, { projectId: homeProject, runId }), false);
  }
});

Deno.test("terminal credential variants preserve the configured API server identity", () => {
  const value = request();
  registerHostedTerminalCredential(value, "synthetic-terminal", "synthetic-events");
  const recorded: Array<AgentServiceMcpServerConfig | undefined> = [];
  const scopes: Array<object | undefined> = [];
  const server = {
    kind: "veryfront-api",
    id: "custom-platform-source",
  } satisfies AgentServiceMcpServerConfig;
  hostedTerminalToolSourceFactory(
    value,
    "https://api.example/mcp",
    (config, metadata?: AgentServiceMcpServerConfig) => {
      recorded.push(metadata);
      scopes.push(getRemoteMCPSharedDiscoveryScope(config));
      return {
        id: config.id ?? "source",
        listTools: async () => [],
        executeTool: async () => ({ ok: true }),
      };
    },
  )({ id: server.id, endpoint: "https://api.example/mcp" }, server);
  assertEquals(recorded.length, 3);
  for (const metadata of recorded) assertStrictEquals(metadata, server);
  assertEquals(typeof scopes[0], "object");
  for (const scope of scopes) assertStrictEquals(scope, scopes[0]);
});

Deno.test("tool approval resolves only the private legacy-to-canonical run mapping", () => {
  const value = request();
  const canonical = "33333333-3333-4333-8333-333333333333";
  registerHostedTerminalCredential(
    value,
    `header.${
      btoa(JSON.stringify({
        runId: "run-1",
        canonicalRunId: canonical,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: "fixture-generation",
      }))
    }.signature`,
  );
  const target = { projectId: "project-1", runId: "run-1", approvalRunId: "forged-public-route" };
  bindHostedToolRunAuthorization(target, value);
  assertEquals(getHostedToolApprovalRunId(target, target), canonical);
  assertEquals(getHostedToolApprovalRunId({ ...target }, target), undefined);
  assertEquals(getHostedToolApprovalRunId(target, { ...target, runId: canonical }), undefined);
  assertEquals(
    getHostedToolApprovalRunId(target, { ...target, projectId: "other-project" }),
    undefined,
  );
});
