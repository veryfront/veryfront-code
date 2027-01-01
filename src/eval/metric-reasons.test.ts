import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  datasets,
  evalAgent,
  type EvalMetric,
  type EvalMetricResult,
  type EvalRecord,
  metrics,
  runEval,
} from "veryfront/eval";
import { createEvalExpect } from "./expect.ts";
import { formatReasonNumber, listReasonNames, quoteReasonText } from "./metric-reasons.ts";

function createRecord(overrides: Partial<EvalRecord> = {}): EvalRecord {
  return {
    id: "q1:1",
    evalId: "eval:answers",
    exampleId: "q1",
    repetition: 1,
    input: "Split the bill.",
    output: { text: "Each person pays £16." },
    reference: "15.21",
    metadata: { expectedKnowledge: ["a.md", "b.md"] },
    retrievedContext: [
      { source: "x.md", content: "x" },
      { source: "a.md", content: "a" },
    ],
    citations: [{ source: "a.md" }, { source: "x.md" }],
    trace: {
      events: [],
      toolCalls: [
        { name: "search", status: "error", input: { q: "x" } },
        { name: "search", status: "ok", input: { q: "y" } },
      ],
    },
    usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, costCredits: 2 },
    durationMs: 42.12345,
    completed: true,
    ...overrides,
  };
}

const failingMetrics: Array<{ metric: EvalMetric; label: string; reason: string }> = [
  {
    metric: metrics.answer.exactMatch(),
    label: "Answer matches the reference exactly",
    reason: 'Expected the answer to be exactly "15.21".',
  },
  {
    metric: metrics.answer.contains({ text: "15.21" }),
    label: 'Answer contains "15.21"',
    reason: 'Expected "15.21" in the answer.',
  },
  {
    metric: metrics.answer.contains({ text: "each", caseSensitive: true }),
    label: 'Answer contains "each"',
    reason: 'Expected "each" in the answer, matching case.',
  },
  {
    metric: metrics.answer.regex({ pattern: "^\\d+$", flags: "m" }),
    label: "Answer matches pattern ^\\d+$",
    reason: "Expected the answer to match pattern ^\\d+$ with flags m.",
  },
  {
    metric: metrics.answer.jsonMatch({ expected: { total: 15.21 } }),
    label: "Answer matches the expected JSON",
    reason: 'Expected the answer to match the JSON {"total":15.21}, but it is not valid JSON.',
  },
  {
    metric: metrics.answer.groundedness({ judge: async () => ({ score: 0 }) }),
    label: "Answer is grounded in its sources",
    reason: "The judge did not pass the answer and scored it 0.",
  },
  {
    metric: metrics.agent.noFailedTools(),
    label: "No failed tool calls",
    reason: 'Expected no failed tool calls. Failed: "search".',
  },
  {
    metric: metrics.agent.calledTool("calculator"),
    label: 'Agent calls tool "calculator"',
    reason: 'Expected a call to tool "calculator", but it was not called.',
  },
  {
    metric: metrics.agent.calledTool("search", { input: { q: "z" }, match: "exact" }),
    label: 'Agent calls tool "search"',
    reason:
      'Expected a call to tool "search" with exactly the input {"q":"z"}, but none of its 2 calls matched.',
  },
  {
    metric: metrics.agent.notCalledTool("search"),
    label: 'Agent does not call tool "search"',
    reason: 'Expected no calls to tool "search", got 2.',
  },
  {
    metric: metrics.agent.toolCallCount("search", { exact: 1 }),
    label: 'Agent call count for tool "search" within range',
    reason: 'Expected exactly 1 call to tool "search", got 2.',
  },
  {
    metric: metrics.agent.toolCallCount("search", { min: 3 }),
    label: 'Agent call count for tool "search" within range',
    reason: 'Expected at least 3 calls to tool "search", got 2.',
  },
  {
    metric: metrics.agent.toolCallCount("search", { max: 0 }),
    label: 'Agent call count for tool "search" within range',
    reason: 'Expected at most 0 calls to tool "search", got 2.',
  },
  {
    metric: metrics.agent.toolCallCount("search", { min: 3, max: 4 }),
    label: 'Agent call count for tool "search" within range',
    reason: 'Expected 3 to 4 calls to tool "search", got 2.',
  },
  {
    metric: metrics.knowledge.recallAtK({ k: 2 }),
    label: "Knowledge recall@2",
    reason:
      'Found 1 of 2 expected sources in the top 2. Missing: "b.md". Score 0.5 is below the minimum of 1.',
  },
  {
    metric: metrics.knowledge.precisionAtK({ k: 2 }),
    label: "Knowledge precision@2",
    reason:
      '1 of 2 retrieved sources matched an expected source. Expected: "a.md", "b.md". Score 0.5 is below the minimum of 1.',
  },
  {
    metric: metrics.knowledge.mrr({}),
    label: "Knowledge MRR",
    reason: "The first expected source was at rank 2. Score 0.5 is below the minimum of 1.",
  },
  {
    metric: metrics.knowledge.citationPrecision(),
    label: "Knowledge citation precision",
    reason:
      '1 of 2 citations matched an expected source. Unsupported: "x.md". Score 0.5 is below the minimum of 1.',
  },
  {
    metric: metrics.knowledge.citationRecall(),
    label: "Knowledge citation recall",
    reason: 'Cited 1 of 2 expected sources. Missing: "b.md". Score 0.5 is below the minimum of 1.',
  },
  {
    metric: metrics.ops.latency({ maxMs: 10 }),
    label: "Answers within 10ms",
    reason: "Took 42.123ms, over the limit of 10ms.",
  },
  {
    metric: metrics.ops.tokens({ maxTotal: 10 }),
    label: "Token usage within budget",
    reason: "Used 16 total tokens (limit 10).",
  },
  {
    metric: metrics.ops.cost({ maxCredits: 0.5 }),
    label: "Cost within 0.5 credits",
    reason: "Used 2 credits, over the limit of 0.5.",
  },
  {
    metric: metrics.judge.rubric({ rubric: "Be exact.", judge: async () => ({ score: 0 }) }),
    label: "LLM as a judge",
    reason: "The judge did not pass the answer and scored it 0.",
  },
];

