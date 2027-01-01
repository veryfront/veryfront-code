import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseExecutorDataEvent } from "./executor-data-schema.ts";

describe("agent/streaming/executor-data-schema", () => {
  it("reconstructs fixed protocol failure wording without forwarding provider text", () => {
    assertEquals(
      parseExecutorDataEvent({
        type: "error",
        code: "PROVIDER_STREAM_PROTOCOL_ERROR",
        error: "Private provider diagnostic <TOKEN>",
      }),
      {
        type: "error",
        code: "PROVIDER_STREAM_PROTOCOL_ERROR",
        error:
          "The model provider returned a response stream that does not follow its protocol. Run the agent again, or choose a different model.",
      },
    );
  });

  it("reconstructs fixed authentication wording across the hosted event stream", () => {
    assertEquals(
      parseExecutorDataEvent({
        type: "error",
        code: "agent-provider-auth-error",
        error: "Private provider diagnostic <TOKEN>",
      }),
      {
        type: "error",
        code: "agent-provider-auth-error",
        error: "Agent provider authentication failed",
      },
    );
  });

  it("preserves unsupported output schema codes across the hosted agent stream", () => {
    assertEquals(
      parseExecutorDataEvent({
        type: "error",
        code: "OUTPUT_SCHEMA_INVALID",
        error: "Private upstream schema text <REDACTED>",
      }),
      {
        type: "error",
        code: "OUTPUT_SCHEMA_INVALID",
        error:
          "The model provider rejected the outputSchema. Use a root object with supported JSON Schema keywords. " +
          "For strict output, set additionalProperties: false on every object and include every property in required.",
      },
    );
  });

  it("accepts only reviewed private runtime observation carriers on matching events", () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const messageSpanId = "22222222-2222-4222-8222-222222222222";
    const occurrenceId = "33333333-3333-4333-8333-333333333333";

    assertEquals(
      parseExecutorDataEvent({
        type: "data-veryfront.runtime_context",
        data: { runStartedAtUtc: "2026-01-01T00:00:00.000Z" },
        privateRuntimeObservation: { version: 1, kind: "execution_entry", occurrenceId },
      }),
      {
        type: "data-veryfront.runtime_context",
        data: { runStartedAtUtc: "2026-01-01T00:00:00.000Z" },
        privateRuntimeObservation: { version: 1, kind: "execution_entry", occurrenceId },
      },
    );
    assertEquals(
      parseExecutorDataEvent({
        type: "text-delta",
        id: "text-1",
        delta: "hello",
        privateRuntimeObservation: { version: 1, kind: "step_message", stepId, messageSpanId },
      }),
      {
        type: "text-delta",
        id: "text-1",
        delta: "hello",
        privateRuntimeObservation: { version: 1, kind: "step_message", stepId, messageSpanId },
      },
    );

    assertThrows(() =>
      parseExecutorDataEvent({
        type: "text-delta",
        id: "text-1",
        delta: "hello",
        privateRuntimeObservation: { version: 1, kind: "step_started", stepId },
      })
    );
    assertThrows(() =>
      parseExecutorDataEvent({
        type: "step-start",
        privateRuntimeObservation: { version: 1, kind: "step_started", stepId: "forged" },
      })
    );
  });

  it("accepts canonical structured aliases and normalizes data-only finish events", () => {
    for (const data of [false, 0, null, "", [1, 2], { answer: 42 }]) {
      assertEquals(parseExecutorDataEvent({ type: "message-finish", data }), {
        type: "message-finish",
        data,
        object: data,
      });
      assertEquals(parseExecutorDataEvent({ type: "message-finish", data, object: data }), {
        type: "message-finish",
        data,
        object: data,
      });
    }
    assertThrows(() =>
      parseExecutorDataEvent({ type: "message-finish", data: false, object: true })
    );
  });

  it("normalizes legacy object-only executor finishes", () => {
    for (const type of ["finish", "message-finish"]) {
      for (const data of [false, 0, null, "", [1, 2], { answer: 42 }]) {
        assertEquals(parseExecutorDataEvent({ type, object: data }), {
          type,
          data,
          object: data,
        });
      }
    }
  });

  it("preserves explicit snapshot encoding and rejects unknown encodings", () => {
    const event = {
      type: "message-finish",
      objectEncoding: "snapshot",
      object: {
        captureStatus: "unsupported",
        reasons: ["unsupported_bigint"],
        value: "[unsupported bigint]",
      },
    };
    assertEquals(parseExecutorDataEvent(event), { ...event, data: event.object });
    assertThrows(() => parseExecutorDataEvent({ ...event, objectEncoding: "unknown" }));
  });

  it("reads legacy finish usage without forwarding customer USD fields", () => {
    const event = { type: "finish", totalUsage: { costCredits: 1, costUsd: 0.02 } };
    assertEquals(
      parseExecutorDataEvent({
        ...event,
        totalUsage: { ...event.totalUsage, ...legacyCharges },
      }),
      event,
    );
  });

  it("accepts the one-hour cache-write share on finish usage", () => {
    const event = {
      type: "message-finish",
      finishReason: "stop",
      totalUsage: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        cacheCreationInputTokens: 1000,
        cacheCreation1hInputTokens: 600,
      },
    };

    assertEquals(parseExecutorDataEvent(event), event);
  });

  it("carries declared tool display labels through the hosted reader", () => {
    const event = {
      type: "tool-input-start",
      toolCallId: "call-1",
      toolName: "search",
      display: { running: "Searching the book", done: "Searched the book" },
    };

    assertEquals(parseExecutorDataEvent(event), event);
  });

  it("drops malformed display labels instead of failing the hosted run", () => {
    const displayOf = (display: unknown) =>
      (parseExecutorDataEvent({
        type: "tool-input-start",
        toolCallId: "call-1",
        toolName: "search",
        display,
      }) as { display?: unknown }).display;

    assertEquals(displayOf({ running: 7, done: "   ", failed: "Search failed" }), {
      failed: "Search failed",
    });
    assertEquals(displayOf("Searching"), undefined);
    assertEquals(displayOf({ running: "x".repeat(513) }), undefined);
    assertEquals(displayOf({ sneaky: "no such state" }), undefined);
  });
});
