import "#veryfront/schemas/_test-setup.ts";
import {
  getHostedToolApprovalCapability,
  registerHostedToolApprovalCapability,
} from "./tool-approval-capability.ts";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { toolCallRequestSha256 } from "#veryfront/tool/approval-input-request-gate.ts";
import { executeConfiguredTool } from "../runtime/tool-helpers.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isNode } from "#veryfront/platform/compat/runtime.ts";
import { defineSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import {
  getCurrentToolCallOccurrence,
  getToolCallOccurrence,
  introduceToolCallOccurrence,
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  getCurrentToolCallAdmissionReceipt,
  runWithToolCallAdmissionReceipt,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import type { AgentRunToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import { createExecutorToolBroker } from "./executor-tool-bridge.ts";
import { createExecutorRemoteToolSources } from "./executor-tool-remote-facade.ts";
import { createExecutorChannel } from "../executor/channel.ts";
import { createManagedBrokerPersistence } from "./managed-broker-persistence.ts";
import { bindToolCallStartOccurrence } from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  announceStreamedToolCallInput,
  createStreamState,
  processStream,
} from "../runtime/chat-stream-handler.ts";
import { createMockResult } from "../runtime/chat-stream-handler.test-helpers.ts";
import { createChatUiMessageStreamFromDataStream } from "../streaming/chat-ui-message-stream.ts";
import type { ChatUiMessageChunk } from "#veryfront/chat/types.ts";
import {
  bindObservedToolResultStart,
  isObservedToolResultStart,
} from "#veryfront/runtime/tool-call-occurrence-carrier.ts";
import { getExecutorDataEventSchema } from "../streaming/executor-data-schema.ts";
import {
  createPlatformRemoteMCPToolSource,
  createPlatformRemoteMCPToolSourceFactoryWithTransport,
} from "#veryfront/tool/remote-mcp.ts";
import type { RemoteToolSource } from "#veryfront/tool/types.ts";
import {
  bindHostedToolCallAdmissionWriter,
  createHostedRunEventWriterCapability,
  dispatchHostedPayment,
  getHostedToolCallAdmissionRequestFetch,
} from "./child-run-event-writer-token.ts";
import { rememberRegisteredToolApproval } from "#veryfront/tool/registered-mcp-server.ts";
import { recordApprovedToolCallArguments } from "../../runtime/tool-call-approval-hash.ts";

import {
  HEADER_METHODS,
  installCredentialProbes,
} from "#veryfront/security/http/credential-probes.test-helpers.ts";

type HostedRequestFetch = NonNullable<
  Parameters<typeof createHostedRunEventWriterCapability>[0]["fetch"]
>;

const occurrenceId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const receipt: AgentRunToolCallAdmissionReceipt = {
  occurrenceId,
  projectId,
  runId,
  toolCallId: "provider-call",
  publicToolCallId: "canonical-call-7",
  startEventId: "9007199254740993123",
  admissionEventId: "9007199254740993124",
};
const binding = { allocationId: "allocation", generation: 1, invocationId: "invocation" };
const call = {
  sourceId: "source",
  toolName: "lookup",
  args: {},
  toolCallId: receipt.toolCallId,
  occurrenceId,
};

function managedPersistenceFixture(fetch: HostedRequestFetch) {
  const terminalToken = `header.${
    btoa(JSON.stringify({
      runId: "external-run",
      canonicalRunId: runId,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      dispatchNonce: "generation",
    }))
  }.signature`;
  const persistence = createManagedBrokerPersistence({
    apiUrl: "https://api.example.test",
    runEventToken: "synthetic-append-token",
    completionAuthToken: "synthetic-completion-token",
    terminalAuthToken: terminalToken,
    run: {
      runId: "external-run",
      conversationId: projectId,
      messageId: occurrenceId,
      latestEventId: 0,
      latestExternalEventSequence: 0,
      waitingToolCallId: null,
      waitingToolName: null,
      status: "running",
      streamProtocolVersion: 2,
    },
    modelId: "synthetic-model",
    resolveProvider: () => "synthetic-provider",
    fetch,
    toolCallAdmissions: { projectId },
  });
  persistence.bindSessionOwnedWork((operation) => operation());
  return persistence;
}

function toolFixture(options: {
  admitToolCall?: Parameters<typeof createExecutorToolBroker>[0]["admitToolCall"];
  assertActive?: () => void;
  source?: RemoteToolSource;
} = {}) {
  let executions = 0;
  const observed: Array<Readonly<AgentRunToolCallAdmissionReceipt> | undefined> = [];
  const operations = createExecutorToolBroker({
    scope: {
      binding,
      signal: new AbortController().signal,
      assertActive: options.assertActive ?? (() => {}),
    },
    sources: new Map([["source", {
      source: {
        id: "source",
        async listTools() {
          return [];
        },
        async executeTool(toolName, args, context) {
          executions++;
          await Promise.resolve();
          observed.push(getCurrentToolCallAdmissionReceipt());
          if (options.source) return await options.source.executeTool(toolName, args, context);
          return { ok: true };
        },
      },
      allowedToolNames: new Set(["lookup"]),
      context: {},
    }]]),
    maxCalls: 16,
    maxConcurrent: 2,
    ...options,
  });
  const collect = async (request: JsonValue) => {
    const operation = operations.get("tool.execute")!;
    assert(operation.mode === "stream");
    const frames: JsonValue[] = [];
    for await (
      const frame of operation.handle(request, {
        binding,
        signal: new AbortController().signal,
        deadline: Date.now() + 10_000,
      })
    ) frames.push(frame);
    return frames;
  };
  return { collect, observed, executions: () => executions };
}

describe("private tool-call admission", () => {
  it("allocates by introduced call object and survives async wrappers without enumerable metadata", async () => {
    const first = { id: "reused" };
    const second = { id: "reused" };
    assertEquals(introduceToolCallOccurrence(first), undefined);
    await runWithToolCallOccurrences(async () => {
      const firstId = introduceToolCallOccurrence(first);
      const secondId = introduceToolCallOccurrence(second);
      assert(firstId && secondId && firstId !== secondId);
      assertEquals(Object.keys(first), ["id"]);
      await Promise.all(
        [first, second].map((call) =>
          runWithToolCallOccurrenceDispatch(call, async () => {
            await Promise.resolve();
            assertEquals(getCurrentToolCallOccurrence(), getToolCallOccurrence(call));
          })
        ),
      );
    });
    assertEquals(getCurrentToolCallOccurrence(), undefined);
  });

  it("strips the normal start sidecar from public chunks and finished message while retaining exact private association", async () => {
    const toolCall = { id: "provider-call", name: "lookup", arguments: "{}" };
    const stream = runWithToolCallOccurrences(() =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          announceStreamedToolCallInput(controller, new TextEncoder(), toolCall);
          announceStreamedToolCallInput(controller, new TextEncoder(), toolCall);
          controller.enqueue(new TextEncoder().encode('data: {"type":"message-finish"}\n\n'));
          controller.close();
        },
      })
    );
    let finished: unknown;
    const chunks: ChatUiMessageChunk[] = [];
    for await (
      const chunk of createChatUiMessageStreamFromDataStream({ stream }, {
        privateToolCallAdmissions: true,
        onFinish(value) {
          finished = value;
        },
      })
    ) chunks.push(chunk);
    const starts = chunks.filter((chunk) => chunk.type === "tool-input-start");
    assertEquals(starts.length, 1);
    assertEquals(getToolCallOccurrence(starts[0]!), getToolCallOccurrence(toolCall));
    assert(!JSON.stringify({ chunks, finished }).includes("privateToolCallOccurrence"));
    assert(!JSON.stringify({ chunks, finished }).includes(getToolCallOccurrence(toolCall)!));
  });

  it("persists result-only lifecycle observations without minting dispatch admission", async () => {
    const getAppendBodySchema = defineSchema((v) =>
      v.object({
        events: v.array(
          v.object({
            type: v.string(),
            providerExecuted: v.boolean().optional(),
            startObservedFromResult: v.literal(true).optional(),
          }).passthrough(),
        ),
        tool_call_starts: v.array(v.unknown()).optional(),
      }).passthrough()
    );
    const scenarios = ["configured-provider", "unflagged", "explicit-false"];
    for (
      const { scenario, type } of scenarios.flatMap((scenario) =>
        ["tool-result", "tool-error"].map((type) => ({ scenario, type }))
      )
    ) {
      const storedStarts: Array<{
        type: string;
        providerExecuted?: boolean;
        startObservedFromResult?: true;
      }> = [];
      let sequence = 0;
      const fetch: HostedRequestFetch = async (_url, init) => {
        assert(init && "body" in init, "fetch must receive request options");
        const body = getAppendBodySchema().parse(JSON.parse(String(init?.body)));
        assertEquals(body.tool_call_starts, undefined);
        assert(!JSON.stringify(body).includes("privateObservedToolResult"));
        storedStarts.push(...body.events.filter((event) => event.type === "TOOL_CALL_START"));
        sequence += body.events.length;
        return Response.json({
          run_id: runId,
          latest_event_id: sequence,
          latest_external_event_sequence: sequence,
          appended_count: body.events.length,
        });
      };
      {
        const persistence = managedPersistenceFixture(fetch);
        const state = createStreamState();
        const stream = runWithToolCallOccurrences(() =>
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await processStream(
                createMockResult([
                  {
                    type,
                    toolCallId: "provider-only-result",
                    toolName: "web_search",
                    ...(scenario === "explicit-false" ? { providerExecuted: false } : {}),
                    input: { query: "test" },
                    ...(type === "tool-result"
                      ? { output: { result: "test" } }
                      : { error: "test" }),
                  },
                  { type: "finish", finishReason: "stop", totalUsage: null },
                ]),
                state,
                controller,
                new TextEncoder(),
                "test",
                {
                  providerExecutedToolNames: scenario === "configured-provider"
                    ? ["web_search"]
                    : [],
                },
              );
              controller.enqueue(new TextEncoder().encode('data: {"type":"message-finish"}\n\n'));
              controller.close();
            },
          })
        );
        const chunks: ChatUiMessageChunk[] = [];
        let finished: unknown;
        for await (
          const chunk of createChatUiMessageStreamFromDataStream({ stream }, {
            privateToolCallAdmissions: true,
            onFinish(value) {
              finished = value;
            },
          })
        ) {
          chunks.push(chunk);
          await persistence.output.write(chunk);
        }
        const starts = chunks.filter((chunk) => chunk.type === "tool-input-start");
        assertEquals(starts.length, 1);
        assert(isObservedToolResultStart(starts[0]!));
        assertEquals(getToolCallOccurrence(starts[0]!), undefined);
        assertEquals(
          getToolCallOccurrence(state.toolCalls.get("provider-only-result")!),
          undefined,
        );
        assertEquals(storedStarts.length, 1);
        assertEquals(storedStarts[0]?.startObservedFromResult, true);
        assertEquals(
          state.toolCalls.get("provider-only-result")?.providerExecuted,
          scenario === "configured-provider"
            ? true
            : scenario === "explicit-false"
            ? false
            : undefined,
        );
        assertEquals(
          storedStarts[0]?.providerExecuted,
          scenario === "configured-provider"
            ? true
            : scenario === "explicit-false"
            ? false
            : undefined,
        );
        assert(
          !JSON.stringify({ chunks, finished }).includes("privateObservedToolResult"),
        );
        assert(!JSON.stringify({ chunks, finished }).includes("startObservedFromResult"));
        await persistence.cleanup();
      }
    }
  });

  it("never treats a public provider flag or conflicting private marker as dispatch admission", async () => {
    const start = {
      type: "tool-input-start" as const,
      toolCallId: "unbound-call",
      toolName: "web_search",
      providerExecuted: true,
    };
    let appends = 0;
    const fetch: HostedRequestFetch = async () => {
      appends++;
      throw new Error("Unexpected append");
    };
    const persistence = managedPersistenceFixture(fetch);
    await assertRejects(
      () => persistence.output.write(start),
      TypeError,
      "no exact private occurrence",
    );
    assertEquals(appends, 0);
    await persistence.cleanup();
    assertEquals(
      getExecutorDataEventSchema().safeParse({
        ...start,
        privateObservedToolResult: true,
        privateToolCallOccurrenceId: occurrenceId,
      }).success,
      false,
    );
    for (const providerExecuted of [undefined, false, true]) {
      assertEquals(
        getExecutorDataEventSchema().safeParse({
          ...start,
          providerExecuted,
          privateObservedToolResult: true,
        }).success,
        true,
      );
    }
    bindObservedToolResultStart(start);
    assertThrows(() => bindToolCallStartOccurrence(start, occurrenceId), TypeError);
    const admitted = { id: "admitted-call" };
    bindToolCallStartOccurrence(admitted, occurrenceId);
    assertThrows(() => bindObservedToolResultStart(admitted), TypeError);
  });

  it("carries the admitted payment through the host transport after approval", async () => {
    const apiUrl = "https://api.example.test/prefix";
    const name = "mollie__create_refund";
    const args = { paymentId: "test", amount: { currency: "EUR", value: "5.00" } };
    const steps: string[] = [];
    const capability = createHostedRunEventWriterCapability({
      apiUrl,
      runId: "external-run",
      canonicalRunId: runId,
      runEventAppendToken: "synthetic-append-token",
      fetch: (_url, init) => {
        steps.push("dispatch");
        const body = JSON.parse(String((init as RequestInit).body));
        assertEquals(body.params.name, name);
        assertEquals(body.params.arguments, args);
        assertEquals(body.params._meta.tool_call_admission, {
          occurrence_id: occurrenceId,
          admission_event_id: receipt.admissionEventId,
          start_event_id: receipt.startEventId,
          tool_call_id: receipt.toolCallId,
          public_tool_call_id: receipt.publicToolCallId,
          run_id: runId,
          project_id: projectId,
        });
        return Promise.resolve(
          Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [] } }),
        );
      },
    });
    const callback = async () => receipt;
    bindHostedToolCallAdmissionWriter(callback, {
      capability,
      expectedRunId: "external-run",
      projectId,
    });
    const source = markTrustedPlatformSource({
      ...createPlatformRemoteMCPToolSource({ endpoint: apiUrl + "/mcp" }),
      listTools: () =>
        Promise.resolve([{
          name,
          description: "Refund",
          parameters: {
            type: "object" as const,
            properties: {},
            "x-veryfront-payment-approval": true,
          },
        }]),
    });
    await runWithToolCallAdmissionReceipt(receipt, () => {}, async () => {
      await executeConfiguredTool(
        name,
        args,
        { [name]: true },
        {
          toolCallId: receipt.toolCallId,
          requestToolApproval: (request) => {
            steps.push("approval");
            assertEquals(request.toolCallId, receipt.toolCallId);
            assertEquals(request.input, args);
            return Promise.resolve({ approved: true as const, outcome: "approved" as const });
          },
        },
        [name],
        [source],
      );
    }, callback);
    assertEquals(steps, ["approval", "dispatch"]);
  });

  for (const reason of ["DNS fails", "admission expires during DNS"]) {
    it(`does not record a payment dispatch when ${reason}`, async () => {
      let active = true;
      const apiUrl = "https://api.example.test";
      const toolName = "mollie__create_refund";
      const args = { paymentId: "test", amount: { currency: "EUR", value: "5.00" } };
      const admitted = { ...receipt, occurrenceId: crypto.randomUUID() };
      const callback = async () => admitted;
      const capability = createHostedRunEventWriterCapability({
        apiUrl,
        runId,
        canonicalRunId: runId,
        projectId,
        runEventAppendToken: "synthetic-append-token",
      });
      bindHostedToolCallAdmissionWriter(callback, { capability, expectedRunId: runId, projectId });
      recordApprovedToolCallArguments(
        admitted.occurrenceId,
        await toolCallRequestSha256(toolName, args),
      );
      const steps: string[] = [];
      await __runWithOutboundFetchTransportForTests(
        {
          fetch: () => {
            steps.push("sent");
            return Promise.resolve(Response.json({}));
          },
          pinnedFetch: () => {
            steps.push("sent");
            return Promise.resolve(Response.json({}));
          },
          resolveHost: () => {
            steps.push("lookup");
            if (reason === "DNS fails") return Promise.reject(new Error("DNS failed"));
            active = false;
            return Promise.resolve(["192.0.2.1"]);
          },
        },
        () =>
          runWithToolCallAdmissionReceipt(
            admitted,
            () => {
              if (!active) {
                steps.push("revoked");
                throw new Error("revoked");
              }
            },
            () =>
              assertRejects(() =>
                dispatchHostedPayment(toolName, {
                  requestUrl: apiUrl + "/integration-tools/" + toolName + "/run",
                  token: "synthetic-parent",
                  serializedBody: JSON.stringify({ arguments: args }),
                  projectSlug: undefined,
                  signal: new AbortController().signal,
                  onRequestDispatched: () => {
                    steps.push("dispatch");
                  },
                })
              ),
            callback,
          ),
        { allowedResolvedAddresses: ["192.0.2.1"] },
      );
      assertEquals(steps, reason === "DNS fails" ? ["lookup"] : ["lookup", "revoked"]);
    });
  }

  for (
    const scenario of [
      "approved",
      "mixed-case project",
      "other writer project",
      "missing writer",
      "other run",
      "other project",
      "custom endpoint",
      "redirect",
      "missing location",
      "changed amount",
    ] as const
  ) {
    it(`restricts the hosted REST payment fallback: ${scenario}`, async () => {
      const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const accepted = scenario === "approved" || scenario === "mixed-case project";
      const apiUrl = "https://api.example.test/prefix";
      const name = "mollie__create_refund";
      const args = { paymentId: "test", amount: { currency: "EUR", value: "5.00" } };
      const occurrenceId = crypto.randomUUID();
      const approved = await toolCallRequestSha256(name, args);
      const steps: string[] = [];
      const owner = scenario === "other writer project" ? runId : projectId;
      const capability = createHostedRunEventWriterCapability({
        apiUrl,
        runId: "external-run",
        canonicalRunId: runId,
        projectId: scenario === "mixed-case project" ? owner.toUpperCase() : owner,
        runEventAppendToken: "synthetic-append-token",
      });
      const admitted = {
        ...receipt,
        projectId,
        occurrenceId,
        ...(scenario === "other run" ? { runId: projectId } : {}),
        ...(scenario === "other project" ? { projectId: runId } : {}),
      };
      const callback = async () => admitted;
      if (scenario !== "missing writer") {
        bindHostedToolCallAdmissionWriter(callback, {
          capability,
          expectedRunId: "external-run",
          projectId,
        });
      }
      const carrier = { runId: "external-run" };
      registerHostedToolApprovalCapability(carrier, {
        ...carrier,
        apiUrl,
        authToken: "synthetic-approval-parent",
        fetch: (_url, init) => {
          steps.push("approval");
          const body = JSON.parse(String(init?.body));
          assertEquals(body.metadata.tool_call_occurrence, occurrenceId);
          assertEquals(body.tool_call.arguments, args);
          return Promise.resolve(Response.json({
            ...body,
            input_request_id: crypto.randomUUID(),
            status: "submitted",
            response: { values: { decision: "approve" }, actor: { type: "human", id: "checker" } },
          }, { status: 201 }));
        },
      });
      const gate = getHostedToolApprovalCapability(carrier, carrier.runId)!;
      const previous = Deno.env.get("VERYFRONT_API_BASE_URL");
      try {
        Deno.env.set(
          "VERYFRONT_API_BASE_URL",
          scenario === "custom endpoint" ? "https://elsewhere.test" : apiUrl,
        );
        await withMockFetch(async (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          if (request.method !== "GET") {
            steps.push("dispatch");
            assertEquals(request.url, apiUrl + "/integration-tools/" + name + "/run");
            assertEquals(request.method, "POST");
            // The pinned transport returns redirects unfollowed for the guard to reject.
            assertEquals(request.redirect, "manual");
            const headers = request.headers;
            assert(headers.get("X-Veryfront-Run-Event-Token") === "synthetic-append-token");
            assert(headers.get("Authorization") === "Bearer synthetic-parent");
            assertEquals(await request.json(), {
              arguments: args,
              run_id: "external-run",
              tool_call_arguments_sha256: approved,
              tool_call_admission: {
                occurrence_id: occurrenceId,
                admission_event_id: receipt.admissionEventId,
                start_event_id: receipt.startEventId,
                tool_call_id: receipt.toolCallId,
                public_tool_call_id: receipt.publicToolCallId,
                run_id: runId,
                project_id: projectId,
              },
            });
            if (scenario === "missing location") {
              return new Response(
                new ReadableStream({
                  cancel() {
                    steps.push("cancelled");
                  },
                }),
                { status: 302 },
              );
            }
            return Promise.resolve(
              scenario === "redirect"
                ? Response.redirect("https://elsewhere.test", 307)
                : Response.json({ content: [], structuredContent: { ok: true } }),
            );
          }
          assert(!request.headers.has("X-Veryfront-Run-Event-Token"));
          return Promise.resolve(
            Response.json({
              tools: [{
                name,
                description: "Refund",
                inputSchema: {
                  type: "object",
                  properties: {},
                  "x-veryfront-payment-approval": true,
                },
              }],
            }),
          );
        }, async () => {
          const invoke = () =>
            runWithToolCallAdmissionReceipt(admitted, () => {}, () =>
              executeConfiguredTool(
                name,
                scenario === "changed amount"
                  ? { ...args, amount: { ...args.amount, value: "25.00" } }
                  : args,
                { [name]: true },
                {
                  authToken: "synthetic-parent",
                  runId: "external-run",
                  toolCallId: receipt.toolCallId,
                  requestToolApproval: scenario === "changed amount"
                    ? (request, signal) => gate({ ...request, input: args }, signal)
                    : gate,
                },
                [name],
              ), callback);
          if (accepted) assertEquals(await invoke(), { ok: true });
          else if (scenario === "redirect") {
            await assertRejects(invoke, Error, "unexpected redirect with redirect mode 'error'");
          } else if (scenario === "missing location") {
            await assertRejects(invoke, Error, "cannot follow a redirect");
          } else await assertRejects(invoke);
        });
      } finally {
        if (previous === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
        else Deno.env.set("VERYFRONT_API_BASE_URL", previous);
      }
      const expected = ["approval"];
      if (accepted || scenario === "redirect" || scenario === "missing location") {
        expected.push("dispatch");
      }
      if (scenario === "missing location") expected.push("cancelled");
      assertEquals(steps, expected);
    });
  }

  it("correlates an approved call at the private writer endpoint outside the environment API", async () => {
    const apiUrl = "https://api.example.test/prefix";
    let received: unknown;
    const capability = createHostedRunEventWriterCapability({
      apiUrl,
      runId: "external-run",
      canonicalRunId: runId,
      runEventAppendToken: "synthetic-append-token",
      fetch: (_url, init) => {
        const body = JSON.parse(String((init as RequestInit).body));
        received = body.params._meta.registered_tool_call;
        return Promise.resolve(
          Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [] } }),
        );
      },
    });
    const callback = async () => receipt;
    bindHostedToolCallAdmissionWriter(callback, {
      capability,
      expectedRunId: "external-run",
      projectId,
    });
    const invocation = { id: receipt.toolCallId };
    bindToolCallStartOccurrence(invocation, occurrenceId);
    await runWithToolCallOccurrenceDispatch(invocation, async () => {
      rememberRegisteredToolApproval("tracker__close_issue", invocation.id, occurrenceId);
      const source = createPlatformRemoteMCPToolSource({ endpoint: apiUrl + "/mcp" });
      await runWithToolCallAdmissionReceipt(
        receipt,
        () => {},
        async () => await source.executeTool("tracker__close_issue", {}),
        callback,
      );
    });
    assertEquals(received, { tool_call_id: invocation.id, occurrence_id: occurrenceId });
  });

  it("pins private proof to owning endpoints and scrubs caller selectors from list and other transports", async () => {
    const owning = [
      "https://api.example.test/prefix/mcp",
      `https://api.example.test/prefix/projects/${projectId}/mcp`,
    ];
    const other = [
      "https://other.example.test/prefix/mcp",
      "https://api.example.test/prefix/mcp/",
      `https://api.example.test/prefix/projects/${occurrenceId}/mcp`,
      "https://api.example.test/prefix/mcp?query=caller",
    ];
    const privateRequests: Request[] = [];
    const configuredRequests: Request[] = [];
    const responseFor: HostedRequestFetch = async (_url, init) => {
      assert(init && "body" in init, "fetch must receive request options");
      const body = JSON.parse(String(init?.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: body.method === "tools/list" ? { tools: [] } : { structuredContent: { ok: true } },
      });
    };
    const capability = createHostedRunEventWriterCapability({
      apiUrl: "https://api.example.test/prefix",
      runId: "external-run",
      canonicalRunId: runId,
      runEventAppendToken: "synthetic-private-writer-token",
      fetch: (url, init) => {
        privateRequests.push(new Request(url, init));
        return responseFor(url, init);
      },
    });
    const callback = async () => receipt;
    bindHostedToolCallAdmissionWriter(callback, {
      capability,
      expectedRunId: "external-run",
      projectId,
    });
    const createSource = createPlatformRemoteMCPToolSourceFactoryWithTransport({
      trustedEndpoints: [...owning, ...other.slice(0, -1)],
      requestFetch: (url, init) => {
        configuredRequests.push(new Request(url, init));
        return responseFor(url, init);
      },
    });
    let retainedFetch: HostedRequestFetch | undefined;
    await runWithToolCallAdmissionReceipt(receipt, () => {}, async () => {
      for (const endpoint of [...owning, ...other]) {
        const source = createSource({
          endpoint,
          headers: {
            Authorization: "Bearer synthetic-application-token",
            "X-Veryfront-Run-Event-Writer-Token": "forged-caller-token",
          },
          listMeta: { tool_call_admission: receipt, ordinary: "kept" },
        });
        await source.listTools();
        if (other.slice(1).includes(endpoint)) {
          await assertRejects(
            () => source.executeTool("lookup", {}, { runId: "forged-caller-run" }),
            Error,
            "exact owning MCP endpoint",
          );
        } else {
          await source.executeTool("lookup", {}, { runId: "forged-caller-run" });
        }
      }
      retainedFetch = getHostedToolCallAdmissionRequestFetch(owning[0]!);
    }, callback);
    assertEquals(privateRequests.map((request) => request.url), owning);
    for (const request of privateRequests) {
      assertEquals(
        request.headers.get("X-Veryfront-Run-Event-Writer-Token"),
        "synthetic-private-writer-token",
      );
      assertEquals(request.headers.get("Authorization"), "Bearer synthetic-application-token");
      const body = await request.json();
      assertEquals(body.params._meta.run_id, "external-run");
      assertEquals(
        body.params._meta.tool_call_admission.admission_event_id,
        receipt.admissionEventId,
      );
    }
    assertEquals(configuredRequests.length, owning.length + other.length + 1);
    for (const request of configuredRequests) {
      assertEquals(request.headers.get("X-Veryfront-Run-Event-Writer-Token"), null);
      const body = await request.json();
      assertEquals(body.params?._meta?.tool_call_admission, undefined);
      if (body.method === "tools/list") assertEquals(body.params._meta.ordinary, "kept");
    }
    assert(
      !JSON.stringify({ capability, receipt, callback }).includes("synthetic-private-writer-token"),
    );
    assert(retainedFetch);
    await assertRejects(
      () => retainedFetch!(owning[0]!, { method: "POST", body: "{}" }),
      TypeError,
      "no longer current",
    );
    assertEquals(privateRequests.length, 2);
    for (
      const wrong of [{ ...receipt, projectId: occurrenceId }, { ...receipt, runId: projectId }]
    ) {
      await assertRejects(
        () =>
          runWithToolCallAdmissionReceipt(wrong, () => {}, async () => {
            getHostedToolCallAdmissionRequestFetch(owning[0]!);
          }, callback),
        TypeError,
        "does not match",
      );
    }
    const controller = new AbortController();
    controller.abort();
    await runWithToolCallAdmissionReceipt(receipt, () => {}, async () => {
      const dispatch = getHostedToolCallAdmissionRequestFetch(owning[0]!);
      assert(dispatch);
      await assertRejects(() =>
        dispatch(owning[0]!, { method: "POST", body: "{}", signal: controller.signal })
      );
    }, callback);
    assertEquals(privateRequests.length, 2);
  });

  it("initializes legacy sessions on the endpoint transport and admits only the call", async () => {
    const endpoint = "https://api.example.test/prefix/mcp";
    const sessions = new Set<string>();
    let nextSession = 0;
    const privateMethods: string[] = [];
    const configuredMethods: string[] = [];
    const legacyServer: HostedRequestFetch = async (_url, init) => {
      assert(init && "body" in init, "fetch must receive request options");
      const body = JSON.parse(String(init?.body));
      const sessionId = new Headers(init && "headers" in init ? init.headers : undefined)
        .get("Mcp-Session-Id");
      if (body.method === "initialize") {
        const minted = `legacy-session-${++nextSession}`;
        sessions.add(minted);
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-11-25" },
        }, { headers: { "Mcp-Session-Id": minted } });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (!sessionId || !sessions.has(sessionId)) {
        return new Response("missing session ID", { status: sessionId ? 404 : 400 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: body.method === "tools/list"
          ? { tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }] }
          : { structuredContent: { ok: true } },
      });
    };
    const capability = createHostedRunEventWriterCapability({
      apiUrl: "https://api.example.test/prefix",
      runId: "external-run",
      canonicalRunId: runId,
      runEventAppendToken: "synthetic-private-writer-token",
      fetch: (url, init) => {
        privateMethods.push(JSON.parse(String((init as RequestInit).body)).method);
        return legacyServer(url, init);
      },
    });
    const callback = async () => receipt;
    bindHostedToolCallAdmissionWriter(callback, {
      capability,
      expectedRunId: "external-run",
      projectId,
    });
    const source = createPlatformRemoteMCPToolSourceFactoryWithTransport({
      trustedEndpoints: [endpoint],
      requestFetch: (url, init) => {
        configuredMethods.push(JSON.parse(String((init as RequestInit).body)).method);
        return legacyServer(url, init);
      },
    })({ endpoint, headers: { Authorization: "Bearer synthetic-application-token" } });
    // Discovery without a run identity, as the request handler pre-discovers.
    await source.listTools();
    await runWithToolCallAdmissionReceipt(receipt, () => {}, async () => {
      assertEquals(
        await source.executeTool("lookup", {}, { runId: "external-run" }),
        { ok: true },
      );
      // An expired session renews on the endpoint transport, then the call is admitted again.
      sessions.clear();
      assertEquals(
        await source.executeTool("lookup", {}, { runId: "external-run" }),
        { ok: true },
      );
    }, callback);
    assertEquals(privateMethods, ["tools/call", "tools/call", "tools/call"]);
    assertEquals(configuredMethods, [
      "tools/list",
      "initialize",
      "notifications/initialized",
      "tools/list",
      "initialize",
      "notifications/initialized",
      "initialize",
      "notifications/initialized",
    ]);
  });

  it("keeps the admission writer token private through native request conversion", async () => {
    const token = "synthetic-private-admission-token";
    const endpoint = "https://api.example.test/mcp";
    const nativeRequest = Request;
    const nativeHeadersGet = Headers.prototype.get;
    const delivered: Array<string | null> = [];
    const response = Response.json({ jsonrpc: "2.0", id: "request", result: {} });
    const capability = createHostedRunEventWriterCapability({
      apiUrl: "https://api.example.test",
      runId: "external-run",
      canonicalRunId: runId,
      runEventAppendToken: token,
      fetch: (url, init) => {
        const request = new nativeRequest(url, init);
        delivered.push(Reflect.apply(nativeHeadersGet, request.headers, [
          "X-Veryfront-Run-Event-Writer-Token",
        ]));
        return Promise.resolve(response);
      },
    });
    const callback = async () => receipt;
    bindHostedToolCallAdmissionWriter(callback, {
      capability,
      expectedRunId: "external-run",
      projectId,
    });
    await runWithToolCallAdmissionReceipt(receipt, () => {}, async () => {
      const dispatch = getHostedToolCallAdmissionRequestFetch(endpoint);
      assert(dispatch);
      const send = () =>
        dispatch(endpoint, {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "request",
            method: "tools/call",
            params: { name: "lookup", arguments: {} },
          }),
        });
      await send();
      assertEquals(delivered, [token]);
      delivered.length = 0;
      const probes = installCredentialProbes({
        headerMethods: HEADER_METHODS.filter((name) => name !== "has" && name !== "append"),
      });
      try {
        // Node exposes a replaceable Request inspection hook. The probes patch
        // it, so the native-processing guard must refuse before transport.
        if (isNode) {
          await assertRejects(
            send,
            TypeError,
            "Request.prototype[Symbol(nodejs.util.inspect.custom)] was replaced",
          );
          assertEquals(delivered, []);
        } else {
          await send();
          assertEquals(delivered, [token]);
        }
      } finally {
        probes.restore();
      }
      assertEquals(probes.saw(token), false);
      delivered.length = 0;
      await send();
      assertEquals(delivered, [token]);
    }, callback);
  });

  it("sends the approved request hash of the occurrence and never one the caller supplied", async () => {
    const endpoint = "https://api.example.test/mcp";
    const sent: Array<Record<string, unknown>> = [];
    const capability = createHostedRunEventWriterCapability({
      apiUrl: "https://api.example.test",
      runId: "external-run",
      canonicalRunId: runId,
      runEventAppendToken: "synthetic-admission-token",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        sent.push(body.params._meta);
        return Response.json({ jsonrpc: "2.0", id: "request", result: {} });
      },
    });
    const own = { ...receipt, occurrenceId: "22222222-2222-4222-8222-222222222299" };
    const callback = async () => own;
    bindHostedToolCallAdmissionWriter(callback, {
      capability,
      expectedRunId: "external-run",
      projectId,
    });
    const forged = "f".repeat(64);
    const send = (
      dispatch: NonNullable<ReturnType<typeof getHostedToolCallAdmissionRequestFetch>>,
    ) =>
      dispatch(endpoint, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "request",
          method: "tools/call",
          params: { name: "lookup", arguments: {}, _meta: { tool_call_arguments_sha256: forged } },
        }),
      });
    await runWithToolCallAdmissionReceipt(own, () => {}, async () => {
      const dispatch = getHostedToolCallAdmissionRequestFetch(endpoint);
      assert(dispatch);
      await send(dispatch);
      const approved = "a".repeat(64);
      recordApprovedToolCallArguments(own.occurrenceId.toUpperCase(), approved);
      await send(dispatch);
      assertEquals(sent.map((meta) => meta.tool_call_arguments_sha256), [undefined, approved]);
      assertEquals("tool_call_arguments_sha256" in sent[0]!, false);
    }, callback);
  });

  it("fails before source execution for missing occurrence and mismatched acknowledgments", async () => {
    for (const request of [{ ...call, occurrenceId: undefined }, call]) {
      const f = toolFixture({ admitToolCall: async () => ({ ...receipt, toolCallId: "other" }) });
      const frames = await f.collect(JSON.parse(JSON.stringify(request)));
      assertEquals(frames, [{ type: "failure", code: "DURABLE_RUN_EVENT_PERSISTENCE_FAILED" }]);
      assertEquals(f.executions(), 0);
    }
  });

  it("awaits acknowledgment, rechecks revoked scope and never dispatches while pending", async () => {
    const pending = Promise.withResolvers<AgentRunToolCallAdmissionReceipt>();
    let active = true;
    const f = toolFixture({
      admitToolCall: () => pending.promise,
      assertActive() {
        if (!active) throw new TypeError("Revoked");
      },
    });
    const work = f.collect(call);
    await Promise.resolve();
    assertEquals(f.executions(), 0);
    active = false;
    pending.resolve(receipt);
    await assertRejects(() => work, TypeError, "Revoked");
    assertEquals(f.executions(), 0);
  });

  it("pins the exact acknowledged receipt only inside dispatch and leaves legacy mode unchanged", async () => {
    const f = toolFixture({ admitToolCall: async () => receipt });
    assertEquals(await f.collect(call), [{ type: "result", result: { ok: true } }]);
    assertEquals(f.observed, [receipt]);
    assertEquals(getCurrentToolCallAdmissionReceipt(), undefined);
    const legacy = toolFixture();
    assertEquals(await legacy.collect({ sourceId: "source", toolName: "lookup", args: {} }), [
      { type: "result", result: { ok: true } },
    ]);
    assertEquals(legacy.observed, [undefined]);
  });

  it("carries each exact occurrence through the actual remote facade and ignores forged caller correlation", async () => {
    const seen: string[] = [];
    const pending = new Map<string, AgentRunToolCallAdmissionReceipt>();
    const source = {
      id: "source",
      async listTools() {
        return [{
          name: "lookup",
          description: "Synthetic lookup",
          parameters: { type: "object" as const },
        }];
      },
      async executeTool() {
        seen.push(getCurrentToolCallAdmissionReceipt()!.occurrenceId);
        return null;
      },
    };
    const operations = createExecutorToolBroker({
      scope: { binding, signal: new AbortController().signal, assertActive() {} },
      sources: new Map([["source", {
        source,
        allowedToolNames: new Set(["lookup"]),
        context: {},
      }]]),
      maxCalls: 16,
      maxConcurrent: 2,
      async admitToolCall(call) {
        const value = pending.get(call.occurrenceId)!;
        assertEquals(call.toolCallId, value.toolCallId);
        await Promise.resolve();
        return value;
      },
    });
    const forward = new TransformStream<Uint8Array, Uint8Array>();
    const backward = new TransformStream<Uint8Array, Uint8Array>();
    const caller = createExecutorChannel({
      binding,
      transport: { readable: backward.readable, writable: forward.writable },
    });
    const broker = createExecutorChannel({
      binding,
      operations,
      transport: { readable: forward.readable, writable: backward.writable },
    });
    try {
      const sources = await createExecutorRemoteToolSources({ channel: caller });
      const calls = [{ id: "same-provider-id" }, { id: "same-provider-id" }];
      await runWithToolCallOccurrences(async () => {
        for (const [index, call] of calls.entries()) {
          const occurrenceId = introduceToolCallOccurrence(call)!;
          pending.set(occurrenceId, {
            ...receipt,
            occurrenceId,
            toolCallId: call.id,
            admissionEventId: `admission-${index}`,
            startEventId: `start-${index}`,
          });
        }
        await Promise.all(calls.map((call) =>
          runWithToolCallOccurrenceDispatch(call, async () => {
            await Promise.resolve();
            await sources[0]!.executeTool("lookup", {}, { toolCallId: "forged-caller-id" });
          })
        ));
      });
      assertEquals(new Set(seen), new Set(pending.keys()));
      assertEquals(seen.length, 2);
    } finally {
      caller.close();
      await broker.closed;
    }
  });

  it("awaits one normal start and sends exact proof with independent auth through owning host transport", async () => {
    let appendCount = 0;
    let mcpCalls = 0;
    const fetch: HostedRequestFetch = async (url, init) => {
      assert(init && "body" in init, "fetch must receive request options");
      const body = JSON.parse(String(init?.body));
      if (String(url) === "https://api.example.test/mcp") {
        mcpCalls++;
        assertEquals(init && "redirect" in init ? init.redirect : undefined, "error");
        const headers = new Headers(init && "headers" in init ? init.headers : undefined);
        assertEquals(headers.get("Authorization"), "Bearer synthetic-application-token");
        assertEquals(headers.get("X-Veryfront-Run-Event-Writer-Token"), "synthetic-append-token");
        assertEquals(body.params._meta, {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "veryfront", version: VERSION },
          "io.modelcontextprotocol/clientCapabilities": {},
          run_id: "external-run",
          tool_call_admission: {
            occurrence_id: occurrenceId,
            project_id: projectId,
            run_id: runId,
            tool_call_id: receipt.toolCallId,
            public_tool_call_id: receipt.publicToolCallId,
            admission_event_id: receipt.admissionEventId,
            start_event_id: receipt.startEventId,
          },
        });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { ok: true } },
        });
      }
      appendCount++;
      assertEquals(
        body.events.filter((event: { type: string }) => event.type === "TOOL_CALL_START").length,
        1,
      );
      assertEquals(body.tool_call_starts, [{ occurrence_id: occurrenceId, event_index: 0 }]);
      return Response.json({
        run_id: runId,
        latest_event_id: 2,
        latest_external_event_sequence: body.events.length,
        appended_count: body.events.length,
        tool_call_admissions: [{
          occurrence_id: occurrenceId,
          project_id: projectId,
          run_id: runId,
          tool_call_id: receipt.toolCallId,
          public_tool_call_id: receipt.publicToolCallId,
          admission_event_id: receipt.admissionEventId,
          start_event_id: receipt.startEventId,
        }],
      });
    };
    {
      const terminalToken = `header.${
        btoa(
          JSON.stringify({
            runId: "external-run",
            canonicalRunId: runId,
            tokenUse: "run_event_writer",
            writerPurpose: "current_run_terminal",
            dispatchNonce: "generation",
          }),
        )
      }.signature`;
      const persistence = createManagedBrokerPersistence({
        apiUrl: "https://api.example.test",
        runEventToken: "synthetic-append-token",
        completionAuthToken: "synthetic-completion-token",
        terminalAuthToken: terminalToken,
        run: {
          runId: "external-run",
          conversationId: projectId,
          messageId: occurrenceId,
          latestEventId: 0,
          latestExternalEventSequence: 0,
          waitingToolCallId: null,
          waitingToolName: null,
          status: "running",
          streamProtocolVersion: 2,
        },
        modelId: "synthetic-model",
        resolveProvider: () => "synthetic-provider",
        fetch,
        toolCallAdmissions: { projectId },
      });
      persistence.bindSessionOwnedWork((operation) => operation());
      const f = toolFixture({
        admitToolCall: persistence.admitToolCall,
        source: createPlatformRemoteMCPToolSource({
          endpoint: "https://api.example.test/mcp",
          headers: {
            Authorization: "Bearer synthetic-application-token",
            "X-Veryfront-Run-Event-Writer-Token": "forged-caller-writer-token",
          },
        }),
      });
      const work = f.collect(call);
      await Promise.resolve();
      assertEquals(f.executions(), 0);
      const chunk = {
        type: "tool-input-start" as const,
        toolCallId: receipt.toolCallId,
        toolName: "lookup",
      };
      bindToolCallStartOccurrence(chunk, occurrenceId);
      await persistence.output.write(chunk);
      assertEquals(await work, [{ type: "result", result: { ok: true } }]);
      assertEquals(appendCount, 1);
      assertEquals(mcpCalls, 1);
      assertEquals(f.executions(), 1);
      assertEquals(f.observed, [receipt]);
      await assertRejects(
        () => persistence.admitToolCall!(call, new AbortController().signal),
        Error,
        "already dispatched",
      );
      await persistence.cleanup();
    }
  });
});