describe("eval/metric-reasons", () => {
  it("covers every built-in metric", () => {
    const covered = new Set(failingMetrics.map(({ metric }) => metric.name));
    const builtIn = Object.entries(metrics).flatMap(([family, factories]) =>
      Object.keys(factories).map((name) => `${family}.${name}`)
    );
    assertEquals(builtIn.filter((name) => !covered.has(name)), []);
  });

  for (const { metric, label, reason } of failingMetrics) {
    it(`names the check and explains the miss: ${label}, ${reason}`, async () => {
      const result = await metric.evaluate(createRecord());
      assertEquals(result.pass, false);
      assertEquals(result.label, label);
      assertEquals(result.explanation, reason);
      assert(!("missReason" in result), "the internal reason must not reach a report");
    });
  }

  it("lets a matching threshold override each built-in metric's failing verdict", async () => {
    for (const { metric } of failingMetrics) {
      const max = metric.family === "knowledge" ? 0.5 : 0;
      const result = await metric.gate({ max }).evaluate(createRecord());
      assertEquals(result.pass, true, metric.name);
    }
  });

  it("gives a passing result no reason", async () => {
    const record = createRecord({ output: { text: "15.21" } });
    assertEquals((await metrics.answer.exactMatch().evaluate(record)).explanation, undefined);
    const recall = await metrics.knowledge.recallAtK({ k: 2 }).gate({ min: 0.5 }).evaluate(record);
    assertEquals(recall.pass, true);
    assertEquals(recall.explanation, undefined);
    assert(!("missReason" in recall));
  });

  it("explains a missed threshold instead of a check that held", async () => {
    const negated = await metrics.answer.contains({ text: "£16" }).gate({ max: 0 })
      .evaluate(createRecord());
    assertEquals(negated.pass, false);
    assertEquals(negated.explanation, "Score 1 is above the maximum of 0.");

    const judged = await metrics.judge.rubric({
      rubric: "Be exact.",
      judge: async () => ({ score: 0.7 }),
    }).gate({ min: 0.8 }).evaluate(createRecord());
    assertEquals(judged.explanation, "Score 0.7 is below the minimum of 0.8.");
  });

  it("keeps the judge's own explanation", async () => {
    const judge = async () => ({ score: 0.1, pass: false, explanation: "Off by 79p." });
    for (
      const metric of [
        metrics.judge.rubric({ rubric: "Be exact.", judge }),
        metrics.answer.groundedness({ judge }),
      ]
    ) {
      const result = await metric.gate({ min: 0.8 }).evaluate(createRecord());
      assertEquals(result.explanation, "Off by 79p.");
      const overridden = await metric.soft({ max: 0.1 }).evaluate(createRecord());
      assertEquals(overridden.pass, true);
      assertEquals(overridden.explanation, "Off by 79p.");
    }
  });

  it("explains missing references and empty retrieval", async () => {
    const record = createRecord({ reference: undefined, retrievedContext: [] });
    assertEquals(
      (await metrics.answer.exactMatch().evaluate(record)).explanation,
      "The case has no reference to compare the answer with.",
    );
    assertEquals(
      (await metrics.answer.jsonMatch().evaluate(record)).explanation,
      "The case has no expected JSON to compare the answer with.",
    );
    assertEquals(
      (await metrics.knowledge.precisionAtK({ k: 1 }).evaluate(record)).explanation,
      'No sources were retrieved. Expected: "a.md", "b.md". Score 0 is below the minimum of 1.',
    );
    assertEquals(
      (await metrics.knowledge.mrr({}).evaluate(record)).explanation,
      'No expected source was retrieved. Expected: "a.md", "b.md". Score 0 is below the minimum of 1.',
    );
  });

  it("explains each failed expectation", () => {
    const checks: EvalMetricResult[] = [];
    const expect = createEvalExpect(createRecord({ completed: false }), checks);
    expect.completed().gate();
    expect.outputContains("15.21").gate();
    expect.noFailedTools().gate();
    expect.calledTool("calculator").gate();
    expect.notCalledTool("search").gate();
    expect.toolCallCount("search", { exact: 1 }).gate();

    assertEquals(checks.map((check) => [check.pass, check.explanation]), [
      [false, "Record did not complete."],
      [false, 'Expected "15.21" in the answer, matching case.'],
      [false, 'Expected no failed tool calls. Failed: "search".'],
      [false, 'Expected a call to tool "calculator", but it was not called.'],
      [false, 'Expected no calls to tool "search", got 2.'],
      [false, 'Expected exactly 1 call to tool "search", got 2.'],
    ]);
  });

  it("rejects invalid expectation thresholds before recording a verdict", () => {
    const checks: EvalMetricResult[] = [];
    const check = createEvalExpect(createRecord(), checks).outputContains("Paris");
    assertThrows(() => check.gate({}), Error, "requires min or max");
    assertThrows(() => check.soft({ min: Number.NaN }), Error, "finite");
    assertThrows(() => check.budget({ min: 1, max: 0 }), Error, "min cannot exceed max");
    assertEquals(checks, []);
  });

  it("applies a threshold to an expectation in place of its own verdict", () => {
    const checks: EvalMetricResult[] = [];
    const expect = createEvalExpect(createRecord({ completed: false }), checks);
    expect.completed().gate({ max: 0 });
    createEvalExpect(createRecord({ completed: true }), checks).completed().gate({ max: 0 });

    assertEquals(checks.map((check) => [check.pass, check.explanation]), [
      [true, undefined],
      [false, "Score 1 is above the maximum of 0."],
    ]);
  });

  it("shortens long expected values to one line and never copies the answer", async () => {
    const answer = "The answer goes on. ".repeat(500);
    const record = createRecord({
      output: { text: answer },
      reference: `first line\nsecond ${"x".repeat(5000)}`,
    });
    const { explanation = "" } = await metrics.answer.exactMatch().evaluate(record);
    assert(explanation.startsWith('Expected the answer to be exactly "first line second xxx'));
    assert(explanation.endsWith('…".'));
    assert(explanation.length < 130, explanation);
    assert(!explanation.includes("The answer goes on"));

    // The cut falls between the two halves of the emoji, which would leave invalid text.
    assertEquals(quoteReasonText(`${"x".repeat(78)}😀tail`), `"${"x".repeat(78)}…"`);
    assertEquals(listReasonNames(["a", "a", "b", "c", "d", "e"]), '"a", "b", "c" and 2 more');
  });

  it("does not round a number onto or across the limit it missed", () => {
    assertEquals(formatReasonNumber(1 / 3, 1), "0.333");
    assertEquals(formatReasonNumber(0.99999, 1), "0.99999");
    assertEquals(formatReasonNumber(0.0004, 0.0003), "0.0004");
    assertEquals(formatReasonNumber(0.9996, 0.9997), "0.9996");
  });

  it("carries the label and reason into the report's failures", async () => {
    const thrown = metrics.answer.regex({ pattern: "15" }).gate();
    thrown.evaluate = () => {
      throw new Error("grader crashed");
    };
    const report = await runEval(
      evalAgent({
        id: "eval:split",
        target: "agent:assistant",
        dataset: datasets.inline([{ id: "q1", input: "Split the bill." }]),
        metrics: [metrics.answer.contains({ text: "15.21" }).gate(), thrown],
      }),
      { adapters: { agent: async () => ({ text: "Each person pays £16." }) } },
    );

    assertEquals(
      report.summary.gateFailures
        ?.filter(({ name }) => name !== "record.error")
        .map(({ name, label, explanation }) => ({ name, label, explanation })),
      [
        {
          name: "answer.contains",
          label: 'Answer contains "15.21"',
          explanation: 'Expected "15.21" in the answer.',
        },
        {
          name: "answer.regex",
          label: "Answer matches pattern 15",
          explanation: "Metric evaluation failed: grader crashed",
        },
      ],
    );
  });
});
