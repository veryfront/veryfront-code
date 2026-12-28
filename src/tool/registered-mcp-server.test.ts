import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  bindToolCallStartOccurrence,
  runWithToolCallOccurrenceDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";
import {
  enclosingToolCall,
  readRegisteredMcpServer,
  registeredToolCall,
  rememberRegisteredToolApproval,
} from "./registered-mcp-server.ts";

it("snapshots registration identity and both approval states", () => {
  for (const approvalRequired of [true, false]) {
    const metadata = { id: "44444444-4444-4444-8444-444444444444", approvalRequired };
    const snapshot = readRegisteredMcpServer({ registeredMcpServer: metadata });
    metadata.approvalRequired = !approvalRequired;
    assertEquals(snapshot, { id: metadata.id, approvalRequired });
  }
  assertEquals(readRegisteredMcpServer({}), undefined);
});

it("refuses malformed approval metadata rather than treating it as ungated", () => {
  for (
    const metadata of [null, [], {}, { id: "tracker", approvalRequired: true }, {
      id: "44444444-4444-4444-8444-444444444444",
      approvalRequired: "true",
    }]
  ) {
    assertThrows(() => readRegisteredMcpServer({ registeredMcpServer: metadata }), TypeError);
  }
});

it("refuses accessor metadata without evaluating it", () => {
  let reads = 0;
  assertThrows(() =>
    readRegisteredMcpServer({
      get registeredMcpServer() {
        reads++;
        return {};
      },
    }), TypeError);
  assertEquals(reads, 0);
});

describe("the identity of an approved call", () => {
  const dispatch = <T>(execute: () => Promise<T>): Promise<T> => {
    const invocation = { id: "call-1" };
    bindToolCallStartOccurrence(invocation, "11111111-1111-4111-8111-111111111111");
    return runWithToolCallOccurrenceDispatch(invocation, execute);
  };

  it("goes with the approved tool under any of its names, and with no other tool", async () => {
    await dispatch(async () => {
      rememberRegisteredToolApproval("read_tool_source", "call-1", "asked-occurrence");
      const identity = { tool_call_id: "call-1", occurrence_id: "asked-occurrence" };
      for (
        const name of [
          "read_tool_source",
          "veryfront__read_tool_source",
          "veryfront__get_tool_source",
        ]
      ) {
        assertEquals(registeredToolCall(name), identity);
      }
      assertEquals(registeredToolCall("veryfront__delete_file"), undefined);
      assertEquals(enclosingToolCall("veryfront__get_tool_source"), undefined);
      assertEquals(enclosingToolCall("veryfront__delete_file"), {
        tool_name: "read_tool_source",
        ...identity,
      });
      assertEquals(registeredToolCall("tracker__read_tool_source"), undefined);
    });
    await dispatch(async () => {
      assertEquals(registeredToolCall("read_tool_source"), undefined);
      assertEquals(enclosingToolCall("veryfront__delete_file"), undefined);
    });
    assertEquals(enclosingToolCall("veryfront__delete_file"), undefined);
  });

  it("is remembered for an approved call without an MCP server, not for a denied one", async () => {
    for (const decision of ["approve", "deny"]) {
      const gate = createInputRequestApprovalGate({
        apiUrl: "http://api.test",
        authToken: "maker-token",
        runId: "run-1",
        pollIntervalMs: 1,
        fetch: () =>
          Promise.resolve(
            new Response(JSON.stringify({
              input_request_id: "ir-1",
              status: "submitted",
              response: { values: { decision }, actor: { type: "user", id: "carol" } },
            })),
          ),
      });
      await dispatch(async () => {
        await gate({ toolName: "delete_file", toolCallId: "call-1", input: {}, policy: {} });
        assertEquals(
          registeredToolCall("veryfront__delete_file"),
          decision === "approve"
            ? { tool_call_id: "call-1", occurrence_id: "11111111-1111-4111-8111-111111111111" }
            : undefined,
        );
      });
    }
  });
});
