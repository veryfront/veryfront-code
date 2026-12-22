import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getStreamErrorMessage,
  hasCompletedStepSignal,
  isLateProviderBodyReadError,
  readStreamOutcomeFailureCause,
  resolveKnownProviderTerminalError,
  resolveStreamOutcome,
} from "./stream-outcome.ts";
import type { StreamLifecyclePhase, StreamSnapshot } from "./lifecycle/types.ts";

describe("agent/stream-outcome", () => {
  describe("getStreamErrorMessage", () => {
    it("returns the message from an Error", () => {
      assertEquals(getStreamErrorMessage(new Error("boom")), "boom");
    });

    it("returns a string error as-is", () => {
      assertEquals(getStreamErrorMessage("plain failure"), "plain failure");
    });

    it("reads message from a plain object", () => {
      assertEquals(getStreamErrorMessage({ message: "object failure" }), "object failure");
    });

    it("stringifies anything else", () => {
      assertEquals(getStreamErrorMessage(42), "42");
      assertEquals(getStreamErrorMessage(null), "null");
      assertEquals(getStreamErrorMessage({ message: 7 }), "[object Object]");
    });
  });

  describe("isLateProviderBodyReadError", () => {
    it("matches the late body-read failure regardless of case", () => {
      assertEquals(
        isLateProviderBodyReadError(new Error("Error reading a body from connection: reset")),
        true,
      );
      assertEquals(
        isLateProviderBodyReadError("error reading a body from connection"),
        true,
      );
    });

    it("rejects other errors", () => {
      assertEquals(isLateProviderBodyReadError(new Error("connection refused")), false);
      assertEquals(isLateProviderBodyReadError(undefined), false);
    });
  });

  describe("hasCompletedStepSignal", () => {
    it("accepts every completed finish reason", () => {
      for (const reason of ["stop", "length", "tool-calls", "content-filter", "other"]) {
        assertEquals(hasCompletedStepSignal(reason), true, reason);
      }
    });

    it("rejects null, unknown, and error finish reasons", () => {
      assertEquals(hasCompletedStepSignal(null), false);
      assertEquals(hasCompletedStepSignal("error"), false);
      assertEquals(hasCompletedStepSignal("unknown"), false);
    });
  });

  describe("resolveKnownProviderTerminalError", () => {
    it("returns null for the generic provider service error", () => {
      assertEquals(resolveKnownProviderTerminalError(new Error("boom")), null);
    });

    it("returns code and message for a recognized terminal error", () => {
      const error = Object.assign(new Error("schema"), {
        responseBody: "Invalid Veryfront schema: defineSchema missing",
      });

      const resolved = resolveKnownProviderTerminalError(error);
      assertEquals(resolved?.code, "PROJECT_SCHEMA_ERROR");
      assertEquals(typeof resolved?.message, "string");
    });
  });
});

