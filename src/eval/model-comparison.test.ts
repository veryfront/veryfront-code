import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { EvalReport } from "veryfront/eval";
import { compareEvalModelReports, createEvalModelComparisonMarkdown } from "./model-comparison.ts";

function createReport(
  model: string,
  overrides: {
    runId?: string;
    passed?: number;
    failed?: number;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    billableInputTokens?: number;
    billableOutputTokens?: number;
    costUsd?: number;
    providerInputCostUsd?: number;
    providerOutputCostUsd?: number;
    providerCostUsd?: number;
    veryfrontInputChargeUsd?: number;
    veryfrontOutputChargeUsd?: number;
    veryfrontChargeUsd?: number;
    veryfrontBilledUsd?: number;
    costCredits?: number;
    costSource?: "gateway" | "missing" | "partial";
    billingMode?: "direct" | "deferred";
    usageCaptureStatus?: "complete" | "partial" | "missing";
    p95Ms?: number;
    groundednessScore?: number;
    measureGroundedness?: boolean;
    failedExamples?: string[];
    groundednessRecords?: number[];
  } = {},
): EvalReport {
  const measureGroundedness = overrides.measureGroundedness ?? true;
  const records = (overrides.failedExamples ?? []).map((exampleId) => ({
    id: `${exampleId}:1`,
    evalId: "eval:support",
    exampleId,
    repetition: 1,
    input: "question",
    output: { text: "answer" },
    metadata: {},
    trace: { events: [], toolCalls: [] },
    usage: {},
    durationMs: 100,
    completed: true,
    metrics: measureGroundedness
      ? [
        {
          name: "answer.groundedness",
          family: "answer" as const,
          severity: "gate" as const,
          score: overrides.groundednessScore ?? 1,
          pass: (overrides.groundednessScore ?? 1) >= 0.8,
        },
      ]
      : [],
  }));
  const scoredRecords = (overrides.groundednessRecords ?? []).map((score, index) => ({
    id: `grounded-${index}:1`,
    evalId: "eval:support",
    exampleId: `grounded-${index}`,
    repetition: 1,
    input: "question",
    output: { text: "answer" },
    metadata: {},
    trace: { events: [], toolCalls: [] },
    usage: {},
    durationMs: 100,
    completed: true,
    metrics: [
      {
        name: "answer.groundedness",
        family: "answer" as const,
        severity: "gate" as const,
        score,
        pass: true,
      },
    ],
  }));
  const passed = overrides.passed ?? 4;
  const failed = overrides.failed ?? 0;
  return {
    kind: "eval-report",
    runId: overrides.runId ?? `evalrun_${model.replaceAll("/", "_")}`,
    definitionId: "eval:support",
    targetKind: "agent",
    target: "agent:support",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
    metadata: { model },
    summary: {
      records: passed + failed,
      passed,
      failed,
      passRate: passed / (passed + failed),
      metrics: measureGroundedness
        ? [
          {
            name: "answer.groundedness",
            family: "answer",
            severity: "gate",
            passed,
            failed,
            skipped: 0,
            passRate: failed === 0 ? 1 : passed / (passed + failed),
          },
        ]
        : [],
      duration: {
        totalMs: (passed + failed) * 100,
        minMs: 80,
        maxMs: overrides.p95Ms ?? 100,
        meanMs: 100,
        p50Ms: 95,
        p95Ms: overrides.p95Ms ?? 100,
      },
      usage: {
        inputTokens: overrides.inputTokens,
        outputTokens: overrides.outputTokens,
        totalTokens: overrides.totalTokens,
        billableInputTokens: overrides.billableInputTokens,
        billableOutputTokens: overrides.billableOutputTokens,
        costUsd: overrides.costUsd,
        providerInputCostUsd: overrides.providerInputCostUsd,
        providerOutputCostUsd: overrides.providerOutputCostUsd,
        providerCostUsd: overrides.providerCostUsd,
        veryfrontInputChargeUsd: overrides.veryfrontInputChargeUsd,
        veryfrontOutputChargeUsd: overrides.veryfrontOutputChargeUsd,
        veryfrontChargeUsd: overrides.veryfrontChargeUsd,
        veryfrontBilledUsd: overrides.veryfrontBilledUsd,
        costCredits: overrides.costCredits,
        costSource: overrides.costSource,
        billingMode: overrides.billingMode,
        usageCaptureStatus: overrides.usageCaptureStatus,
      },
      gateFailures: failed === 0 ? [] : [
        {
          recordId: `${overrides.failedExamples?.[0] ?? "q1"}:1`,
          exampleId: overrides.failedExamples?.[0] ?? "q1",
          repetition: 1,
          name: "answer.groundedness",
          family: "answer",
          severity: "gate",
        },
      ],
      failedExamples: (overrides.failedExamples ?? []).map((exampleId) => ({
        exampleId,
        records: 1,
        passed: 0,
        failed: 1,
        passRate: 0,
        flaky: false,
      })),
    },
    records: [...records, ...scoredRecords],
  };
}

