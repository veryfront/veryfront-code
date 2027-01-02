import { ProviderOutputTruncatedError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import type { RuntimeStreamPart } from "#veryfront/agent/runtime/runtime-tool-types.ts";
import {
  createStreamRetentionBudget,
  reserveStreamRetention,
} from "#veryfront/provider/runtime-loader/stream-retention.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import type { ModelCallTool } from "./model-call-context.ts";

/** Bound local arguments before masking or lifecycle buffering can retain them. */
export function createStreamedToolInputLimit(
  tokens: number,
  tools: readonly ModelCallTool[],
  requireFinish = false,
) {
  // A separate memory bound, independent of how the provider counts or bills tokens.
  const limits = {
    maxBytes: Math.min(Number.MAX_SAFE_INTEGER, tokens * 4),
    maxEmptyFragments: 4096,
  };
  const local = createPrivateSet<string>();
  for (const tool of tools) {
    if (tool.type === "function") local.add(tool.name);
  }
  const pending = createPrivateMap<string, string>();
  let writing = false;
  let needsProviderFinish = false;
  const budget = createStreamRetentionBudget();
  function closeInput(id: string) {
    pending.delete(id);
    if (!pending.size) writing = false;
  }

  function trackCall(part: RuntimeStreamPart) {
    switch (part?.type) {
      case "tool-input-start":
        if (part.providerExecuted === true || !local.has(part.toolName)) {
          needsProviderFinish = true;
        } else {
          pending.set(part.id, part.toolName);
        }
        return;
      case "tool-input-end":
        needsProviderFinish ||= requireFinish;
        closeInput(part.id);
        return;
      case "tool-input-available":
      case "tool-call":
      case "tool-result":
      case "tool-error": {
        needsProviderFinish ||= requireFinish || part.providerExecuted === true ||
          !local.has(part.toolName);
        const id = part.toolCallId ?? ("id" in part ? part.id : undefined);
        if (id !== undefined) closeInput(id);
        return;
      }
    }
  }

  function rejectPending(
    totalUsage?: Extract<RuntimeStreamPart, { type: "finish" }>["totalUsage"],
  ) {
    const rejected: RuntimeStreamPart[] = [];
    for (const [toolCallId, toolName] of pending) {
      rejected.push({
        type: "tool-result",
        toolCallId,
        toolName,
        providerExecuted: false,
        isError: true,
        result: {
          type: "invalid-tool-input",
          error:
            "Tool input reached the step output limit. Retry with a smaller command or split the input across calls.",
        },
      });
    }
    rejected.push({
      type: "finish",
      finishReason: "tool-calls",
      ...(totalUsage ? { totalUsage } : {}),
    });
    return rejected;
  }

  function check(
    part: RuntimeStreamPart | ProviderOutputTruncatedError,
  ): RuntimeStreamPart[] | undefined {
    if (part instanceof ProviderOutputTruncatedError) {
      return !needsProviderFinish && pending.size ? rejectPending() : undefined;
    }
    if (part?.type === "finish") {
      writing = false;
      return part.finishReason === "length" && pending.size
        ? rejectPending(part.totalUsage)
        : undefined;
    }
    if (part?.type !== "tool-input-delta") {
      trackCall(part);
      return;
    }
    if (!pending.has(part.id)) return;
    writing ||= Boolean(part.delta);
    if (!reserveStreamRetention(budget, part.delta, limits) && budget.bytes < limits.maxBytes) {
      return;
    }
    // A local cutoff cannot attest to a sibling's execution or provider completion.
    if (needsProviderFinish) {
      throw new ProviderOutputTruncatedError({
        provider: "runtime",
        status: 200,
        retryable: false,
        message:
          "Tool input reached the step output limit before the provider completed the batch.",
      });
    }
    return rejectPending();
  }
  check.isWriting = () => writing;
  return check;
}
