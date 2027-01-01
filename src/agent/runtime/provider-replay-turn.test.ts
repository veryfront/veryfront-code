import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  completeDeferredProviderReplayCheckpointTurn,
  failProviderReplayCheckpointTurn,
  persistProviderReplayCheckpointAfterTurn,
  resolveRuntimeProviderReplayCheckpointEmission,
} from "./provider-replay-turn.ts";
import type { ProviderReplayTurnFailure, RuntimeToolFilterConfig } from "./runtime-tool-config.ts";

describe("provider replay turn", () => {
  it("persists the checkpoint before deferred completion", async () => {
    const events: string[] = [];
    const config = {
      id: "deferred-replay",
      model: "anthropic/test",
      system: "Answer.",
      __vfProviderReplayCheckpointMessageId: "assistant-1",
      __vfPersistProviderReplayCheckpoint(checkpoint) {
        events.push(checkpoint.messageId);
      },
      __vfProviderReplayCheckpointTurnComplete() {
        events.push("complete");
      },
    } satisfies RuntimeToolFilterConfig;
    const emission = resolveRuntimeProviderReplayCheckpointEmission(config);
    await persistProviderReplayCheckpointAfterTurn({
      emission,
      providerMetadata: {
        anthropic: {
          rawAssistantMessages: [[{ type: "thinking", thinking: "", signature: "test" }]],
        },
      },
      deferCompletion: true,
    });
    assertEquals(events, ["assistant-1"]);
    await completeDeferredProviderReplayCheckpointTurn(emission, undefined);
    assertEquals(events, ["assistant-1", "complete"]);
  });

  it("reports a rejected completion once without forwarding the underlying error", async () => {
    const failures: (ProviderReplayTurnFailure | undefined)[] = [];
    const error = new Error("failed completion");
    const config = {
      id: "failed-replay",
      model: "anthropic/test",
      system: "Answer.",
      __vfProviderReplayCheckpointTurnComplete() {
        throw error;
      },
      __vfProviderReplayCheckpointTurnFailed(failure) {
        failures.push(failure);
      },
    } satisfies RuntimeToolFilterConfig;
    const emission = resolveRuntimeProviderReplayCheckpointEmission(config);
    assertStrictEquals(
      await assertRejects(() => completeDeferredProviderReplayCheckpointTurn(emission, undefined)),
      error,
    );
    await failProviderReplayCheckpointTurn(emission, { message: "outer failure" });
    assertEquals(failures, [undefined]);
  });
});
