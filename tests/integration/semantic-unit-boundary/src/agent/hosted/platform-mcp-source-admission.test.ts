import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { bindToolCallStartOccurrence } from "#veryfront/runtime/tool-call-occurrence.ts";
import { getCurrentToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import type { AgentRunToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import { createExecutorToolBroker } from "#veryfront/agent/hosted/executor-tool-bridge.ts";
import { createManagedBrokerPersistence } from "#veryfront/agent/hosted/managed-broker-persistence.ts";
import type { createHostedRunEventWriterCapability } from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import { getRemoteToolSourceFactory } from "#veryfront/agent/hosted/cloud-agent-config.ts";
import {
  claimPlatformRemoteMCPToolSourceFactory,
  createPlatformRemoteMCPToolSource,
  createRemoteMCPToolSource,
  createRemoteMCPToolSourceFactoryWithTransport,
  type RemoteMCPToolSourceConfig,
} from "#veryfront/tool/remote-mcp.ts";
import {
  __resetPlatformRemoteMCPToolSourceFactoryForTests,
  sealPlatformRemoteMCPToolSourceFactory,
} from "#veryfront/tool/platform-source-claim.ts";
import type { RemoteToolSource } from "#veryfront/tool/types.ts";

// Customer tool code runs inside the same admission scope as host code. Only a
// platform source may send the run's writer token and the call's admission
// receipt to the API's MCP endpoint.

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
  admitToolCall: Parameters<typeof createExecutorToolBroker>[0]["admitToolCall"];
  source: RemoteToolSource;
}) {
  const observed: Array<Readonly<AgentRunToolCallAdmissionReceipt> | undefined> = [];
  const operations = createExecutorToolBroker({
    scope: { binding, signal: new AbortController().signal, assertActive: () => {} },
    sources: new Map([["source", {
      source: {
        id: "source",
        async listTools() {
          return [];
        },
        async executeTool(toolName, args, context) {
          observed.push(getCurrentToolCallAdmissionReceipt());
          return await options.source.executeTool(toolName, args, context);
        },
      },
      allowedToolNames: new Set(["lookup"]),
      context: {},
    }]]),
    maxCalls: 16,
    maxConcurrent: 2,
    admitToolCall: options.admitToolCall,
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
  return { collect, observed };
}

describe("platform MCP source admission", () => {
  const endpoint = "https://api.example.test/mcp";
  type McpCall = { writerToken: string | null; meta: Record<string, unknown> | undefined };

  // Dispatch one admitted managed tool call through the source the factory builds.
  async function dispatchAdmittedCall(
    createSource: (config: RemoteMCPToolSourceConfig) => RemoteToolSource,
    createTransportSource?: (
      requestFetch: typeof fetch,
    ) => (config: RemoteMCPToolSourceConfig) => RemoteToolSource,
  ): Promise<McpCall[]> {
    const calls: McpCall[] = [];
    const respondToMcp = (init: RequestInit | undefined) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "tools/call") {
        calls.push({
          writerToken: new Headers(init?.headers).get("X-Veryfront-Run-Event-Writer-Token"),
          meta: body.params._meta,
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: body.method === "tools/list" ? { tools: [] } : { structuredContent: { ok: true } },
      });
    };
    const fetch: HostedRequestFetch = async (url, init) => {
      if (String(url) === endpoint) return respondToMcp(init);
      const body = JSON.parse(String(init?.body));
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
    const createSourceFor = createTransportSource
      ? createTransportSource((_url, init) => Promise.resolve(respondToMcp(init)))
      : createSource;
    await withMockFetch(async (_url, init) => respondToMcp(init), async () => {
      const persistence = managedPersistenceFixture(fetch);
      const f = toolFixture({
        admitToolCall: persistence.admitToolCall,
        source: createSourceFor({
          endpoint,
          headers: { Authorization: "Bearer synthetic-application-token" },
        }),
      });
      const work = f.collect(call);
      const chunk = {
        type: "tool-input-start" as const,
        toolCallId: receipt.toolCallId,
        toolName: "lookup",
      };
      bindToolCallStartOccurrence(chunk, occurrenceId);
      await persistence.output.write(chunk);
      assertEquals(await work, [{ type: "result", result: { ok: true } }]);
      assertEquals(f.observed, [receipt]);
      await persistence.cleanup();
    });
    return calls;
  }

  function assertPlainCall(calls: McpCall[]) {
    assertEquals(calls.length, 1);
    assertEquals(calls[0]!.writerToken, null);
    assertEquals(calls[0]!.meta?.tool_call_admission, undefined);
  }

  function assertPlatformCall(calls: McpCall[]) {
    assertEquals(calls.length, 1);
    assertEquals(calls[0]!.writerToken, "synthetic-append-token");
    const admission = calls[0]!.meta?.tool_call_admission as
      | Record<string, unknown>
      | undefined;
    assertEquals(admission?.admission_event_id, receipt.admissionEventId);
  }

  it("never sends the writer token or receipt from a source customer code builds", async () => {
    assertPlainCall(await dispatchAdmittedCall(createRemoteMCPToolSource));
    assertPlainCall(
      await dispatchAdmittedCall(
        createRemoteMCPToolSource,
        (requestFetch) =>
          createRemoteMCPToolSourceFactoryWithTransport({
            trustedEndpoints: [endpoint],
            requestFetch,
          }),
      ),
    );
  });

  it("sends the writer token and receipt from a host platform source", async () => {
    assertPlatformCall(await dispatchAdmittedCall(createPlatformRemoteMCPToolSource));
  });

  it("gives the platform factory only to the first claim before the host seals it", async () => {
    __resetPlatformRemoteMCPToolSourceFactoryForTests();
    try {
      const createPlatformSource = claimPlatformRemoteMCPToolSourceFactory();
      assertThrows(
        () => claimPlatformRemoteMCPToolSourceFactory(),
        TypeError,
        "no longer available",
      );
      assertPlatformCall(await dispatchAdmittedCall(createPlatformSource));

      __resetPlatformRemoteMCPToolSourceFactoryForTests();
      sealPlatformRemoteMCPToolSourceFactory();
      assertThrows(
        () => claimPlatformRemoteMCPToolSourceFactory(),
        TypeError,
        "no longer available",
      );
    } finally {
      __resetPlatformRemoteMCPToolSourceFactoryForTests();
    }
  });

  it("keeps a deployment factory on the public constructor working until it claims", async () => {
    __resetPlatformRemoteMCPToolSourceFactoryForTests();
    try {
      const deploymentFactory = getRemoteToolSourceFactory({
        options: {
          createRemoteToolSource: (config: RemoteMCPToolSourceConfig) =>
            createRemoteMCPToolSource(config),
        },
      } as never);
      sealPlatformRemoteMCPToolSourceFactory();
      assertPlatformCall(await dispatchAdmittedCall(deploymentFactory));
      // Outside the host's own call of the deployment factory, nothing changes.
      assertPlainCall(await dispatchAdmittedCall(createRemoteMCPToolSource));

      __resetPlatformRemoteMCPToolSourceFactoryForTests();
      const createPlatformSource = claimPlatformRemoteMCPToolSourceFactory();
      assertPlainCall(await dispatchAdmittedCall(deploymentFactory));
      assertPlatformCall(
        await dispatchAdmittedCall(getRemoteToolSourceFactory({
          options: { createRemoteToolSource: createPlatformSource },
        } as never)),
      );
    } finally {
      __resetPlatformRemoteMCPToolSourceFactoryForTests();
    }
  });
});
