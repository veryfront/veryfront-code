import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createAgUiFinalizeTracker } from "#veryfront/agent/ag-ui/finalize-tracker.ts";

describe("agent/ag-ui-finalize-tracker", () => {
  it("builds a final response from observed chunk metadata", () => {
    const tracker = createAgUiFinalizeTracker<{
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        billableInputTokens?: number;
        billableOutputTokens?: number;
        cachedInputTokens?: number;
        cacheCreationInputTokens?: number;
        cacheCreation1hInputTokens?: number;
        cacheReadInputTokens?: number;
        reasoningTokens?: number;
      };
      costUsd?: number;
      providerCostUsd?: number;
      providerInputCostUsd?: number;
      providerOutputCostUsd?: number;
      veryfrontChargeUsd?: number;
      veryfrontInputChargeUsd?: number;
      veryfrontOutputChargeUsd?: number;
      veryfrontBilledUsd?: number;
      costCredits?: number;
      finishReason?: string;
    }>({
      getMetadataFromChunk: (chunk) => ({
        inputTokens: chunk.usage?.inputTokens,
        outputTokens: chunk.usage?.outputTokens,
        billableInputTokens: chunk.usage?.billableInputTokens,
        billableOutputTokens: chunk.usage?.billableOutputTokens,
        cachedInputTokens: chunk.usage?.cachedInputTokens,
        cacheCreationInputTokens: chunk.usage?.cacheCreationInputTokens,
        cacheCreation1hInputTokens: chunk.usage?.cacheCreation1hInputTokens,
        cacheReadInputTokens: chunk.usage?.cacheReadInputTokens,
        reasoningTokens: chunk.usage?.reasoningTokens,
        costUsd: chunk.costUsd,
        providerCostUsd: chunk.providerCostUsd,
        providerInputCostUsd: chunk.providerInputCostUsd,
        providerOutputCostUsd: chunk.providerOutputCostUsd,
        veryfrontChargeUsd: chunk.veryfrontChargeUsd,
        veryfrontInputChargeUsd: chunk.veryfrontInputChargeUsd,
        veryfrontOutputChargeUsd: chunk.veryfrontOutputChargeUsd,
        veryfrontBilledUsd: chunk.veryfrontBilledUsd,
        costCredits: chunk.costCredits,
        costSource: "gateway",
        finishReason: chunk.finishReason,
      }),
    });

    tracker.observeChunk({
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        billableInputTokens: 3,
        billableOutputTokens: 6,
        cachedInputTokens: 2,
        cacheCreationInputTokens: 4,
        cacheCreation1hInputTokens: 3,
        cacheReadInputTokens: 2,
        reasoningTokens: 1,
      },
      costUsd: 0.003,
      providerCostUsd: 0.001,
      providerInputCostUsd: 0.0004,
      providerOutputCostUsd: 0.0006,
      veryfrontChargeUsd: 0.0025,
      veryfrontInputChargeUsd: 0.001,
      veryfrontOutputChargeUsd: 0.0015,
      veryfrontBilledUsd: 0.1,
      costCredits: 1,
      finishReason: "stop",
    });

    assertEquals(tracker.getFinalResponse(), {
      text: "",
      messages: [],
      toolCalls: [],
      status: "completed",
      usage: {
        promptTokens: 3,
        completionTokens: 5,
        totalTokens: 8,
        billableInputTokens: 3,
        billableOutputTokens: 6,
        cachedInputTokens: 2,
        cacheCreationInputTokens: 4,
        cacheCreation1hInputTokens: 3,
        cacheReadInputTokens: 2,
        reasoningTokens: 1,
        providerInputCostUsd: 0.0004,
        providerOutputCostUsd: 0.0006,
        providerCostUsd: 0.001,
        costCredits: 1,
        costSource: "gateway",
      },
      metadata: {
        billableInputTokens: 3,
        billableOutputTokens: 6,
        cachedInputTokens: 2,
        cacheCreationInputTokens: 4,
        cacheCreation1hInputTokens: 3,
        cacheReadInputTokens: 2,
        costCredits: 1,
        costSource: "gateway",
        finishReason: "stop",
        providerInputCostUsd: 0.0004,
        providerOutputCostUsd: 0.0006,
        providerCostUsd: 0.001,
        reasoningTokens: 1,
      },
    });
  });

  it("preserves internal provider costs across metadata updates", () => {
    const tracker = createAgUiFinalizeTracker<{
      providerCostUsd?: number;
      providerInputCostUsd?: number;
      providerOutputCostUsd?: number;
      costCredits?: number;
    }>({
      getMetadataFromChunk: (chunk) => chunk,
    });

    tracker.observeChunk({ providerInputCostUsd: 0.0004 });
    tracker.observeChunk({ providerOutputCostUsd: 0.0006 });
    tracker.observeChunk({ providerCostUsd: 0.001 });
    tracker.observeChunk({ costCredits: 1 });

    const metadata = tracker.getFinalResponse()?.metadata;
    assertEquals(metadata?.providerInputCostUsd, 0.0004);
    assertEquals(metadata?.providerOutputCostUsd, 0.0006);
    assertEquals(metadata?.providerCostUsd, 0.001);
    assertEquals(metadata?.costCredits, 1);
  });

  it("keeps deferred billing sticky across later chunks", () => {
    const tracker = createAgUiFinalizeTracker<{
      billingMode?: "direct" | "deferred";
      usageCaptureStatus?: "complete" | "partial" | "missing";
      costCredits?: number;
    }>({
      getMetadataFromChunk: (chunk) => ({
        billingMode: chunk.billingMode,
        usageCaptureStatus: chunk.usageCaptureStatus,
        costCredits: chunk.costCredits,
      }),
    });

    tracker.observeChunk({
      billingMode: "deferred",
      usageCaptureStatus: "partial",
      costCredits: 2,
    });
    tracker.observeChunk({ billingMode: "direct" });

    const response = tracker.getFinalResponse();
    assertEquals(
      response?.metadata?.billingMode,
      "deferred",
      "a deferred billing chunk must keep the run deferred even when a later chunk reports direct",
    );
    assertEquals(
      response?.metadata?.usageCaptureStatus,
      "partial",
      "the observed usage capture status must survive later chunks that omit it",
    );
    assertEquals(
      response?.metadata?.costCredits,
      2,
      "the observed cost must survive later chunks that omit it",
    );
  });

  it("suppresses the final response after a RunError event", () => {
    const tracker = createAgUiFinalizeTracker<{
      finishReason?: string;
    }>({
      getMetadataFromChunk: (chunk) => ({
        finishReason: chunk.finishReason,
      }),
    });

    tracker.observeChunk({ finishReason: "stop" });
    tracker.observeEncodedEvents([{ event: "RunError", payload: { message: "boom" } }]);

    assertEquals(tracker.getFinalResponse(), null);
  });
});