describe("eval/model-comparison", () => {
  it("recommends promotion when the candidate preserves quality and has a cheaper signal", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", { totalTokens: 10_000, costCredits: 1 }),
        createReport("moonshotai/kimi-k2.6", { totalTokens: 9_000, costCredits: 0.5 }),
      ],
      { baselineModel: "anthropic/claude-opus-4-6" },
    );

    assertEquals(comparison.baselineModel, "anthropic/claude-opus-4-6");
    assertEquals(comparison.candidateModels, ["moonshotai/kimi-k2.6"]);
    assertEquals(comparison.recommendation, {
      decision: "promote-candidate",
      model: "moonshotai/kimi-k2.6",
      reasons: [
        "candidate has no quality regressions",
        "groundedness is at or above 0.8",
        "Veryfront credits improved by 50%",
      ],
    });
  });

  it("keeps the baseline when the candidate groundedness falls below the gate", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", { totalTokens: 10_000, costCredits: 1 }),
        createReport("moonshotai/kimi-k2.6", {
          totalTokens: 9_000,
          costCredits: 0.5,
          groundednessRecords: [0.2],
        }),
      ],
      { baselineModel: "anthropic/claude-opus-4-6" },
    );

    assertEquals(
      comparison.candidates[0]?.decision,
      "keep-baseline",
      "a candidate below the groundedness gate is not promoted",
    );
    assertEquals(
      comparison.candidates[0]?.reasons.includes("groundedness is below 0.8"),
      true,
      "the decision names the groundedness gate",
    );

    const boundary = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", { totalTokens: 10_000, costCredits: 1 }),
        createReport("moonshotai/kimi-k2.6", {
          totalTokens: 9_000,
          costCredits: 0.5,
          groundednessRecords: [0.8],
        }),
      ],
      { baselineModel: "anthropic/claude-opus-4-6", minGroundedness: 0.8 },
    );

    assertEquals(
      boundary.candidates[0]?.decision,
      "promote-candidate",
      "a candidate exactly at the groundedness gate is still promoted",
    );
  });

  it("keeps the baseline when a candidate violates absolute constraint bounds", () => {
    const aboveMax = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", { totalTokens: 10_000, costCredits: 1 }),
        createReport("moonshotai/kimi-k2.6", { totalTokens: 9_000, costCredits: 0.5 }),
      ],
      {
        baselineModel: "anthropic/claude-opus-4-6",
        constraints: { costCredits: { max: 0.25 } },
      },
    );

    assertEquals(
      aboveMax.candidates[0]?.constraintFailures,
      ["costCredits 0.5 is above the allowed 0.25"],
      "an absolute max constraint is enforced",
    );
    assertEquals(
      aboveMax.candidates[0]?.decision,
      "keep-baseline",
      "a candidate above an absolute max constraint is not promoted",
    );

    const belowMin = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", { totalTokens: 10_000, costCredits: 1 }),
        createReport("moonshotai/kimi-k2.6", {
          totalTokens: 9_000,
          costCredits: 0.5,
          groundednessRecords: [0.9],
        }),
      ],
      {
        baselineModel: "anthropic/claude-opus-4-6",
        constraints: { groundednessScore: { min: 0.95 } },
      },
    );

    assertEquals(
      belowMin.candidates[0]?.constraintFailures,
      ["groundednessScore 0.9 is below the required 0.95"],
      "an absolute min constraint is enforced",
    );
    assertEquals(
      belowMin.candidates[0]?.decision,
      "keep-baseline",
      "a candidate below an absolute min constraint is not promoted",
    );

    const unmeasured = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", {
          measureGroundedness: false,
          totalTokens: 10_000,
          costCredits: 1,
        }),
        createReport("moonshotai/kimi-k2.6", {
          measureGroundedness: false,
          totalTokens: 9_000,
          costCredits: 0.5,
        }),
      ],
      {
        baselineModel: "anthropic/claude-opus-4-6",
        constraints: { groundednessScore: { min: 0.5 } },
      },
    );

    assertEquals(
      unmeasured.candidates[0]?.constraintFailures,
      ["groundednessScore was not measured"],
      "a constraint on an unmeasured metric fails closed",
    );
  });

  it("keeps the baseline when a cheaper candidate introduces new failed examples", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", { totalTokens: 10_000, costCredits: 1 }),
        createReport("moonshotai/kimi-k2.6", {
          passed: 3,
          failed: 1,
          totalTokens: 7_500,
          costCredits: 0.4,
          failedExamples: ["refund-escalation"],
        }),
      ],
      { baselineModel: "anthropic/claude-opus-4-6" },
    );

    assertEquals(comparison.recommendation.decision, "keep-baseline");
    assertEquals(comparison.candidates[0]?.newFailedExamples, ["refund-escalation"]);
  });

  it("promotes cheaper candidates that pass gates even when soft metrics drop", () => {
    const baseline = createReport("anthropic/claude-opus-4-6", {
      passed: 3,
      failed: 1,
      totalTokens: 10_000,
      failedExamples: ["sso-login-after-release"],
    });
    baseline.summary.metrics.push({
      name: "knowledge.precisionAtK",
      family: "knowledge",
      severity: "soft",
      passed: 4,
      failed: 0,
      skipped: 0,
      passRate: 1,
    });

    const candidate = createReport("moonshotai/kimi-k2.6", {
      totalTokens: 6_000,
    });
    candidate.summary.metrics.push({
      name: "knowledge.precisionAtK",
      family: "knowledge",
      severity: "soft",
      passed: 3,
      failed: 1,
      skipped: 0,
      passRate: 0.75,
    });

    const comparison = compareEvalModelReports([baseline, candidate], {
      baselineModel: "anthropic/claude-opus-4-6",
    });

    assertEquals(comparison.candidates[0]?.decision, "promote-candidate");
    assertEquals(comparison.recommendation.decision, "promote-candidate");
  });

  it("uses credits even when historical USD and internal provider costs fall", () => {
    const reports = [
      createReport("baseline", {
        costUsd: 1,
        veryfrontChargeUsd: 0.14,
        veryfrontBilledUsd: 0.4,
        providerCostUsd: 0.1,
        costCredits: 4,
        costSource: "gateway",
      }),
      createReport("candidate", {
        costUsd: 0.5,
        veryfrontChargeUsd: 0.08,
        veryfrontBilledUsd: 0.2,
        providerCostUsd: 0.05,
        costCredits: 15,
        costSource: "gateway",
      }),
    ];
    const comparison = compareEvalModelReports(reports, { baselineModel: "baseline" });
    assertEquals(comparison.candidates[0]?.decision, "needs-review");
    assertEquals(comparison.candidates[0]?.costImprovementPct, -2.75);
    assertEquals(
      comparison.candidates[0]?.reasons.includes("Veryfront credits regressed by 275%"),
      true,
    );
    assertEquals(comparison.models.map((row) => row.costCredits), [4, 15]);
    for (const row of comparison.models) {
      assertEquals(Object.keys(row).filter((key) => key.endsWith("Usd")), ["providerCostUsd"]);
    }
    const weighted = compareEvalModelReports(reports, {
      baselineModel: "baseline",
      objectives: { costCredits: { weight: 1, direction: "minimize" } },
    });
    assertEquals(weighted.candidates[0]?.objectiveScore, -2.75);
  });

  it("requires review before trading unmeasured credits for fewer tokens or lower latency", () => {
    for (
      const [baseline, candidate] of [
        [{ veryfrontBilledUsd: 0.4 }, { veryfrontBilledUsd: 1.5 }],
        [{ providerCostUsd: 0.1 }, { providerCostUsd: 1 }],
        [{ costUsd: 1 }, { costUsd: 0.1 }],
        [{ veryfrontChargeUsd: 1 }, { veryfrontChargeUsd: 0.1 }],
        [{}, { providerInputCostUsd: 0 }],
        [{ providerOutputCostUsd: 1 }, {}],
        [{}, { costCredits: 1 }],
        [{ costCredits: 4 }, {}],
        [{ costCredits: 4 }, { costUsd: 0.1 }],
        [{ costCredits: 4 }, { providerCostUsd: 0.1 }],
        [{ costCredits: 4 }, { veryfrontChargeUsd: 0.1 }],
        [{ costCredits: 4 }, { costCredits: 1, costSource: "missing" }],
        [{ costCredits: 4 }, { costCredits: -1 }],
        [{ costCredits: 4 }, { costCredits: 15, costSource: "partial" }],
        [{ costCredits: 4, costSource: "missing" }, { costCredits: 1 }],
      ] as const
    ) {
      const comparison = compareEvalModelReports([
        createReport("baseline", { totalTokens: 100, p95Ms: 200, ...baseline }),
        createReport("candidate", { totalTokens: 50, p95Ms: 100, ...candidate }),
      ], { baselineModel: "baseline" });
      assertEquals(comparison.candidates[0]?.costImprovementPct, undefined);
      assertEquals(comparison.recommendation.decision, "needs-review");
      assertEquals(
        comparison.recommendation.reasons.at(-1),
        "Veryfront credits were not measured for both runs",
      );
    }
  });

  it("checks for historical costs omitted from report totals", () => {
    const candidate = createReport("candidate", { totalTokens: 50, groundednessRecords: [1] });
    candidate.records[0]!.usage.veryfrontBilledUsd = 1;
    const comparison = compareEvalModelReports([
      createReport("baseline", { totalTokens: 100 }),
      candidate,
    ], { baselineModel: "baseline" });
    assertEquals(comparison.recommendation.decision, "needs-review");
  });

  it("still promotes token or latency savings when neither run reports costs", () => {
    for (const candidate of [{ totalTokens: 50 }, { p95Ms: 50 }]) {
      const comparison = compareEvalModelReports([
        createReport("baseline", { totalTokens: 100, p95Ms: 100 }),
        createReport("candidate", candidate),
      ], { baselineModel: "baseline" });
      assertEquals(comparison.recommendation.decision, "promote-candidate");
    }
  });

  it("flags increased credit use from a zero baseline without inventing a percentage", () => {
    const comparison = compareEvalModelReports([
      createReport("baseline", { costCredits: 0, totalTokens: 100 }),
      createReport("candidate", { costCredits: 1, totalTokens: 50 }),
    ], { baselineModel: "baseline" });
    assertEquals(comparison.recommendation.decision, "needs-review");
    assertEquals(comparison.recommendation.reasons.at(-1), "Veryfront credits increased from zero");
    assertEquals(comparison.candidates[0]?.costImprovementPct, undefined);
  });

  it("keeps historical USD policies separate from credits and provider telemetry", () => {
    const usage = { costUsd: 1, providerCostUsd: 1, veryfrontChargeUsd: 1, costCredits: 1 };
    const reports = [createReport("baseline", usage), createReport("candidate", usage)];
    const constrained = compareEvalModelReports(reports, {
      baselineModel: "baseline",
      constraints: { costUsd: { max: 2 } },
    });
    assertEquals(constrained.candidates[0]?.constraintFailures, ["costUsd was not measured"]);
    const weighted = compareEvalModelReports(reports, {
      baselineModel: "baseline",
      objectives: { veryfrontChargeUsd: { weight: 1, direction: "minimize" } },
    });
    assertEquals(weighted.candidates[0]?.objectiveScore, undefined);
    assertEquals(weighted.recommendation.decision, "needs-review");
  });

  it("leaves every deprecated charge metric unmeasured while costCredits is measured", () => {
    const usage = {
      veryfrontInputChargeUsd: 1,
      veryfrontOutputChargeUsd: 1,
      veryfrontChargeUsd: 1,
      veryfrontBilledUsd: 1,
      costCredits: 1,
    };
    const reports = [createReport("baseline", usage), createReport("candidate", usage)];
    const chargeMetrics = [
      "veryfrontInputChargeUsd",
      "veryfrontOutputChargeUsd",
      "veryfrontChargeUsd",
      "veryfrontBilledUsd",
    ] as const;
    for (const metric of chargeMetrics) {
      const comparison = compareEvalModelReports(reports, {
        baselineModel: "baseline",
        constraints: { [metric]: { max: 0.5 } },
      });
      assertEquals(comparison.candidates[0]?.constraintFailures, [`${metric} was not measured`]);
    }
    const credits = compareEvalModelReports(reports, {
      baselineModel: "baseline",
      constraints: { costCredits: { max: 0.5 } },
    });
    assertEquals(credits.candidates[0]?.constraintFailures, [
      "costCredits 1 is above the allowed 0.5",
    ]);
  });

  it("compares gateway credits without USD measurements", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-sonnet-4-6", {
          costCredits: 4,
          costSource: "gateway",
        }),
        createReport("moonshotai/kimi-k2.6", {
          costCredits: 16,
          costSource: "gateway",
        }),
      ],
      { baselineModel: "anthropic/claude-sonnet-4-6" },
    );

    assertEquals(comparison.candidates[0]?.decision, "needs-review");
    assertEquals(
      comparison.candidates[0]?.reasons.includes("Veryfront credits regressed by 300%"),
      true,
    );
  });

  it("does not promote token savings when credit use rises", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-sonnet-4-6", {
          totalTokens: 10_000,
          veryfrontChargeUsd: 0.4,
          veryfrontBilledUsd: 0.4,
          costCredits: 4,
          costSource: "gateway",
        }),
        createReport("moonshotai/kimi-k2.6", {
          totalTokens: 6_000,
          veryfrontChargeUsd: 1.6,
          veryfrontBilledUsd: 1.6,
          costCredits: 16,
          costSource: "gateway",
        }),
      ],
      { baselineModel: "anthropic/claude-sonnet-4-6" },
    );

    assertEquals(comparison.candidates[0]?.decision, "needs-review");
    assertEquals(comparison.recommendation.decision, "needs-review");
    assertEquals(
      comparison.candidates[0]?.reasons.includes("Veryfront credits regressed by 300%"),
      true,
    );
  });

  it("keeps the baseline when a candidate violates a configured latency constraint", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("openai/gpt-5.2", { totalTokens: 10_000, p95Ms: 10_000 }),
        createReport("moonshotai/kimi-k2.6", { totalTokens: 7_000, p95Ms: 25_000 }),
      ],
      {
        baselineModel: "openai/gpt-5.2",
        constraints: {
          p95Ms: { maxRegressionPct: 0.5 },
        },
      },
    );

    assertEquals(comparison.candidates[0]?.decision, "keep-baseline");
    assertEquals(comparison.candidates[0]?.constraintFailures, [
      "p95Ms regressed by 150%, above the allowed 50%",
    ]);
    assertEquals(comparison.recommendation.decision, "keep-baseline");
  });

  it("keeps the baseline when weighted objectives favor latency over token reduction", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("openai/gpt-5.2", { totalTokens: 10_000, p95Ms: 10_000 }),
        createReport("moonshotai/kimi-k2.6", { totalTokens: 7_000, p95Ms: 15_000 }),
      ],
      {
        baselineModel: "openai/gpt-5.2",
        objectives: {
          totalTokens: { weight: 0.3, direction: "minimize" },
          p95Ms: { weight: 0.7, direction: "minimize" },
        },
      },
    );

    assertEquals(comparison.candidates[0]?.decision, "keep-baseline");
    assertEquals(comparison.candidates[0]?.objectiveScore, -0.26);
    assertEquals(comparison.recommendation.decision, "keep-baseline");
  });

  it("promotes a candidate when weighted objectives favor token reduction over latency", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("openai/gpt-5.2", { totalTokens: 10_000, p95Ms: 10_000 }),
        createReport("moonshotai/kimi-k2.6", { totalTokens: 7_000, p95Ms: 15_000 }),
      ],
      {
        baselineModel: "openai/gpt-5.2",
        objectives: {
          totalTokens: { weight: 0.8, direction: "minimize" },
          p95Ms: { weight: 0.2, direction: "minimize" },
        },
      },
    );

    assertEquals(comparison.candidates[0]?.decision, "promote-candidate");
    assertEquals(comparison.candidates[0]?.objectiveScore, 0.14);
    assertEquals(comparison.recommendation.decision, "promote-candidate");
  });

  it("does not rank multiple default-promotable candidates by insertion order", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-sonnet-4-6", {
          costCredits: 34,
          p95Ms: 22_000,
          totalTokens: 33_000,
          costSource: "gateway",
        }),
        createReport("moonshotai/kimi-k2.6", {
          costCredits: 8,
          p95Ms: 44_000,
          totalTokens: 21_000,
          costSource: "gateway",
        }),
        createReport("openai/gpt-5.4-nano", {
          costCredits: 2,
          p95Ms: 8_000,
          totalTokens: 20_000,
          costSource: "gateway",
        }),
      ],
      { baselineModel: "anthropic/claude-sonnet-4-6" },
    );

    assertEquals(
      comparison.candidates.map((candidate) => candidate.decision),
      ["promote-candidate", "promote-candidate"],
    );
    assertEquals(comparison.recommendation, {
      decision: "promote-candidate",
      reasons: [
        "multiple candidate models are promotable: moonshotai/kimi-k2.6, openai/gpt-5.4-nano",
        "configure --comparison-policy objectives to rank candidates by your product requirements",
      ],
    });
  });

  it("keeps objective scores finite when the baseline metric is zero", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("openai/gpt-5.2", { passed: 0, failed: 4 }),
        createReport("moonshotai/kimi-k2.6", { passed: 4, failed: 0 }),
      ],
      {
        baselineModel: "openai/gpt-5.2",
        objectives: {
          passRate: { weight: 1, direction: "maximize" },
        },
      },
    );

    assertEquals(comparison.candidates[0]?.objectiveScore, 1);
    assertEquals(
      JSON.parse(JSON.stringify(comparison)).candidates[0].objectiveScore,
      1,
    );
  });

  it("promotes cheaper candidates when deterministic evals do not measure groundedness", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", {
          measureGroundedness: false,
          totalTokens: 10_000,
          costCredits: 1,
        }),
        createReport("moonshotai/kimi-k2.6", {
          measureGroundedness: false,
          totalTokens: 9_000,
          costCredits: 0.5,
        }),
      ],
      { baselineModel: "anthropic/claude-opus-4-6" },
    );

    assertEquals(comparison.recommendation, {
      decision: "promote-candidate",
      model: "moonshotai/kimi-k2.6",
      reasons: [
        "candidate has no quality regressions",
        "groundedness was not measured",
        "Veryfront credits improved by 50%",
      ],
    });
  });

  it("asks for review when quality passes but no efficiency signal is measurable", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6"),
        createReport("moonshotai/kimi-k2.6"),
      ],
      { baselineModel: "anthropic/claude-opus-4-6" },
    );

    assertEquals(comparison.recommendation.decision, "needs-review");
    assertEquals(comparison.recommendation.reasons, [
      "candidate has no quality regressions",
      "groundedness is at or above 0.8",
      "no cost, token, or latency improvement could be measured",
    ]);
  });

  it("renders a compact markdown report", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", {
          totalTokens: 10_000,
          costCredits: 1,
          p95Ms: 10_000,
        }),
        createReport("moonshotai/kimi-k2.6", {
          totalTokens: 9_000,
          costCredits: 0.5,
          p95Ms: 25_000,
        }),
      ],
      {
        baselineModel: "anthropic/claude-opus-4-6",
        constraints: {
          p95Ms: { maxRegressionPct: 0.5 },
        },
      },
    );
    const markdown = createEvalModelComparisonMarkdown(comparison);

    assertEquals(
      markdown.includes("| moonshotai/kimi-k2.6 | candidate |"),
      true,
    );
    assertEquals(markdown.includes("## Candidates"), true);
    assertEquals(
      markdown.includes("p95Ms regressed by 150%, above the allowed 50%"),
      true,
    );
  });

  it("preserves fractional credit differences in the model rows", () => {
    const comparison = compareEvalModelReports([
      createReport("baseline", { costCredits: 0.002 }),
      createReport("candidate", { costCredits: 0.001 }),
    ], { baselineModel: "baseline" });
    assertEquals(comparison.candidates[0]?.costImprovementPct, 0.5);
    const markdown = createEvalModelComparisonMarkdown(comparison);
    assertEquals(markdown.includes("| 0.002 | not measured |"), true);
    assertEquals(markdown.includes("| 0.001 | not measured |"), true);
  });

  it("renders unmeasured cost cells explicitly", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("openai/gpt-5.2"),
        createReport("moonshotai/kimi-k2.6"),
      ],
      { baselineModel: "openai/gpt-5.2" },
    );

    const markdown = createEvalModelComparisonMarkdown(comparison);

    assertEquals(
      markdown.includes("| not measured | not measured | - | - |"),
      true,
    );
  });

  it("shows credits and labels the internal provider cost breakdown", () => {
    const comparison = compareEvalModelReports(
      [
        createReport("anthropic/claude-opus-4-6", {
          inputTokens: 8_000,
          outputTokens: 2_000,
          totalTokens: 10_000,
          billableInputTokens: 8_000,
          billableOutputTokens: 2_000,
          providerInputCostUsd: 0.3,
          providerOutputCostUsd: 0.1,
          providerCostUsd: 0.4,
          veryfrontInputChargeUsd: 0.75,
          veryfrontOutputChargeUsd: 0.25,
          veryfrontChargeUsd: 1,
          veryfrontBilledUsd: 1,
          costCredits: 10,
          costSource: "gateway",
          billingMode: "deferred",
          usageCaptureStatus: "complete",
        }),
        createReport("moonshotai/kimi-k2.6", {
          inputTokens: 7_000,
          outputTokens: 2_000,
          totalTokens: 9_000,
          billableInputTokens: 7_000,
          billableOutputTokens: 2_000,
          providerInputCostUsd: 0.12,
          providerOutputCostUsd: 0.08,
          providerCostUsd: 0.2,
          veryfrontInputChargeUsd: 0.3,
          veryfrontOutputChargeUsd: 0.2,
          veryfrontChargeUsd: 0.5,
          veryfrontBilledUsd: 0.5,
          costCredits: 5,
          costSource: "gateway",
          billingMode: "deferred",
          usageCaptureStatus: "complete",
        }),
      ],
      { baselineModel: "anthropic/claude-opus-4-6" },
    );

    assertEquals(comparison.recommendation, {
      decision: "promote-candidate",
      model: "moonshotai/kimi-k2.6",
      reasons: [
        "candidate has no quality regressions",
        "groundedness is at or above 0.8",
        "Veryfront credits improved by 50%",
      ],
    });

    const markdown = createEvalModelComparisonMarkdown(comparison);
    assertEquals(
      markdown.includes(
        "| Model | Role | Passed | Failed | Pass rate | Groundedness | Input tok | Output tok | Total tok | Billable in | Billable out | Credits | Internal provider input cost (USD) | Internal provider output cost (USD) | Internal provider cost (USD) | Cost source | Billing mode | p95 ms |",
      ),
      true,
    );
    assertEquals(markdown.includes("| moonshotai/kimi-k2.6 | candidate |"), true);
    assertEquals(/Metered|Billed USD/.test(markdown), false);
    const rows = markdown.split("\n").filter((line) => line.startsWith("|")).slice(0, 4);
    assertEquals(rows.map((line) => line.split("|").length), [20, 20, 20, 20]);
    assertEquals(
      markdown.includes(
        "Model comparison uses credits by default.",
      ),
      true,
    );
    assertEquals(
      markdown.includes(
        "| 7000 | 2000 | 9000 | 7000 | 2000 | 5.00 | 0.12 | 0.08 | 0.20 | gateway | deferred |",
      ),
      true,
    );
  });

  it("rejects ambiguous reports and malformed comparison policies", () => {
    const baseline = createReport("baseline");
    const candidate = createReport("candidate");

    assertThrows(
      () => compareEvalModelReports([baseline], { baselineModel: "baseline" }),
      Error,
      "at least one candidate",
    );
    assertThrows(
      () =>
        compareEvalModelReports([baseline, baseline, candidate], {
          baselineModel: "baseline",
        }),
      Error,
      "Duplicate eval model report",
    );
    assertThrows(
      () =>
        compareEvalModelReports([baseline, candidate], {
          baselineModel: "baseline",
          minGroundedness: Number.NaN,
        }),
      Error,
      "finite",
    );
    assertThrows(
      () =>
        compareEvalModelReports([baseline, candidate], {
          baselineModel: "baseline",
          objectives: {
            totalTokens: { weight: -1, direction: "minimize" },
          },
        }),
      Error,
      "at least 0",
    );
  });
});
