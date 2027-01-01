import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  datasets,
  evalAgent,
  type EvalMetric,
  type EvalMetricResult,
  type EvalRecord,
  type EvalReport,
  evalTool,
  metrics,
  runEval,
} from "veryfront/eval";
import {
  createEvalReportExporterRegistry,
  type EvalReportExportRedaction,
} from "#veryfront/extensions/eval";
import { createEvalExpect } from "./expect.ts";
import { runHostedEval } from "./runner.ts";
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

// Each check holds for this record, so a maximum of zero fails it.
const heldRecord = createRecord({ output: { text: "15.21" } });
const judge = async () => ({ score: 0.7 });
const negatedMetrics: Array<{ metric: EvalMetric; reason: string }> = [
  {
    metric: metrics.answer.exactMatch(),
    reason: 'The answer is exactly "15.21", but it must be different.',
  },
  {
    metric: metrics.answer.contains({ text: "5.2" }),
    reason: 'Found "5.2" in the answer, but it must be absent.',
  },
  {
    metric: metrics.answer.regex({ pattern: "^\\d+", flags: "m" }),
    reason: "Found a match for pattern ^\\d+ with flags m in the answer, but it must be absent.",
  },
  {
    metric: metrics.answer.jsonMatch({ expected: 15.21 }),
    reason: "The answer matches the JSON 15.21, but it must be different.",
  },
  {
    metric: metrics.answer.groundedness({ judge }),
    reason: "Score 0.7 is above the maximum of 0.",
  },
  {
    metric: metrics.agent.calledTool("search"),
    reason: 'Found 2 calls to tool "search", but they must be absent.',
  },
  {
    metric: metrics.agent.calledTool("search", { input: { q: "x" } }),
    reason:
      'Found a call to tool "search" with input that includes {"q":"x"}, but it must be absent.',
  },
  {
    metric: metrics.agent.notCalledTool("calculator"),
    reason: 'Found no calls to tool "calculator", but it must be called.',
  },
  {
    metric: metrics.agent.toolCallCount("search", { min: 1 }),
    reason: 'Found 2 calls to tool "search", but there must not be at least 1 call.',
  },
  {
    metric: metrics.knowledge.recallAtK({ k: 2 }),
    reason: 'Found "a.md" in the top 2, but it must be absent.',
  },
  {
    metric: metrics.knowledge.precisionAtK({ k: 2 }),
    reason: 'Retrieved "a.md", but it must be absent.',
  },
  {
    metric: metrics.knowledge.mrr({}),
    reason: 'Found "a.md" at rank 2, but it must be absent.',
  },
  {
    metric: metrics.knowledge.citationPrecision(),
    reason: 'Cited "a.md", but it must be absent.',
  },
  {
    metric: metrics.knowledge.citationRecall(),
    reason: 'Cited "a.md", but it must be absent.',
  },
  {
    metric: metrics.ops.latency({ maxMs: 50 }),
    reason: "Took 42.123ms, within the limit of 50ms, but it must be over the limit.",
  },
  {
    metric: metrics.ops.tokens({ maxTotal: 20 }),
    reason: "Token usage is within every limit, but it must be over at least one.",
  },
  {
    metric: metrics.ops.cost({ maxCredits: 5 }),
    reason: "Used 2 credits, within the limit of 5, but the cost must be over the limit.",
  },
  {
    metric: metrics.judge.rubric({ rubric: "Be exact.", judge }),
    reason: "Score 0.7 is above the maximum of 0.",
  },
];

/** Run metrics and export the report through a registry, as `runEval` does for every exporter. */
async function exportRun(
  runMetrics: EvalMetric[],
  redaction: EvalReportExportRedaction,
  overrides: { reference?: unknown; text?: string } = {},
): Promise<EvalReport> {
  const registry = createEvalReportExporterRegistry();
  const exported: EvalReport[] = [];
  registry.register({
    id: "capture",
    export(report) {
      exported.push(report);
    },
  });
  await runEval(
    evalAgent({
      id: "eval:split",
      target: "agent:assistant",
      dataset: datasets.inline([{
        id: "q1",
        input: "Split the bill.",
        metadata: { expectedKnowledge: ["secret-a.md"] },
        ...(Object.hasOwn(overrides, "reference") ? { reference: overrides.reference } : {}),
      }]),
      metrics: runMetrics,
    }),
    {
      adapters: {
        agent: async () => ({
          text: overrides.text ?? "Each person pays £16.",
          completed: true,
          retrievedContext: [{ source: "other.md" }, { source: "secret-a.md" }],
        }),
      },
      export: { registry, exporterIds: ["capture"], context: { redaction } },
    },
  );
  const report = exported[0];
  assert(report);
  return report;
}

