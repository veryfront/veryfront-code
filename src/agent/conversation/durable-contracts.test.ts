import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getAppendConversationRunEventsResponseSchema,
  getConversationRunProjectionSchema,
  resolveConversationRunTargets,
} from "./durable-contracts.ts";

const CONVERSATION_ID = "11111111-1111-4111-a111-111111111111";
const MESSAGE_ID = "22222222-2222-4222-a222-222222222222";
const PROJECT_ID = "33333333-3333-4333-a333-333333333333";
const ENVIRONMENT_ID = "55555555-5555-4555-8555-555555555555";
const BRANCH_ID = "44444444-4444-4444-8444-444444444444";

describe("agent/durable-contracts", () => {
  it("resolves conversation run target metadata", () => {
    assertEquals(resolveConversationRunTargets({ projectId: null, branchId: null }), {
      sourceTargetKind: null,
      runtimeTargetKind: null,
      targetEnvironmentId: null,
      targetBranchId: null,
    });
    assertEquals(resolveConversationRunTargets({ projectId: PROJECT_ID, branchId: BRANCH_ID }), {
      sourceTargetKind: "preview_branch",
      runtimeTargetKind: "preview_branch",
      targetEnvironmentId: null,
      targetBranchId: BRANCH_ID,
    });
    assertEquals(
      resolveConversationRunTargets({
        projectId: PROJECT_ID,
        runtimeTargetKind: "environment",
        environmentId: ENVIRONMENT_ID,
        branchId: null,
      }),
      {
        sourceTargetKind: "environment",
        runtimeTargetKind: "environment",
        targetEnvironmentId: ENVIRONMENT_ID,
        targetBranchId: null,
      },
    );
    assertEquals(resolveConversationRunTargets({ projectId: PROJECT_ID, branchId: null }), {
      sourceTargetKind: "project",
      runtimeTargetKind: "main_branch",
      targetEnvironmentId: null,
      targetBranchId: null,
    });
    assertEquals(
      resolveConversationRunTargets({
        projectId: PROJECT_ID,
        runtimeTargetKind: "environment",
        environmentId: null,
        branchId: null,
      }),
      {
        sourceTargetKind: "project",
        runtimeTargetKind: "main_branch",
        targetEnvironmentId: null,
        targetBranchId: null,
      },
      "an environment kind without an environment id falls back to the project main branch",
    );
    assertEquals(
      resolveConversationRunTargets({
        projectId: PROJECT_ID,
        runtimeTargetKind: "environment",
        environmentId: null,
        branchId: BRANCH_ID,
      }),
      {
        sourceTargetKind: "preview_branch",
        runtimeTargetKind: "preview_branch",
        targetEnvironmentId: null,
        targetBranchId: BRANCH_ID,
      },
      "the branch fallback still applies when the environment id is missing",
    );
  });

  it("normalizes durable run projections from snake_case and camelCase responses", () => {
    assertEquals(
      getConversationRunProjectionSchema().parse({
        run_id: "run_snake_1",
        conversation_id: CONVERSATION_ID,
        message_id: MESSAGE_ID,
        latest_event_id: 3,
        latest_external_event_sequence: 5,
        waiting_tool_call_id: "tool-call-1",
        waiting_tool_name: "form_input",
        status: "waiting_for_tool",
      }),
      {
        runId: "run_snake_1",
        conversationId: CONVERSATION_ID,
        messageId: MESSAGE_ID,
        latestEventId: 3,
        latestExternalEventSequence: 5,
        waitingToolCallId: "tool-call-1",
        waitingToolName: "form_input",
        status: "waiting_for_tool",
        streamProtocolVersion: 1,
      },
    );

    assertEquals(
      getConversationRunProjectionSchema().parse({
        runId: "run_camel_1",
        conversationId: CONVERSATION_ID,
        messageId: MESSAGE_ID,
        latestEventId: 7,
        latestExternalEventSequence: 9,
        status: "running",
      }),
      {
        runId: "run_camel_1",
        conversationId: CONVERSATION_ID,
        messageId: MESSAGE_ID,
        latestEventId: 7,
        latestExternalEventSequence: 9,
        waitingToolCallId: null,
        waitingToolName: null,
        status: "running",
        streamProtocolVersion: 1,
      },
    );
  });

  it("defaults unversioned and unknown run metadata to protocol version 1", () => {
    assertEquals(
      getConversationRunProjectionSchema().parse({
        run_id: "run-old",
        conversation_id: CONVERSATION_ID,
        message_id: MESSAGE_ID,
        latest_event_id: 0,
        latest_external_event_sequence: 0,
        status: "completed",
      }).streamProtocolVersion,
      1,
    );

    assertEquals(
      getConversationRunProjectionSchema().parse({
        run_id: "run-unknown",
        conversation_id: CONVERSATION_ID,
        message_id: MESSAGE_ID,
        latest_event_id: 0,
        latest_external_event_sequence: 0,
        status: "completed",
        metadata: { stream_protocol_version: 99 },
      }).streamProtocolVersion,
      1,
    );
  });

  it("reads protocol version 2 only from canonical run metadata", () => {
    for (
      const status of ["running", "completed", "failed", "cancelled"] as const
    ) {
      assertEquals(
        getConversationRunProjectionSchema().parse({
          run_id: `run-v2-${status}`,
          conversation_id: CONVERSATION_ID,
          message_id: MESSAGE_ID,
          latest_event_id: 0,
          latest_external_event_sequence: 0,
          status,
          metadata: { stream_protocol_version: 2 },
        }).streamProtocolVersion,
        2,
        status,
      );
    }

    assertEquals(
      getConversationRunProjectionSchema().parse({
        run_id: "run-stray-field",
        conversation_id: CONVERSATION_ID,
        message_id: MESSAGE_ID,
        latest_event_id: 0,
        latest_external_event_sequence: 0,
        status: "completed",
        stream_protocol_version: 2,
      }).streamProtocolVersion,
      1,
      "a top-level stream_protocol_version must never promote a run to version 2",
    );
  });

  it("rejects durable run projections without external event sequence metadata", () => {
    assertThrows(
      () =>
        getConversationRunProjectionSchema().parse({
          runId: "run_missing_sequence",
          conversationId: CONVERSATION_ID,
          messageId: MESSAGE_ID,
          latestEventId: 7,
          status: "running",
        }),
      Error,
      "Missing latestExternalEventSequence in durable run response",
    );
  });

  it("normalizes append-event responses from canonical snake_case payloads", () => {
    assertEquals(
      getAppendConversationRunEventsResponseSchema().parse({
        latest_event_id: 11,
        latest_external_event_sequence: 13,
        appended_count: 2,
        run: {
          run_id: "run_events_1",
          conversation_id: CONVERSATION_ID,
          latest_event_id: 11,
          latest_external_event_sequence: 13,
        },
      }),
      {
        latestEventId: 11,
        latestExternalEventSequence: 13,
        appendedCount: 2,
        run: {
          run_id: "run_events_1",
          conversation_id: CONVERSATION_ID,
          latest_event_id: 11,
          latest_external_event_sequence: 13,
          runId: "run_events_1",
          conversationId: CONVERSATION_ID,
          latestEventId: 11,
          latestExternalEventSequence: 13,
        },
      },
    );
  });

  it("normalizes append-event tool admission receipts from canonical snake_case payloads", () => {
    assertEquals(
      getAppendConversationRunEventsResponseSchema().parse({
        latest_event_id: 11,
        latest_external_event_sequence: 13,
        appended_count: 2,
        tool_call_admissions: [{
          occurrence_id: "66666666-6666-4666-8666-666666666666",
          admission_event_id: "9007199254740994",
          start_event_id: "9007199254740993",
          tool_call_id: "toolu_raw",
          public_tool_call_id: "toolu_public",
          project_id: PROJECT_ID,
          run_id: "77777777-7777-4777-8777-777777777777",
        }],
        run: {
          run_id: "run_events_1",
          conversation_id: CONVERSATION_ID,
          latest_event_id: 11,
          latest_external_event_sequence: 13,
        },
      }).toolCallAdmissions,
      [{
        occurrenceId: "66666666-6666-4666-8666-666666666666",
        admissionEventId: "9007199254740994",
        startEventId: "9007199254740993",
        toolCallId: "toolu_raw",
        publicToolCallId: "toolu_public",
        projectId: PROJECT_ID,
        runId: "77777777-7777-4777-8777-777777777777",
      }],
    );
  });

  it("rejects unknown wire fields in append-event tool admission receipts", () => {
    assertThrows(() =>
      getAppendConversationRunEventsResponseSchema().parse({
        latest_event_id: 11,
        latest_external_event_sequence: 13,
        appended_count: 2,
        tool_call_admissions: [{
          occurrence_id: "66666666-6666-4666-8666-666666666666",
          admission_event_id: "9007199254740994",
          start_event_id: "9007199254740993",
          tool_call_id: "toolu_raw",
          public_tool_call_id: "toolu_public",
          project_id: PROJECT_ID,
          run_id: "77777777-7777-4777-8777-777777777777",
          can_read_input: true,
        }],
        run: {
          run_id: "run_events_1",
          conversation_id: CONVERSATION_ID,
          latest_event_id: 11,
          latest_external_event_sequence: 13,
        },
      })
    );
  });
});

