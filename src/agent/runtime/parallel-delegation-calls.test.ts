import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { StreamingToolCall, StreamingToolResult } from "./chat-stream-handler.ts";
import {
  collectGeneratedParallelInvokeAgentToolCalls,
  collectStreamedParallelInvokeAgentToolCalls,
  generatedSameTurnSkillDelegationOrder,
  isToolVisibleForStep,
  type ProviderReplayDelegationArgsContext,
  streamedSameTurnSkillDelegationOrder,
} from "./parallel-delegation-calls.ts";
import type { ProviderReplayInvokeAgentToolName } from "./runtime-tool-config.ts";
import type { RuntimeGenerateTextResult, RuntimeGenerateToolResult } from "./runtime-tool-types.ts";
import type { ToolExposurePlan } from "./tool-exposure.ts";

const allowed = new Set<ProviderReplayInvokeAgentToolName>(["invoke_agent"]);
const context: ProviderReplayDelegationArgsContext = {
  activeSkillDelegationOverrides: undefined,
  toolsConfig: false,
  agentId: "parent",
  hasToolReplacements: false,
};

function plan(...names: string[]): ToolExposurePlan {
  return {
    visible: names.map((name) => ({ name })),
    authorized: [],
  } as unknown as ToolExposurePlan;
}

function generated(...names: string[]): RuntimeGenerateTextResult["toolCalls"] {
  return names.map((toolName, index) => ({
    toolCallId: `call-${index}`,
    toolName,
    input: { agent: `child-${index}` },
  })) as RuntimeGenerateTextResult["toolCalls"];
}

function streamed(...names: string[]): StreamingToolCall[] {
  return names.map((name, index) => ({
    id: `call-${index}`,
    name,
    arguments: JSON.stringify({ agent: `child-${index}` }),
    inputAvailable: true,
  }));
}

const noGeneratedResults = new Map<string, RuntimeGenerateToolResult>();
const noStreamedResults = new Map<string, StreamingToolResult>();

describe("parallel delegation calls", () => {
  it("checks step visibility by tool name", () => {
    assertEquals(isToolVisibleForStep("invoke_agent", plan("invoke_agent")), true);
    assertEquals(isToolVisibleForStep("invoke_agent", plan("load_skill")), false);
  });

  it("collects two or more visible generated delegations", () => {
    const calls = collectGeneratedParallelInvokeAgentToolCalls(
      generated("invoke_agent", "invoke_agent"),
      noGeneratedResults,
      allowed,
      plan("invoke_agent"),
      context,
    );
    assertEquals(calls?.map((call) => [call.toolCallId, JSON.parse(call.toolArgsJson)]), [
      ["call-0", { agent: "child-0" }],
      ["call-1", { agent: "child-1" }],
    ]);
  });

  it("leaves a single or hidden generated delegation on the sequential path", () => {
    const single = collectGeneratedParallelInvokeAgentToolCalls(
      generated("invoke_agent", "other"),
      noGeneratedResults,
      allowed,
      plan("invoke_agent", "other"),
      context,
    );
    assertEquals(single, undefined);
    const hidden = collectGeneratedParallelInvokeAgentToolCalls(
      generated("invoke_agent", "invoke_agent"),
      noGeneratedResults,
      allowed,
      plan(),
      context,
    );
    assertEquals(hidden, undefined);
  });

  it("collects streamed delegations only when the turn continues", () => {
    const calls = streamed("invoke_agent", "invoke_agent");
    const args = [noStreamedResults, allowed] as const;
    assertEquals(
      collectStreamedParallelInvokeAgentToolCalls(
        calls,
        ...args,
        false,
        plan("invoke_agent"),
        context,
      ),
      undefined,
    );
    assertEquals(
      collectStreamedParallelInvokeAgentToolCalls(
        calls,
        ...args,
        true,
        plan("invoke_agent"),
        context,
      )
        ?.map((call) => call.toolCallId),
      ["call-0", "call-1"],
    );
  });

  it("orders same-turn skill loads against delegations", () => {
    const cases: [string[], string | undefined][] = [
      [["load_skill", "invoke_agent"], "prefix"],
      [["load_skill", "invoke_agent", "load_skill", "invoke_agent"], "interleaved"],
      [["other", "load_skill", "invoke_agent"], "interleaved"],
      [["invoke_agent", "load_skill"], undefined],
      [["load_skill"], undefined],
    ];
    for (const [names, expected] of cases) {
      assertEquals(
        generatedSameTurnSkillDelegationOrder(generated(...names), noGeneratedResults, allowed),
        expected,
        names.join(","),
      );
      assertEquals(
        streamedSameTurnSkillDelegationOrder(streamed(...names), noStreamedResults, allowed),
        expected,
        names.join(","),
      );
    }
  });

  it("ignores settled calls when ordering skill loads against delegations", () => {
    const names = ["other", "load_skill", "invoke_agent"];
    const settled = new Map([["call-0", {} as RuntimeGenerateToolResult]]);
    assertEquals(
      generatedSameTurnSkillDelegationOrder(generated(...names), settled, allowed),
      "prefix",
    );
    const streamedSettled = new Map([["call-0", {} as StreamingToolResult]]);
    assertEquals(
      streamedSameTurnSkillDelegationOrder(streamed(...names), streamedSettled, allowed),
      "prefix",
    );
    const providerExecuted = streamed(...names);
    providerExecuted[0]!.providerExecuted = true;
    assertEquals(
      streamedSameTurnSkillDelegationOrder(providerExecuted, noStreamedResults, allowed),
      "prefix",
    );
    const pending = streamed(...names);
    pending[0]!.inputAvailable = false;
    assertEquals(
      streamedSameTurnSkillDelegationOrder(pending, noStreamedResults, allowed),
      "prefix",
    );
  });

  it("keeps a streamed skill load with a result in order, unlike a generated one", () => {
    const names = ["load_skill", "invoke_agent"];
    const generatedResults = new Map([["call-0", {} as RuntimeGenerateToolResult]]);
    const streamedResults = new Map([["call-0", {} as StreamingToolResult]]);
    assertEquals(
      generatedSameTurnSkillDelegationOrder(generated(...names), generatedResults, allowed),
      undefined,
    );
    assertEquals(
      streamedSameTurnSkillDelegationOrder(streamed(...names), streamedResults, allowed),
      "prefix",
    );
  });
});