describe("resolveStreamOutcome", () => {
  function snapshot(
    phase: StreamLifecyclePhase,
    finishReason: StreamSnapshot["finishReason"],
    hasStreamOutput: boolean,
  ): StreamSnapshot {
    return {
      phase,
      accumulatedText: hasStreamOutput ? "output" : "",
      reasoning: [],
      tools: [],
      finishReason,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      hasStreamOutput,
      hasSemanticProgress: hasStreamOutput || finishReason !== null,
    };
  }

  it("resolves every terminal path with phase on the outcome and snapshot", () => {
    const cases = [
      { snapshot: snapshot("completed", "stop", true), expected: "completed" },
      {
        snapshot: snapshot("tool_handoff", "tool-calls", true),
        expected: "tool_handoff",
      },
      {
        snapshot: snapshot("streaming", null, true),
        cancellation: "user" as const,
        expected: "cancelled",
      },
      {
        snapshot: snapshot("streaming", null, false),
        thrownError: new Error("provider failed"),
        expected: "failed",
      },
    ];
    for (const input of cases) {
      const outcome = resolveStreamOutcome({ ...input, elapsedMs: 12 });
      assertEquals(outcome.status, input.expected);
      assertEquals(outcome.phase, outcome.snapshot.phase);
    }
  });

  it("keeps post-completion provider failures behind output and finish gates", () => {
    assertEquals(
      resolveStreamOutcome({
        snapshot: snapshot("completed", "stop", true),
        elapsedMs: 10,
        thrownError: new Error("Error reading a body from connection"),
      }).status,
      "completed",
    );
    assertEquals(
      resolveStreamOutcome({
        snapshot: snapshot("tool_handoff", "tool-calls", true),
        elapsedMs: 10,
        thrownError: new Error("Provider request failed with status 502"),
      }).status,
      "tool_handoff",
    );
    assertEquals(
      resolveStreamOutcome({
        snapshot: snapshot("tool_handoff", "tool-calls", true),
        elapsedMs: 300_000,
        thrownError: new Error("Chat stream idle timeout after 300000ms"),
      }).status,
      "failed",
    );
    assertEquals(
      resolveStreamOutcome({
        snapshot: snapshot("streaming", null, true),
        elapsedMs: 10,
        thrownError: new Error("Error reading a body from connection"),
      }).status,
      "failed",
    );
  });

  it("preserves a recorded lifecycle error and its termination phase", () => {
    const outcome = resolveStreamOutcome({
      snapshot: snapshot("awaiting_tool_input", null, false),
      elapsedMs: 15_000,
      lifecycleError: {
        code: "TOOL_INPUT_TIMEOUT",
        phase: "awaiting_tool_input",
        source: "tool",
        retryable: false,
        publicMessage: "Tool input did not arrive before the deadline",
      },
    });
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(outcome.error.code, "TOOL_INPUT_TIMEOUT");
      assertEquals(outcome.error.phase, "awaiting_tool_input");
    }
    assertEquals(outcome.snapshot.phase, "failed");
  });

  it("keeps the thrown error of a failed attempt off the serializable outcome", () => {
    const thrown = new RangeError("provider detail that must not be serialized");
    const outcome = resolveStreamOutcome({
      snapshot: snapshot("streaming", null, false),
      elapsedMs: 5,
      thrownError: thrown,
    });
    assertEquals(outcome.status, "failed");
    assertEquals(readStreamOutcomeFailureCause(outcome), { found: true, cause: thrown });
    assertEquals(JSON.stringify(outcome).includes("must not be serialized"), false);
    assertEquals(
      Object.getOwnPropertyNames(outcome).sort(),
      ["elapsedMs", "error", "phase", "snapshot", "status", "usage"],
    );
    // A copy is a different outcome: the cause does not travel with the data.
    assertEquals(readStreamOutcomeFailureCause({ ...outcome }), { found: false });
  });

  it("records no thrown error for outcomes that no thrown error decided", () => {
    const completedDespiteLateError = resolveStreamOutcome({
      snapshot: snapshot("completed", "stop", true),
      elapsedMs: 10,
      thrownError: new Error("Error reading a body from connection"),
    });
    assertEquals(completedDespiteLateError.status, "completed");
    assertEquals(readStreamOutcomeFailureCause(completedDespiteLateError), { found: false });

    const lifecycleFailure = resolveStreamOutcome({
      snapshot: snapshot("streaming", null, false),
      elapsedMs: 10,
      thrownError: new Error("late provider failure"),
      lifecycleError: {
        code: "STREAM_ATTEMPT_TIMEOUT",
        phase: "streaming",
        source: "runtime",
        retryable: true,
        publicMessage: "Stream attempt exceeded its time limit",
      },
    });
    assertEquals(lifecycleFailure.status, "failed");
    assertEquals(readStreamOutcomeFailureCause(lifecycleFailure), { found: false });

    const reportedProviderError = resolveStreamOutcome({
      snapshot: snapshot("streaming", null, false),
      elapsedMs: 10,
      providerError: {
        code: "PROVIDER_STREAM_ERROR",
        publicMessage: "Provider stream failed",
        retryable: true,
        terminal: false,
      },
    });
    assertEquals(reportedProviderError.status, "failed");
    assertEquals(readStreamOutcomeFailureCause(reportedProviderError), { found: false });
  });

  it("keeps a gateway credit limit kind on the terminal provider failure", () => {
    for (const kind of ["account_balance", "agent_run", "provider_spend"] as const) {
      const outcome = resolveStreamOutcome({
        snapshot: snapshot("streaming", null, false),
        elapsedMs: 5,
        thrownError: { slug: "insufficient-credits", limit: { kind } },
      });
      assertEquals(outcome.status, "failed");
      if (outcome.status === "failed") {
        assertEquals(outcome.error.providerCode, "INSUFFICIENT_CREDITS");
        assertEquals(outcome.error.providerLimit, { kind });
      }
    }

    const withoutLimit = resolveStreamOutcome({
      snapshot: snapshot("streaming", null, false),
      elapsedMs: 5,
      thrownError: { slug: "insufficient-credits" },
    });
    assertEquals(withoutLimit.status, "failed");
    if (withoutLimit.status === "failed") {
      assertEquals(withoutLimit.error.providerCode, "INSUFFICIENT_CREDITS");
      assertEquals(Object.hasOwn(withoutLimit.error, "providerLimit"), false);
    }
  });

  it("maps known provider errors to terminal codes with sanitized messages", () => {
    const outcome = resolveStreamOutcome({
      snapshot: snapshot("streaming", null, false),
      elapsedMs: 5,
      providerError: {
        code: "CONTEXT_WINDOW_EXCEEDED",
        publicMessage: "The request exceeded the model context window",
        retryable: false,
        terminal: true,
      },
    });
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(
        outcome.error.code,
        "PROVIDER_TERMINAL_ERROR",
        "a terminal provider error must be reported under the terminal code",
      );
      assertEquals(
        outcome.error.providerCode,
        "CONTEXT_WINDOW_EXCEEDED",
        "the provider code must be preserved for the caller",
      );
      assertEquals(
        outcome.error.publicMessage,
        "The request exceeded the model context window",
        "the classified public message must pass through unchanged",
      );
      assertEquals(
        outcome.error.retryable,
        false,
        "a terminal provider error must not be reported as retryable",
      );
      assertEquals(
        outcome.error.source,
        "provider",
        "a classified provider error must be attributed to the provider, not the runtime",
      );
    }
  });

  it("treats an unknown thrown value as a retryable sanitized failure", () => {
    const outcome = resolveStreamOutcome({
      snapshot: snapshot("streaming", null, false),
      elapsedMs: 5,
      thrownError: new Error("socket closed by peer at 10.0.0.1"),
    });
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(
        outcome.error.code,
        "PROVIDER_STREAM_ERROR",
        "an unrecognized provider failure stays on the generic stream-error code",
      );
      assertEquals(
        outcome.error.retryable,
        true,
        "an unrecognized provider failure is retryable",
      );
      assertEquals(
        outcome.error.publicMessage,
        "Provider stream failed",
        "an unrecognized provider failure must be replaced by fixed public text, never echoed",
      );
    }
  });
});