it("normalizes embedding capture wire receipts without dropping kind or request hash", () => {
  const wireReceipt = {
    event_id: "9007199254740993",
    project_id: PROJECT_ID,
    run_id: "77777777-7777-4777-8777-777777777777",
    model_call_id: "66666666-6666-4666-8666-666666666666",
    kind: "embedding",
    request_sha256: "a".repeat(64),
  };
  const response = {
    latest_event_id: 11,
    latest_external_event_sequence: 13,
    appended_count: 1,
    model_call_captures: [wireReceipt],
    run: {
      run_id: "run_events_1",
      conversation_id: CONVERSATION_ID,
      latest_event_id: 11,
      latest_external_event_sequence: 13,
    },
  };
  assertEquals(getAppendConversationRunEventsResponseSchema().parse(response).modelCallCaptures, [{
    eventId: wireReceipt.event_id,
    projectId: wireReceipt.project_id,
    runId: wireReceipt.run_id,
    modelCallId: wireReceipt.model_call_id,
    kind: "embedding",
    requestSha256: wireReceipt.request_sha256,
  }]);
  for (
    const receipt of [
      { ...wireReceipt, request_sha256: undefined },
      { ...wireReceipt, kind: undefined },
      { ...wireReceipt, can_read_input: true },
    ]
  ) {
    assertThrows(() =>
      getAppendConversationRunEventsResponseSchema().parse({
        ...response,
        model_call_captures: [receipt],
      })
    );
  }
});