/** Explanations on the record's metrics, and on the gate failures that copy them. */
function exportedReasons(report: EvalReport): Array<Array<string | undefined>> {
  return [
    report.records[0]?.metrics?.map(({ explanation }) => explanation) ?? [],
    report.summary.gateFailures?.filter(({ name }) => name !== "record.error")
      .map(({ explanation }) => explanation) ?? [],
  ];
}

function builtInMetricNames(): string[] {
  return Object.entries(metrics).flatMap(([family, factories]) =>
    Object.keys(factories).map((name) => `${family}.${name}`)
  );
}

describe("eval/metric-reasons", () => {
  it("covers every built-in metric", () => {
    const covered = new Set(failingMetrics.map(({ metric }) => metric.name));
    const builtIn = builtInMetricNames();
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

  it("covers every built-in metric with a negated check", () => {
    const covered = new Set(negatedMetrics.map(({ metric }) => metric.name));
    // `noFailedTools` needs its own record: this one has a failed call.
    assertEquals(builtInMetricNames().filter((name) => !covered.has(name)), [
      "agent.noFailedTools",
    ]);
  });

  for (const { metric, reason } of negatedMetrics) {
    it(`says what a negated ${metric.name} found: ${reason}`, async () => {
      const result = await metric.gate({ max: 0 }).evaluate(heldRecord);
      assertEquals(result.pass, false);
      assertEquals(result.explanation, reason);
      assert(!("foundReason" in result), "the internal reason must not reach a report");
      assert(!("missReason" in result), "the internal reason must not reach a report");
    });
  }

  it("says what a negated noFailedTools found", async () => {
    const record = createRecord({ trace: { events: [], toolCalls: [] } });
    const result = await metrics.agent.noFailedTools().gate({ max: 0 }).evaluate(record);
    assertEquals(result.score, 1);
    assertEquals(result.pass, false);
    assertEquals(
      result.explanation,
      "Found no failed tool calls, but at least one must fail.",
    );
  });

  it("fails a call check on an uncalled tool without reading its expected input", async () => {
    // JSON cannot hold a bigint, so building text from this input would throw.
    const result = await metrics.agent.calledTool("calculator", { input: { total: 1n } })
      .evaluate(createRecord());
    assertEquals(result.pass, false);
    assertEquals(result.score, 0);
    assertEquals(
      result.explanation,
      'Expected a call to tool "calculator", but it was not called.',
    );
  });

  it("explains a missed threshold that does not negate the check", async () => {
    const contains = await metrics.answer.contains({ text: "£16" }).gate({ min: 2 })
      .evaluate(createRecord());
    assertEquals(contains.explanation, "Score 1 is below the minimum of 2.");
    const recall = await metrics.knowledge.recallAtK({ k: 2 }).gate({ max: 0.4 })
      .evaluate(createRecord());
    assertEquals(
      recall.explanation,
      'Found 1 of 2 expected sources in the top 2. Missing: "b.md". Score 0.5 is above the maximum of 0.4.',
    );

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

  const explanationsOnly = { includeMetricExplanations: true };
  const withEvidence = { includeMetricExplanations: true, includeMetricEvidence: true };

  it("exports reasons that quote nothing with explanation access alone", async () => {
    const report = await exportRun([
      metrics.answer.exactMatch(),
      metrics.answer.jsonMatch(),
      metrics.answer.contains({ text: "£16" }).gate({ min: 2 }),
      metrics.agent.noFailedTools().gate({ max: 0 }),
      metrics.knowledge.mrr({}),
    ], explanationsOnly);
    const reasons = [
      "The case has no reference to compare the answer with.",
      "The case has no expected JSON to compare the answer with.",
      "Score 1 is below the minimum of 2.",
      "Found no failed tool calls, but at least one must fail.",
      "The first expected source was at rank 2. Score 0.5 is below the minimum of 1.",
    ];
    assertEquals(exportedReasons(report), [reasons, reasons]);
  });

  it("withholds reasons that quote content until their settings allow it", async () => {
    const quoting = [
      metrics.answer.contains({ text: "secret-a" }),
      metrics.answer.contains({ text: "£16" }).gate({ max: 0 }),
      metrics.agent.calledTool("secret-a-tool"),
      metrics.agent.notCalledTool("secret-a-tool").gate({ max: 0 }),
      metrics.knowledge.recallAtK({ k: 1 }),
      metrics.knowledge.recallAtK({ k: 2 }).gate({ max: 0 }),
      metrics.knowledge.mrr({ k: 1 }),
    ];
    const withheld = quoting.map(() => undefined);
    const report = await exportRun(quoting, explanationsOnly);
    assertEquals(exportedReasons(report), [withheld, withheld]);
    assert(!JSON.stringify(report).includes("secret-a"));

    const [allowed = []] = exportedReasons(await exportRun(quoting, withEvidence));
    assertEquals(allowed.length, quoting.length);
    assert(allowed.every((reason) => reason !== undefined));
  });

  it("withholds reasons that quote the reference until references are allowed", async () => {
    const quoting = [metrics.answer.exactMatch().gate({ max: 0 }), metrics.answer.jsonMatch()];
    const answer = { reference: "secret", text: "secret" };
    for (const redaction of [explanationsOnly, withEvidence]) {
      const report = await exportRun(quoting, redaction, answer);
      assertEquals(exportedReasons(report)[0], [undefined, undefined]);
      assert(!JSON.stringify(report).includes('secret\\"'));
    }
    const report = await exportRun(quoting, { ...withEvidence, includeReferences: true }, answer);
    assertEquals(exportedReasons(report)[0], [
      'The answer is exactly "secret", but it must be different.',
      'Expected the answer to match the JSON "secret", but it is not valid JSON.',
    ]);
  });

  it("exports a thrown metric's reason, which the record error already carries", async () => {
    const thrown = metrics.answer.exactMatch();
    thrown.evaluate = () => {
      throw new Error("grader crashed");
    };
    const reason = "Metric evaluation failed: grader crashed";

    // The record error is exported under every setting, so the reason shows nothing new.
    const redacted = await exportRun([thrown], {});
    assertEquals(redacted.records[0]?.error, reason);
    assertEquals(exportedReasons(redacted), [[undefined], [undefined]]);

    const report = await exportRun([thrown], explanationsOnly);
    assertEquals(report.records[0]?.error, reason);
    assertEquals(exportedReasons(report), [[reason], [reason]]);
  });

  it("withholds a thrown metric's reason when the record error drops its message", async () => {
    const thrown = metrics.answer.exactMatch();
    thrown.evaluate = () => {
      throw new Error("secret-a");
    };
    const registry = createEvalReportExporterRegistry();
    const exported: EvalReport[] = [];
    registry.register({
      id: "capture",
      export(report) {
        exported.push(report);
      },
    });
    await runHostedEval(
      evalTool({ target: "tool:test", dataset: [{ id: "q1", input: {} }], metrics: [thrown] }),
      {
        // The tool error fills the size limit, so the combined record error is only a notice.
        adapters: {
          tool: () => ({ output: undefined, outcome: "error", error: "é".repeat(524_287) }),
        },
        export: {
          registry,
          exporterIds: ["capture"],
          context: { redaction: explanationsOnly },
        },
      },
    );
    const report = exported[0];
    assert(report);
    assert(report.records[0]?.error?.includes("over the limit"));
    assertEquals(exportedReasons(report), [[undefined], [undefined]]);
  });

  it("withholds a harmless reason once its result is rebuilt with other text", async () => {
    const metric = metrics.answer.contains({ text: "£16" }).gate({ min: 2 });
    const rewritten: EvalMetric = {
      ...metric,
      async evaluate(record, context) {
        return { ...await metric.evaluate(record, context), explanation: "Expected secret-a." };
      },
    };
    const mutated: EvalMetric = {
      ...metric,
      async evaluate(record, context) {
        const result = await metric.evaluate(record, context);
        result.explanation = "Expected secret-a.";
        return result;
      },
    };
    const report = await exportRun([rewritten, mutated], explanationsOnly);
    assertEquals(exportedReasons(report), [[undefined, undefined], [undefined, undefined]]);
  });
});
