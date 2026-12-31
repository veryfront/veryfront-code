import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { formatEvalMetricLabel } from "./metric-labels.ts";

describe("eval/metric-labels", () => {
  it("names the parameter that makes a metric specific", () => {
    assertEquals(
      formatEvalMetricLabel("agent.calledTool", { tool: "calculator" }),
      'Agent calls tool "calculator"',
    );
    assertEquals(
      formatEvalMetricLabel("agent.notCalledTool", { tool: "refunds_issue" }),
      'Agent does not call tool "refunds_issue"',
    );
    assertEquals(formatEvalMetricLabel("knowledge.recallAtK", { k: 5 }), "Knowledge recall@5");
    assertEquals(
      formatEvalMetricLabel("ops.latency", { maxMs: 2000 }),
      "Answers within 2000ms",
    );
    assertEquals(
      formatEvalMetricLabel("ops.cost", { maxCredits: 0.5 }),
      "Cost within 0.5 credits",
    );
  });

  it("phrases parameterless metrics without inventing a parameter", () => {
    assertEquals(formatEvalMetricLabel("agent.noFailedTools"), "No failed tool calls");
    assertEquals(formatEvalMetricLabel("judge.rubric"), "LLM as a judge");
    assertEquals(
      formatEvalMetricLabel("answer.exactMatch"),
      "Answer matches the reference exactly",
    );
  });

  it("falls back to a generic phrasing when the config is missing or the wrong type", () => {
    assertEquals(formatEvalMetricLabel("agent.calledTool"), "Agent calls the expected tool");
    assertEquals(
      formatEvalMetricLabel("agent.calledTool", { tool: 42 }),
      "Agent calls the expected tool",
    );
    assertEquals(formatEvalMetricLabel("knowledge.mrr", {}), "Knowledge MRR");
    assertEquals(
      formatEvalMetricLabel("ops.cost", { maxCredits: Number.NaN }),
      "Cost within budget",
    );
  });

  it("elides a long parameter so a metric line stays on one row", () => {
    const long = "a".repeat(60);
    const elided = `${"a".repeat(39)}…`;

    assertEquals(
      formatEvalMetricLabel("answer.regex", { pattern: long }),
      `Answer matches pattern ${elided}`,
    );
    assertEquals(
      formatEvalMetricLabel("answer.contains", { text: long }),
      `Answer contains "${elided}"`,
    );
    assertEquals(
      formatEvalMetricLabel("agent.calledTool", { tool: long }),
      `Agent calls tool "${elided}"`,
    );
    assertEquals(
      formatEvalMetricLabel("agent.notCalledTool", { tool: long }),
      `Agent does not call tool "${elided}"`,
    );
    assertEquals(
      formatEvalMetricLabel("agent.toolCallCount", { tool: long }),
      `Agent call count for tool "${elided}" within range`,
    );
  });

  it("returns undefined for unknown metrics so callers can print the raw name", () => {
    assertEquals(formatEvalMetricLabel("custom.metric"), undefined);
    assertEquals(formatEvalMetricLabel("toString"), undefined);
  });

  it("never words a label as an outcome", () => {
    for (
      const name of [
        "answer.exactMatch",
        "answer.contains",
        "answer.regex",
        "answer.jsonMatch",
        "answer.groundedness",
        "agent.noFailedTools",
        "agent.calledTool",
        "agent.notCalledTool",
        "agent.toolCallCount",
        "knowledge.citationPrecision",
        "knowledge.citationRecall",
        "ops.latency",
        "ops.tokens",
        "ops.cost",
      ]
    ) {
      const label = formatEvalMetricLabel(name) ?? "";
      assertEquals(
        /\b(contained|matched|was|were|had|called|did|stayed|avoided)\b/.test(label),
        false,
        label,
      );
    }
  });
});
