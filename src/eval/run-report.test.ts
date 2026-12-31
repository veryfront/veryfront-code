import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { DiscoveredEval } from "./discovery.ts";
import type {
  EvalModelComparisonOptions,
  EvalReport,
  EvalReportComparisonPolicy,
  EvalReportExportConfig,
  EvalRunProvenance,
} from "./types.ts";
import { runEvalReport } from "./run-report.ts";
import { datasets, evalAgent, metrics, runEval } from "veryfront/eval";
import { createEvalModelAccessDeniedError } from "./model-access.ts";

const now = new Date("2026-06-21T01:02:03.004Z");
const provenance: EvalRunProvenance = {
  kind: "eval-run-provenance",
  environment: "local",
  source: { kind: "workspace" },
  frameworkVersion: "1.2.3",
};

type WriteCall = {
  path: string;
  content: string;
};

type TargetRun = {
  baseDir: string;
  runId: string;
  frameworkVersion: string;
  targetKind: EvalReport["targetKind"];
  target: string;
  targetAdapter: unknown;
  selectedModel?: string;
  maxOutputTokens?: number;
  metadata: unknown;
};

const registry = {
  register: () => {},
  unregister: () => {},
  get: () => undefined,
  require: () => {
    throw new Error("not implemented");
  },
  list: () => [],
  has: () => false,
  export: () => Promise.resolve([]),
} satisfies NonNullable<EvalReportExportConfig["registry"]>;

function createDiscoveredEval(): DiscoveredEval {
  return {
    id: "eval:answers",
    name: "Answers",
    filePath: "/repo/evals/answers.eval.ts",
    exportName: "answers",
    definition: {
      kind: "eval",
      id: "eval:answers",
      name: "Answers",
      targetKind: "agent",
      target: "agent:answers",
      dataset: {
        kind: "inline",
        examples: [{ id: "example-1", input: "What is Veryfront?" }],
        load: () => Promise.resolve([{ id: "example-1", input: "What is Veryfront?" }]),
      },
      metrics: [],
      repetitions: 1,
      tags: [],
      metadata: {},
    },
  };
}

function createSuiteEval(
  id: string,
  filePath: string,
  target: string,
  name = id,
  targetKind: EvalReport["targetKind"] = "agent",
): DiscoveredEval {
  return {
    ...createDiscoveredEval(),
    id,
    name,
    filePath,
    exportName: sanitizeTestExportName(id),
    definition: {
      ...createDiscoveredEval().definition,
      id,
      name,
      targetKind,
      target,
    },
  };
}

function sanitizeTestExportName(id: string): string {
  return id.replace(/^eval:/, "").replace(/[^A-Za-z0-9_]+/g, "_");
}

function createReport(
  overrides: Partial<EvalReport> = {},
): EvalReport {
  const runId = overrides.runId ?? "evalrun_20260621_010203004_abcdef12";
  return {
    kind: "eval-report",
    schemaVersion: 2,
    runId,
    definitionId: "eval:answers",
    targetKind: "agent",
    target: "agent:answers",
    startedAt: "2026-06-21T01:02:03.004Z",
    endedAt: "2026-06-21T01:02:04.004Z",
    summary: {
      records: 1,
      passed: 1,
      failed: 0,
      passRate: 1,
      metrics: [{
        name: "answer.correct",
        family: "answer",
        severity: "gate",
        passed: 1,
        failed: 0,
        skipped: 0,
        passRate: 1,
      }],
      failedExamples: [],
      usage: { totalTokens: 12, billingMode: "direct" },
    },
    records: [{
      id: "eval:answers/example-1/1",
      evalId: "eval:answers",
      exampleId: "example-1",
      repetition: 1,
      input: "What is Veryfront?",
      output: "A framework.",
      metadata: {},
      trace: { events: [], toolCalls: [] },
      usage: { totalTokens: 12 },
      durationMs: 1000,
      completed: true,
      metrics: [{
        name: "answer.correct",
        family: "answer",
        severity: "gate",
        pass: true,
      }],
    }],
    metadata: { provenance },
    ...overrides,
  };
}

function createModelReport(
  model: string,
  runId: string,
  overrides: Partial<EvalReport> = {},
): EvalReport {
  return createReport({
    runId,
    metadata: { provenance, model },
    summary: {
      ...createReport().summary,
      usage: {
        totalTokens: model === "openai/gpt-5.2" ? 100 : 70,
        costCredits: 3,
        costUsd: 0.5,
        veryfrontChargeUsd: 0.5,
        veryfrontBilledUsd: 0.5,
        providerInputCostUsd: 0.04,
        providerOutputCostUsd: 0.06,
        providerCostUsd: model === "openai/gpt-5.2" ? 0.1 : undefined,
      },
    },
    ...overrides,
  });
}

function createFailingReport(): EvalReport {
  return createReport({
    summary: {
      records: 1,
      passed: 0,
      failed: 1,
      passRate: 0,
      metrics: [{
        name: "answer.correct",
        family: "answer",
        severity: "gate",
        passed: 0,
        failed: 1,
        skipped: 0,
        passRate: 0,
      }],
      failedExamples: [{
        exampleId: "example-1",
        records: 1,
        passed: 0,
        failed: 1,
        passRate: 0,
        flaky: false,
      }],
    },
    records: [{
      id: "eval:answers/example-1/1",
      evalId: "eval:answers",
      exampleId: "example-1",
      repetition: 1,
      input: "What is Veryfront?",
      output: "Wrong.",
      metadata: {},
      trace: { events: [], toolCalls: [] },
      usage: {},
      durationMs: 1000,
      completed: true,
      metrics: [{
        name: "answer.correct",
        family: "answer",
        severity: "gate",
        pass: false,
        explanation: "Wrong answer.",
      }],
    }],
  });
}

function createAdapters(options: {
  report?: EvalReport;
  baselineText?: string;
  exportReport?: (
    report: EvalReport,
    config?: EvalReportExportConfig,
  ) => Promise<EvalReport> | EvalReport;
} = {}) {
  const events: string[] = [];
  const writes: WriteCall[] = [];
  const targetRuns: TargetRun[] = [];
  const exportConfigs: Array<EvalReportExportConfig | undefined> = [];
  return {
    events,
    writes,
    targetRuns,
    exportConfigs,
    adapters: {
      targets: {
        runEval: (_evalItem: DiscoveredEval, runOptions: TargetRun) => {
          events.push("target");
          targetRuns.push(runOptions);
          return Promise.resolve(options.report ?? createReport({ runId: runOptions.runId }));
        },
      },
      artifacts: {
        readTextFile: (path: string) => {
          events.push(`read:${path}`);
          return Promise.resolve(options.baselineText ?? JSON.stringify(createReport()));
        },
        writeTextFileEnsuringDir: (path: string, content: string) => {
          events.push(`write:${path}`);
          writes.push({ path, content });
          return Promise.resolve();
        },
      },
      billing: {
        runWithGatewayBillingGroup: async (
          billingGroupId: string,
          operation: () => Promise<EvalReport>,
        ) => {
          events.push(`billing:start:${billingGroupId}`);
          const report = await operation();
          events.push(`billing:end:${billingGroupId}`);
          return report;
        },
      },
      exporters: {
        exportReport: async (report: EvalReport, config?: EvalReportExportConfig) => {
          events.push("export");
          exportConfigs.push(config);
          return options.exportReport ? await options.exportReport(report, config) : report;
        },
      },
      clock: {
        now: () => now,
        createSuffix: () => "abcdef12",
      },
    },
  };
}

function expectedMarkdownReport(
  report: EvalReport,
  baselineStatus: "ok" | "regressed",
  passRateDelta: number,
  newFailedExamples: string[] = [],
): string {
  const direction = passRateDelta >= 0 ? "+" : "";
  const newFailedLine = newFailedExamples.length > 0
    ? `New failed examples: ${newFailedExamples.join(", ")}\n`
    : "";
  return `# Eval report: eval:answers

Run: \`${report.runId}\`
Target: \`agent:answers\`
Result: \`1/1 passed (100%)\`

## Metrics

| Metric | Severity | Passed | Failed | Pass rate |
| --- | --- | ---: | ---: | ---: |
| \`answer.correct\` | gate | 1 | 0 | 100% |

## Usage

| Usage | Value |
| --- | ---: |
| Total tokens | 12 |
| Internal provider input cost (USD) | \`$0.04\` |
| Internal provider output cost (USD) | \`$0.06\` |
| Internal provider cost (USD) | \`$0.10\` |
| Cost credits | 3.25 |
| Billing mode | direct |

## Examples

| Example | Result | Duration | Tokens | Credits |
| --- | ---: | ---: | ---: | ---: |
| \`eval:answers/example-1/1\` | PASS | 1.000s | 12 | - |

## Baseline

Status: \`${baselineStatus}\`
Pass rate delta: \`${direction}${Math.round(passRateDelta * 100)} pp\`
${newFailedLine}
## Exports

- \`json\`: ok
`;
}

function expectedJunitXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="eval:answers" tests="1" failures="0" skipped="0">
  <testcase classname="eval:answers" name="example-1#1" time="1.000" />
</testsuite>
`;
}

describe("runEvalReport single mode", () => {
  it("runs a single eval with deterministic paths, billing before export, baseline, and artifacts", async () => {
    const evalItem = createDiscoveredEval();
    const report = createReport({
      summary: {
        ...createReport().summary,
        usage: {
          totalTokens: 12,
          billingMode: "direct",
          costCredits: 3.25,
          providerInputCostUsd: 0.04,
          providerOutputCostUsd: 0.06,
          providerCostUsd: 0.10,
          veryfrontInputChargeUsd: 0.20,
          veryfrontOutputChargeUsd: 0.30,
          veryfrontChargeUsd: 0.50,
          veryfrontBilledUsd: 0.50,
        },
      },
    });
    const baseline = createReport({
      runId: "evalrun_20260620_010203004_baseline",
      summary: {
        ...report.summary,
        passed: 0,
        failed: 1,
        passRate: 0,
        failedExamples: [{
          exampleId: "legacy-failure",
          records: 1,
          passed: 0,
          failed: 1,
          passRate: 0,
          flaky: false,
        }],
      },
    });
    const { adapters, events, targetRuns, writes, exportConfigs } = createAdapters({
      report,
      baselineText: JSON.stringify(baseline),
      exportReport: (input) => ({
        ...input,
        exports: [{ exporterId: "json", ok: true }],
      }),
    });

    const outcome = await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo/data",
      evalItem,
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: { kind: "agent-adapter" },
      selectedModel: "gpt-test",
      maxOutputTokens: 512,
      baseline: "baselines/answers.json",
      writeBaseline: "baselines/current.json",
      report: "artifacts/current.json",
      junit: "artifacts/junit.xml",
      baselinePolicy: {} satisfies EvalReportComparisonPolicy,
      exportConfig: {
        registry,
        exporterIds: ["json"],
        required: true,
        context: {
          projectReference: "project-a",
          environment: "ci",
          tags: ["suite", "smoke"],
          metadata: { owner: "eval-team" },
          redaction: { includeOutputs: true, metadataAllowlist: ["owner"] },
        },
      },
      provenance,
    }, adapters);

    assertEquals(outcome.kind, "single");
    if (outcome.kind !== "single") throw new Error("expected single outcome");
    assertEquals(outcome.exitCode, 0);
    assertEquals(outcome.summary, {
      runId: "evalrun_20260621_010203004_abcdef12",
      evalId: "eval:answers",
      target: "agent:answers",
      records: 1,
      passed: 1,
      failed: 0,
      passRate: 1,
      metrics: report.summary.metrics,
    });
    assertEquals(outcome.artifacts, {
      directory: ".veryfront/evals/20260621_010203004_abcdef12-answers",
      summary: ".veryfront/evals/20260621_010203004_abcdef12-answers/summary.json",
      results: ".veryfront/evals/20260621_010203004_abcdef12-answers/results.jsonl",
      reportMarkdown: ".veryfront/evals/20260621_010203004_abcdef12-answers/report.md",
    });
    assertEquals(outcome.baseline?.baselineRunId, baseline.runId);
    assertEquals(outcome.outputHints, {
      reportDirectory: outcome.artifacts.directory,
      reportMarkdown: outcome.artifacts.reportMarkdown,
      report: "artifacts/current.json",
      junit: "artifacts/junit.xml",
      baselineWritten: "baselines/current.json",
    });
    assertEquals(targetRuns, [{
      baseDir: "/repo/data",
      runId: "evalrun_20260621_010203004_abcdef12",
      frameworkVersion: "1.2.3",
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: { kind: "agent-adapter" },
      selectedModel: "gpt-test",
      maxOutputTokens: 512,
      metadata: {
        provenance,
        model: "gpt-test",
      },
    }]);
    assertEquals(events.slice(0, 5), [
      "billing:start:evalrun_20260621_010203004_abcdef12_gpt-test",
      "target",
      "billing:end:evalrun_20260621_010203004_abcdef12_gpt-test",
      "export",
      "read:baselines/answers.json",
    ]);
    assertEquals(exportConfigs, [{
      registry,
      exporterIds: ["json"],
      required: true,
      context: {
        projectReference: "project-a",
        environment: "ci",
        evalId: "eval:answers",
        sourcePath: "evals/answers.eval.ts",
        reportPath: "artifacts/current.json",
        tags: ["suite", "smoke"],
        metadata: { owner: "eval-team" },
        redaction: { includeOutputs: true, metadataAllowlist: ["owner"] },
      },
    }]);
    assertEquals(writes.map((write) => write.path), [
      outcome.artifacts.summary,
      outcome.artifacts.results,
      outcome.artifacts.reportMarkdown,
      "artifacts/current.json",
      "artifacts/junit.xml",
      "baselines/current.json",
    ]);
    const summaryWrite = writes[0]!;
    const resultsWrite = writes[1]!;
    const markdownWrite = writes[2]!;
    const reportWrite = writes[3]!;
    const junitWrite = writes[4]!;
    assertEquals(
      summaryWrite.content,
      JSON.stringify(
        {
          kind: "eval-summary",
          schemaVersion: 2,
          runId: report.runId,
          definitionId: "eval:answers",
          targetKind: "agent",
          target: "agent:answers",
          startedAt: "2026-06-21T01:02:03.004Z",
          endedAt: "2026-06-21T01:02:04.004Z",
          summary: report.summary,
          metadata: report.metadata,
          exports: [{ exporterId: "json", ok: true }],
          baseline: outcome.baseline,
        },
        null,
        2,
      ),
    );
    assertEquals(resultsWrite.content, `${JSON.stringify(report.records[0])}\n`);
    assertEquals(
      markdownWrite.content,
      expectedMarkdownReport(
        { ...report, exports: [{ exporterId: "json", ok: true }] },
        "ok",
        1,
      ),
    );
    assertEquals(
      reportWrite.content,
      JSON.stringify({ ...report, exports: [{ exporterId: "json", ok: true }] }, null, 2),
    );
    assertEquals(junitWrite.content, expectedJunitXml());
  });

  it("returns exit 1 for failed records and baseline regressions", async () => {
    const { adapters, writes } = createAdapters({
      report: createFailingReport(),
      baselineText: JSON.stringify(createReport()),
    });

    const outcome = await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: { kind: "agent-adapter" },
      baseline: "baselines/answers.json",
      baselinePolicy: {} satisfies EvalReportComparisonPolicy,
      exportConfig: { required: false },
      provenance,
    }, adapters);

    assertEquals(outcome.exitCode, 1);
    if (outcome.kind !== "single") throw new Error("expected single outcome");
    assertEquals(outcome.report.summary.failed, 1);
    assertEquals(outcome.baseline?.regressed, true);

    const markdown = writes.find((write) => write.path.endsWith("report.md"))?.content ?? "";
    assertStringIncludes(
      markdown,
      "Status: `regressed`",
      "a regressed baseline must be reported as regressed in report.md",
    );
    assertStringIncludes(
      markdown,
      "New failed examples: example-1",
      "newly failing examples must be listed in report.md",
    );
    assertStringIncludes(
      markdown,
      "| `eval:answers/example-1/1` | FAIL |",
      "a record with a failing gate metric must render as FAIL in the examples table",
    );
  });

  it("lists each failed judge metric with its explanation in report.md and summary.json", async () => {
    const base = createReport();
    const judged = (
      id: string,
      results: NonNullable<EvalReport["records"][number]["metrics"]>,
    ): EvalReport["records"][number] => ({
      ...base.records[0]!,
      id: `eval:answers/${id}/1`,
      exampleId: id,
      metrics: results,
    });
    const hostile = "Line one | cell <img src=x onerror=alert(1)>\n\n# Heading\r\n" +
      "[link](javascript:alert(1)) `code` *bold* _em_ ~~gone~~ back\\slash &amp;";
    const report = createReport({
      records: [
        judged("example-1", [{
          name: "judge.rubric",
          family: "judge",
          severity: "soft",
          score: 0.5,
          pass: false,
          label: "LLM as a judge",
          explanation: "The email misstates the shared agents chat change.",
        }]),
        judged("example-2", [{
          name: "judge.rubric",
          family: "judge",
          severity: "gate",
          score: 1,
          pass: true,
          label: "LLM as a judge",
          explanation: "Passing verdicts stay out of the failed list.",
        }]),
        judged("example-3", [{
          name: "judge.rubric",
          family: "judge",
          severity: "gate",
          score: 0.1,
          pass: false,
          label: "LLM as a judge",
          explanation: hostile,
        }]),
        judged("example-4", [{
          name: "judge.rubric",
          family: "judge",
          severity: "soft",
          pass: false,
          explanation: "x".repeat(2000),
        }]),
      ],
    });
    const { adapters, writes } = createAdapters({ report });

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
    }, adapters);

    const markdown = writes.find((write) => write.path.endsWith("report.md"))?.content ?? "";
    const section = markdown.slice(markdown.indexOf("## Failed judge metrics"));
    const rows = section.split("\n").filter((line) => line.startsWith("| `"));
    assertEquals(rows.slice(0, 2), [
      "| `eval:answers/example-1/1` | LLM as a judge (`judge.rubric`) | soft | failed | 0.50 | The email misstates the shared agents chat change. |",
      "| `eval:answers/example-3/1` | LLM as a judge (`judge.rubric`) | gate | failed | 0.10 | Line one \\| cell &lt;img src=x onerror=alert(1)&gt; # Heading \\[link\\](javascript:alert(1)) \\`code\\` \\*bold\\* \\_em\\_ \\~\\~gone\\~\\~ back\\\\slash &amp;amp; |",
    ]);
    assertEquals(rows.length, 3, "a passing judge metric must not be listed as failed");
    assertEquals(
      rows[2],
      `| \`eval:answers/example-4/1\` | \`judge.rubric\` | soft | failed | - | ${
        "x".repeat(499)
      }… |`,
      "a long explanation must be cut to a bounded length",
    );
    for (const row of rows) {
      assertEquals(
        row.split(/(?<!\\)\|/).length,
        8,
        "an explanation must not add or remove table cells",
      );
    }

    const summary = JSON.parse(
      writes.find((write) => write.path.endsWith("summary.json"))?.content ?? "null",
    );
    assertEquals(summary.summary, report.summary, "existing summary fields must be unchanged");
    assertEquals(summary.judgeFailures.length, 3);
    assertEquals(summary.judgeFailures[0], {
      recordId: "eval:answers/example-1/1",
      exampleId: "example-1",
      repetition: 1,
      name: "judge.rubric",
      severity: "soft",
      status: "failed",
      score: 0.5,
      label: "LLM as a judge",
      explanation: "The email misstates the shared agents chat change.",
    });
    assertEquals(summary.judgeFailures[1].explanation, hostile);
  });

  it("omits the failed judge section and summary field when every judge metric passed", async () => {
    const base = createReport();
    const report = createReport({
      records: [{
        ...base.records[0]!,
        metrics: [{
          name: "judge.rubric",
          family: "judge",
          severity: "gate",
          score: 1,
          pass: true,
          label: "LLM as a judge",
          explanation: "Good.",
        }, {
          name: "judge.rubric",
          family: "judge",
          severity: "soft",
          skipped: true,
          pass: false,
        }],
      }],
    });
    const { adapters, writes } = createAdapters({ report });

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
    }, adapters);

    const markdown = writes.find((write) => write.path.endsWith("report.md"))?.content ?? "";
    assertEquals(markdown.includes("Failed judge metrics"), false);
    const summary = JSON.parse(
      writes.find((write) => write.path.endsWith("summary.json"))?.content ?? "null",
    );
    assertEquals("judgeFailures" in summary, false);
  });

  it("renders expected terminal errors as passing Markdown and JUnit cases", async () => {
    const report = createReport({
      records: [{
        ...createReport().records[0]!,
        expectedOutcome: "error",
        outcome: "error",
        completed: false,
        error: "Invalid reference",
        metrics: [],
      }],
    });
    const { adapters, writes } = createAdapters({ report });
    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
      junit: "artifacts/expected.xml",
    }, adapters);
    const junit = writes.find((write) => write.path === "artifacts/expected.xml")?.content ?? "";
    assertEquals(junit.includes("<failure"), false);
    const markdown = writes.find((write) => write.path.endsWith("report.md"))?.content ?? "";
    assertStringIncludes(markdown, "| PASS |");
  });

  it("emits record execution errors as JUnit testcase failures", async () => {
    const failedReport = createReport({
      summary: {
        ...createReport().summary,
        passed: 0,
        failed: 1,
        passRate: 0,
      },
      records: [{
        ...createReport().records[0]!,
        completed: false,
        error: "adapter contract failed",
        metrics: [],
      }],
    });
    const { adapters, writes } = createAdapters({ report: failedReport });

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
      junit: "artifacts/error.xml",
    }, adapters);

    const junit = writes.find((write) => write.path === "artifacts/error.xml")?.content ?? "";
    assertStringIncludes(junit, '<failure message="record.error failed">');
    assertStringIncludes(junit, "adapter contract failed");
  });

  it("emits one JUnit failure per failed check for a completed target", async () => {
    const report = await runEval(
      evalAgent({
        id: "eval:failed-check",
        target: "agent:answers",
        dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
        check(ctx) {
          ctx.expect.outputContains("Paris").gate();
        },
      }),
      { adapters: { agent: async () => ({ text: "Wrong answer." }) } },
    );
    const { adapters, writes } = createAdapters({ report });

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
      junit: "artifacts/failed-check.xml",
    }, adapters);

    const junit = writes.find((write) => write.path === "artifacts/failed-check.xml")?.content ??
      "";
    assertEquals(junit.match(/<failure /g)?.length, 1);
    assertStringIncludes(junit, '<failure message="expect.outputContains failed">');
    assertEquals(junit.includes("record.error"), false);
  });

  it("emits blocking metric failures as JUnit testcase failures", async () => {
    const failingReport = createFailingReport();
    const firstRecord = failingReport.records[0]!;
    const metricFailureReport: EvalReport = {
      ...failingReport,
      summary: {
        ...failingReport.summary,
        records: 2,
        failed: 2,
      },
      records: [
        firstRecord,
        {
          ...firstRecord,
          id: "eval:answers/example-2/1",
          exampleId: "example-2",
          metrics: [{
            name: "answer.correct",
            family: "answer",
            severity: "gate",
            pass: false,
            evidence: { expected: "A framework." },
          }],
        },
      ],
    };
    const { adapters, writes } = createAdapters({ report: metricFailureReport });

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
      junit: "artifacts/metrics.xml",
    }, adapters);

    const junit = writes.find((write) => write.path === "artifacts/metrics.xml")?.content ?? "";
    assertEquals(
      junit,
      `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="eval:answers" tests="2" failures="2" skipped="0">
  <testcase classname="eval:answers" name="example-1#1" time="1.000">
    <failure message="answer.correct failed">Wrong answer.</failure>
  </testcase>
  <testcase classname="eval:answers" name="example-2#1" time="1.000">
    <failure message="answer.correct failed">{&quot;expected&quot;:&quot;A framework.&quot;}</failure>
  </testcase>
</testsuite>
`,
      "gate-metric failures must render as JUnit <failure> children carrying the explanation or the evidence",
    );
  });

  it("carries the label and reason of a failed built-in check into every report", async () => {
    const report = await runEval(
      evalAgent({
        id: "eval:total",
        target: "agent:answers",
        dataset: datasets.inline([{ id: "q1", input: "What is the total?" }]),
        metrics: [
          metrics.answer.contains({ text: "15.21" }).gate(),
          metrics.answer.contains({ text: "16" }).gate(),
          metrics.answer.regex({ pattern: "a|b" }).soft(),
          metrics.ops.latency({ maxMs: 1 }).budget(),
        ],
        check(ctx) {
          ctx.expect.outputContains("15.21").gate();
        },
      }),
      { adapters: { agent: async () => ({ text: "The total is 16.", durationMs: 5 }) } },
    );
    const { adapters, writes } = createAdapters({ report });

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: {},
      junit: "artifacts/total.xml",
    }, adapters);
    const written = (suffix: string) =>
      writes.find((write) => write.path.endsWith(suffix))?.content ?? "";

    const summary = JSON.parse(written("summary.json"));
    assertEquals(
      summary.summary.gateFailures
        .filter((failure: { name: string }) => failure.name !== "record.error")
        .map((failure: { name: string; label?: string; explanation?: string }) => [
          failure.name,
          failure.label,
          failure.explanation,
        ]),
      [
        ["answer.contains", 'Answer contains "15.21"', 'Expected "15.21" in the answer.'],
        ["ops.latency", "Latency within 1ms", "Expected at most 1 ms, but the run took 5 ms."],
        ["expect.outputContains", undefined, 'Expected "15.21" in the answer.'],
      ],
    );

    const junit = written("total.xml");
    assertStringIncludes(
      junit,
      '<failure message="answer.contains failed">Answer contains &quot;15.21&quot;: Expected &quot;15.21&quot; in the answer.</failure>',
    );
    assertStringIncludes(
      junit,
      '<failure message="expect.outputContains failed">Expected &quot;15.21&quot; in the answer.</failure>',
    );

    const markdown = written("report.md");
    const section = markdown.slice(markdown.indexOf("## Failed checks"));
    assertEquals(section.split("\n").filter((line) => line.startsWith("| `")), [
      '| `q1:1` | Answer contains "15.21" (`answer.contains`) | gate | failed | 0.00 | Expected "15.21" in the answer. |',
      "| `q1:1` | Latency within 1ms (`ops.latency`) | budget | failed | 0.00 | Expected at most 1 ms, but the run took 5 ms. |",
      '| `q1:1` | `expect.outputContains` | gate | failed | 0.00 | Expected "15.21" in the answer. |',
    ]);
  });

  it("returns exit 1 when a passing report regresses against a stronger baseline", async () => {
    const current = createReport({
      summary: {
        ...createReport().summary,
        usage: { totalTokens: 12 },
      },
    });
    const strongerBaseline = createReport({
      runId: "evalrun_20260620_010203004_baseline",
      summary: {
        ...createReport().summary,
        usage: { totalTokens: 1 },
      },
    });
    const { adapters } = createAdapters({
      report: current,
      baselineText: JSON.stringify(strongerBaseline),
    });

    const outcome = await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: { kind: "agent-adapter" },
      baseline: "baselines/answers.json",
      baselinePolicy: { usageIncreaseThreshold: 0.5 },
      exportConfig: { required: false },
      provenance,
    }, adapters);

    if (outcome.kind !== "single") throw new Error("expected single outcome");
    assertEquals(outcome.report.summary.failed, 0);
    assertEquals(outcome.baseline?.regressed, true);
    assertEquals(outcome.exitCode, 1);
  });

  it("preserves caller-resolved export context when merging module defaults", async () => {
    const { adapters, exportConfigs } = createAdapters();

    await runEvalReport({
      kind: "single",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo",
      evalItem: createDiscoveredEval(),
      targetKind: "agent",
      target: "agent:answers",
      targetAdapter: { kind: "agent-adapter" },
      exportConfig: {
        exporterIds: ["json"],
        context: {
          evalId: "caller-eval-id",
          sourcePath: "already/relative.eval.ts",
          reportPath: "already/report.json",
          projectReference: "project-a",
        },
      },
      provenance,
    }, adapters);

    assertEquals(exportConfigs, [{
      exporterIds: ["json"],
      context: {
        evalId: "caller-eval-id",
        sourcePath: "already/relative.eval.ts",
        reportPath: "already/report.json",
        projectReference: "project-a",
      },
    }]);
  });

  it("gates only required export failures after local artifacts are written", async () => {
    const exportFailed = (report: EvalReport) => ({
      ...report,
      exports: [{ exporterId: "json", ok: false as const, error: "boom" }],
    });
    const bestEffort = createAdapters({ exportReport: exportFailed });
    const required = createAdapters({ exportReport: exportFailed });
    const baseInput = {
      kind: "single" as const,
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo",
      evalItem: createDiscoveredEval(),
      targetKind: "agent" as const,
      target: "agent:answers",
      targetAdapter: { kind: "agent-adapter" },
      baselinePolicy: {} satisfies EvalReportComparisonPolicy,
      provenance,
    };

    const bestEffortOutcome = await runEvalReport({
      ...baseInput,
      exportConfig: { required: false },
    }, bestEffort.adapters);
    const requiredOutcome = await runEvalReport({
      ...baseInput,
      exportConfig: { required: true },
    }, required.adapters);

    assertEquals(bestEffortOutcome.exitCode, 0);
    assertEquals(requiredOutcome.exitCode, 1);
    assertEquals(bestEffort.exportConfigs, [{
      required: false,
      context: {
        evalId: "eval:answers",
        sourcePath: "evals/answers.eval.ts",
        reportPath: ".veryfront/evals/20260621_010203004_abcdef12-answers/summary.json",
      },
    }]);
    assertEquals(required.exportConfigs, [{
      required: true,
      context: {
        evalId: "eval:answers",
        sourcePath: "evals/answers.eval.ts",
        reportPath: ".veryfront/evals/20260621_010203004_abcdef12-answers/summary.json",
      },
    }]);
    assertEquals(bestEffort.writes.length, 3);
    assertEquals(required.writes.length, 3);
    assertEquals(required.events.includes("export"), true);
  });
});

describe("runEvalReport suite mode", () => {
  it("runs evals sorted by id and file path with sequential child ids, artifacts, and output events", async () => {
    const beta = createSuiteEval(
      "eval:beta",
      "/repo/evals/beta.eval.ts",
      "eval:beta",
      "Beta",
      "dataset",
    );
    const alphaB = createSuiteEval(
      "eval:alpha",
      "/repo/evals/z-alpha.eval.ts",
      "agent:missing",
      "Alpha missing",
    );
    const alphaA = createSuiteEval(
      "eval:alpha",
      "/repo/evals/a-alpha.eval.ts",
      "agent:alpha",
      "Alpha",
    );
    const gamma = createSuiteEval("eval:gamma", "/external/gamma.eval.ts", "agent:gamma", "Gamma");
    alphaA.definition.tags = ["alpha-default"];
    alphaA.definition.metadata = { team: "evals" };
    beta.definition.tags = ["beta-default"];
    beta.definition.metadata = { priority: "high" };
    const events: string[] = [];
    const writes: WriteCall[] = [];
    const targetRuns: TargetRun[] = [];
    const exportConfigs: Array<EvalReportExportConfig | undefined> = [];
    const betaFailure = createFailingReport();
    const reportById = new Map([
      ["eval:alpha", createReport({ definitionId: "eval:alpha", target: "agent:alpha" })],
      [
        "eval:beta",
        {
          ...betaFailure,
          definitionId: "eval:beta",
          targetKind: "dataset" as const,
          target: "eval:beta",
        },
      ],
      [
        "eval:gamma",
        createReport({
          definitionId: "eval:gamma",
          target: "agent:gamma",
          records: [],
          summary: {
            records: 0,
            passed: 0,
            failed: 0,
            passRate: 1,
            metrics: [],
            failedExamples: [],
          },
        }),
      ],
    ]);

    const outcome = await runEvalReport({
      kind: "suite",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo/data",
      reportDir: "suite",
      junit: "suite/junit.xml",
      evalItems: [beta, alphaB, gamma, alphaA],
      exportConfig: {
        registry,
        exporterIds: ["json"],
        required: true,
        context: {
          projectReference: "project-a",
        },
      },
      provenance,
    }, {
      targets: {
        resolveTarget: (evalItem: DiscoveredEval) => {
          events.push(`resolve:${evalItem.name}`);
          if (evalItem.name === "Alpha missing") {
            throw new Error('Agent "missing" was not found.');
          }
          return {
            targetKind: evalItem.definition.targetKind,
            target: evalItem.definition.target,
            targetAdapter: { id: evalItem.definition.target },
          };
        },
        runEval: (evalItem: DiscoveredEval, runOptions: TargetRun) => {
          events.push(`target:${evalItem.name}`);
          targetRuns.push(runOptions);
          const report = reportById.get(evalItem.id);
          if (!report) throw new Error(`missing report for ${evalItem.id}`);
          return Promise.resolve({
            ...report,
            runId: runOptions.runId,
            targetKind: runOptions.targetKind,
            target: runOptions.target,
            records: report.records.map((record) => ({ ...record, evalId: evalItem.id })),
          });
        },
      },
      artifacts: {
        readTextFile: (path: string) => {
          events.push(`read:${path}`);
          return Promise.resolve("");
        },
        writeTextFileEnsuringDir: (path: string, content: string) => {
          events.push(`write:${path}`);
          writes.push({ path, content });
          return Promise.resolve();
        },
      },
      billing: {
        runWithGatewayBillingGroup: async (
          billingGroupId: string,
          operation: () => Promise<EvalReport>,
        ) => {
          events.push(`billing:start:${billingGroupId}`);
          const report = await operation();
          events.push(`billing:end:${billingGroupId}`);
          return report;
        },
      },
      exporters: {
        exportReport: (report: EvalReport, config?: EvalReportExportConfig) => {
          events.push(`export:${report.definitionId}`);
          exportConfigs.push(config);
          if (report.definitionId === "eval:gamma") {
            return Promise.resolve({
              ...report,
              exports: [{ exporterId: "json", ok: false, error: "export unavailable" }],
            });
          }
          return Promise.resolve({
            ...report,
            exports: [{ exporterId: "json", ok: true }],
          });
        },
      },
      clock: {
        now: () => now,
        createSuffix: () => "abcdef12",
      },
    });

    assertEquals(outcome.kind, "suite");
    if (outcome.kind !== "suite") throw new Error("expected suite outcome");
    assertEquals(outcome.exitCode, 1);
    assertEquals(outcome.artifacts, {
      directory: "suite",
      summary: "suite/summary.json",
      results: "suite/results.jsonl",
      reportMarkdown: "suite/report.md",
    });
    assertEquals(outcome.outputHints, {
      reportDirectory: "suite",
      reportMarkdown: "suite/report.md",
      junit: "suite/junit.xml",
      children: outcome.outputHints.children,
    });
    assertEquals(outcome.outputHints.children, [
      {
        kind: "report",
        evalId: "eval:alpha",
        name: "Alpha",
        reportDirectory: "suite/001-alpha",
        report: {
          ...reportById.get("eval:alpha")!,
          runId: "evalrun_20260621_010203004_abcdef12_001",
          targetKind: "agent",
          target: "agent:alpha",
          records: reportById.get("eval:alpha")!.records.map((record) => ({
            ...record,
            evalId: "eval:alpha",
          })),
          exports: [{ exporterId: "json", ok: true }],
        },
      },
      {
        kind: "error",
        evalId: "eval:alpha",
        error: 'Agent "missing" was not found.',
      },
      {
        kind: "report",
        evalId: "eval:beta",
        name: "Beta",
        reportDirectory: "suite/003-beta",
        report: {
          ...reportById.get("eval:beta")!,
          runId: "evalrun_20260621_010203004_abcdef12_003",
          targetKind: "dataset",
          target: "eval:beta",
          records: reportById.get("eval:beta")!.records.map((record) => ({
            ...record,
            evalId: "eval:beta",
          })),
          exports: [{ exporterId: "json", ok: true }],
        },
      },
      {
        kind: "report",
        evalId: "eval:gamma",
        name: "Gamma",
        reportDirectory: "suite/004-gamma",
        report: {
          ...reportById.get("eval:gamma")!,
          runId: "evalrun_20260621_010203004_abcdef12_004",
          targetKind: "agent",
          target: "agent:gamma",
          records: [],
          exports: [{ exporterId: "json", ok: false, error: "export unavailable" }],
        },
      },
    ]);
    assertEquals(outcome.suite, {
      kind: "eval-suite-summary",
      runId: "evalrun_20260621_010203004_abcdef12",
      startedAt: "2026-06-21T01:02:03.004Z",
      endedAt: "2026-06-21T01:02:03.004Z",
      total: 4,
      passed: 1,
      failed: 3,
      results: [
        {
          id: "eval:alpha",
          name: "Alpha",
          targetKind: "agent",
          target: "agent:alpha",
          status: "passed",
          artifacts: {
            directory: "suite/001-alpha",
            summary: "suite/001-alpha/summary.json",
            results: "suite/001-alpha/results.jsonl",
            reportMarkdown: "suite/001-alpha/report.md",
          },
          summary: {
            runId: "evalrun_20260621_010203004_abcdef12_001",
            evalId: "eval:alpha",
            target: "agent:alpha",
            records: 1,
            passed: 1,
            failed: 0,
            passRate: 1,
            metrics: createReport().summary.metrics,
          },
        },
        {
          id: "eval:alpha",
          name: "Alpha missing",
          targetKind: "agent",
          target: "agent:missing",
          status: "error",
          artifacts: {
            directory: "suite/002-alpha",
            summary: "suite/002-alpha/summary.json",
            results: "suite/002-alpha/results.jsonl",
            reportMarkdown: "suite/002-alpha/report.md",
          },
          error: 'Agent "missing" was not found.',
        },
        {
          id: "eval:beta",
          name: "Beta",
          targetKind: "dataset",
          target: "eval:beta",
          status: "failed",
          artifacts: {
            directory: "suite/003-beta",
            summary: "suite/003-beta/summary.json",
            results: "suite/003-beta/results.jsonl",
            reportMarkdown: "suite/003-beta/report.md",
          },
          summary: {
            runId: "evalrun_20260621_010203004_abcdef12_003",
            evalId: "eval:beta",
            target: "eval:beta",
            records: 1,
            passed: 0,
            failed: 1,
            passRate: 0,
            metrics: createFailingReport().summary.metrics,
          },
        },
        {
          id: "eval:gamma",
          name: "Gamma",
          targetKind: "agent",
          target: "agent:gamma",
          status: "failed",
          artifacts: {
            directory: "suite/004-gamma",
            summary: "suite/004-gamma/summary.json",
            results: "suite/004-gamma/results.jsonl",
            reportMarkdown: "suite/004-gamma/report.md",
          },
          summary: {
            runId: "evalrun_20260621_010203004_abcdef12_004",
            evalId: "eval:gamma",
            target: "agent:gamma",
            records: 0,
            passed: 0,
            failed: 0,
            passRate: 1,
            metrics: [],
          },
        },
      ],
    });
    const persistedSummary = JSON.parse(
      writes.find((write) => write.path === "suite/summary.json")?.content ?? "null",
    );
    const persistedResults = (writes.find((write) => write.path === "suite/results.jsonl")
      ?.content ?? "")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const expectedStructuredTargets = [
      { id: "eval:alpha", targetKind: "agent", status: "passed" },
      { id: "eval:alpha", targetKind: "agent", status: "error" },
      { id: "eval:beta", targetKind: "dataset", status: "failed" },
      { id: "eval:gamma", targetKind: "agent", status: "failed" },
    ];
    assertEquals(
      persistedSummary.results.map(
        (result: { id: string; targetKind: string; status: string }) => ({
          id: result.id,
          targetKind: result.targetKind,
          status: result.status,
        }),
      ),
      expectedStructuredTargets,
    );
    assertEquals(
      persistedResults.map((result: { id: string; targetKind: string; status: string }) => ({
        id: result.id,
        targetKind: result.targetKind,
        status: result.status,
      })),
      expectedStructuredTargets,
    );
    assertEquals(targetRuns.map((run) => run.runId), [
      "evalrun_20260621_010203004_abcdef12_001",
      "evalrun_20260621_010203004_abcdef12_003",
      "evalrun_20260621_010203004_abcdef12_004",
    ]);
    assertEquals(targetRuns.map((run) => run.metadata), [
      { provenance },
      { provenance },
      { provenance },
    ]);
    assertEquals(events, [
      "resolve:Alpha",
      "billing:start:evalrun_20260621_010203004_abcdef12_001",
      "target:Alpha",
      "billing:end:evalrun_20260621_010203004_abcdef12_001",
      "export:eval:alpha",
      "write:suite/001-alpha/summary.json",
      "write:suite/001-alpha/results.jsonl",
      "write:suite/001-alpha/report.md",
      "resolve:Alpha missing",
      "resolve:Beta",
      "billing:start:evalrun_20260621_010203004_abcdef12_003",
      "target:Beta",
      "billing:end:evalrun_20260621_010203004_abcdef12_003",
      "export:eval:beta",
      "write:suite/003-beta/summary.json",
      "write:suite/003-beta/results.jsonl",
      "write:suite/003-beta/report.md",
      "resolve:Gamma",
      "billing:start:evalrun_20260621_010203004_abcdef12_004",
      "target:Gamma",
      "billing:end:evalrun_20260621_010203004_abcdef12_004",
      "export:eval:gamma",
      "write:suite/004-gamma/summary.json",
      "write:suite/004-gamma/results.jsonl",
      "write:suite/004-gamma/report.md",
      "write:suite/summary.json",
      "write:suite/results.jsonl",
      "write:suite/report.md",
      "write:suite/junit.xml",
    ]);
    assertEquals(exportConfigs.map((config) => config?.context), [
      {
        evalId: "eval:alpha",
        sourcePath: "evals/a-alpha.eval.ts",
        reportPath: "suite/001-alpha/summary.json",
        tags: ["alpha-default"],
        metadata: { team: "evals" },
        projectReference: "project-a",
      },
      {
        evalId: "eval:beta",
        sourcePath: "evals/beta.eval.ts",
        reportPath: "suite/003-beta/summary.json",
        tags: ["beta-default"],
        metadata: { priority: "high" },
        projectReference: "project-a",
      },
      {
        evalId: "eval:gamma",
        sourcePath: "/external/gamma.eval.ts",
        reportPath: "suite/004-gamma/summary.json",
        projectReference: "project-a",
      },
    ]);
    assertEquals(
      writes.find((write) => write.path === "suite/004-gamma/results.jsonl")?.content,
      "",
    );
    assertEquals(
      writes.find((write) => write.path === "suite/results.jsonl")?.content,
      `${outcome.suite.results.map((result) => JSON.stringify(result)).join("\n")}\n`,
    );
    assertEquals(
      writes.find((write) => write.path === "suite/report.md")?.content,
      `# Eval suite report

Run: \`evalrun_20260621_010203004_abcdef12\`
Result: \`1/4 passed\`

| Eval | Status | Records | Error |
| --- | --- | --- | --- |
| eval:alpha | passed | 1/1 |  |
| eval:alpha | error | n/a | Agent "missing" was not found. |
| eval:beta | failed | 0/1 |  |
| eval:gamma | failed | 0/0 |  |
`,
    );
    assertEquals(
      writes.find((write) => write.path === "suite/junit.xml")?.content,
      `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="4" failures="3" skipped="0">
  <testsuite name="veryfront eval suite" tests="4" failures="3" skipped="0">
    <testcase classname="eval" name="eval:alpha" />
    <testcase classname="eval" name="eval:alpha">
      <failure message="Agent &quot;missing&quot; was not found.">Agent &quot;missing&quot; was not found.</failure>
    </testcase>
    <testcase classname="eval" name="eval:beta">
      <failure message="1 record(s) failed">1 record(s) failed</failure>
    </testcase>
    <testcase classname="eval" name="eval:gamma">
      <failure message="A required eval export failed.">A required eval export failed.</failure>
    </testcase>
  </testsuite>
</testsuites>
`,
    );
  });

  it("stops the suite at the first model access denial", async () => {
    const first = createSuiteEval("eval:first", "/repo/evals/first.eval.ts", "agent:first");
    const second = createSuiteEval("eval:second", "/repo/evals/second.eval.ts", "agent:second");
    const { adapters, events } = createAdapters();
    const targetRuns: string[] = [];

    const error = await assertRejects(() =>
      runEvalReport({
        kind: "suite",
        projectDir: "/repo",
        frameworkVersion: "1.2.3",
        reportDir: "suite-denied",
        evalItems: [first, second],
        provenance,
      }, {
        ...adapters,
        targets: {
          resolveTarget: (evalItem: DiscoveredEval) => ({
            targetKind: evalItem.definition.targetKind,
            target: evalItem.definition.target,
            targetAdapter: undefined,
          }),
          runEval: (evalItem: DiscoveredEval) => {
            targetRuns.push(evalItem.id);
            return Promise.reject(
              createEvalModelAccessDeniedError(
                evalItem.id,
                {
                  kind: "billing",
                  code: "INSUFFICIENT_CREDITS",
                  message: "Insufficient AI credits",
                },
                undefined,
              ),
            );
          },
        },
      })
    );

    assertEquals((error as { slug?: string }).slug, "eval-model-access-denied");
    assertEquals(targetRuns, ["eval:first"]);
    assertEquals(events.some((event) => event.startsWith("write:")), false);
  });

  it("writes an empty suite JSONL file without a trailing newline", async () => {
    const writes: WriteCall[] = [];

    const outcome = await runEvalReport({
      kind: "suite",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      reportDir: "empty-suite",
      evalItems: [],
      provenance,
    }, {
      ...createAdapters().adapters,
      artifacts: {
        readTextFile: () => Promise.resolve(""),
        writeTextFileEnsuringDir: (path: string, content: string) => {
          writes.push({ path, content });
          return Promise.resolve();
        },
      },
    });

    assertEquals(outcome.exitCode, 0);
    if (outcome.kind !== "suite") throw new Error("expected suite outcome");
    assertEquals(outcome.suite.total, 0);
    assertEquals(writes.find((write) => write.path === "empty-suite/results.jsonl")?.content, "");
  });

  it("defaults the suite report directory to the parent run id without a label suffix", async () => {
    const outcome = await runEvalReport({
      kind: "suite",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItems: [],
      provenance,
    }, {
      ...createAdapters().adapters,
      artifacts: {
        readTextFile: () => Promise.resolve(""),
        writeTextFileEnsuringDir: () => Promise.resolve(),
      },
      clock: {
        now: () => now,
        createSuffix: () => "abcdef12",
      },
    });

    assertEquals(outcome.artifacts, {
      directory: ".veryfront/evals/20260621_010203004_abcdef12",
      summary: ".veryfront/evals/20260621_010203004_abcdef12/summary.json",
      results: ".veryfront/evals/20260621_010203004_abcdef12/results.jsonl",
      reportMarkdown: ".veryfront/evals/20260621_010203004_abcdef12/report.md",
    });
  });

  it("preserves caller-resolved child export context fields", async () => {
    const evalItem = createSuiteEval(
      "eval:context",
      "/repo/evals/context.eval.ts",
      "agent:context",
      "Context",
    );
    evalItem.definition.tags = ["default-tag"];
    evalItem.definition.metadata = { owner: "definition-owner" };
    const { adapters, exportConfigs } = createAdapters({
      report: createReport({ definitionId: "eval:context", target: "agent:context" }),
    });

    await runEvalReport({
      kind: "suite",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      reportDir: "suite-context",
      evalItems: [evalItem],
      exportConfig: {
        registry,
        exporterIds: ["json"],
        required: false,
        context: {
          evalId: "caller-eval",
          sourcePath: "caller/source.eval.ts",
          reportPath: "caller/report.json",
          tags: ["caller-tag"],
          metadata: { owner: "caller-owner" },
        },
      },
      provenance,
    }, {
      ...adapters,
      targets: {
        ...adapters.targets,
        resolveTarget: () => ({
          targetKind: "agent",
          target: "agent:context",
          targetAdapter: {},
        }),
      },
    });

    assertEquals(exportConfigs, [{
      registry,
      exporterIds: ["json"],
      required: false,
      context: {
        evalId: "caller-eval",
        sourcePath: "caller/source.eval.ts",
        reportPath: "caller/report.json",
        tags: ["caller-tag"],
        metadata: { owner: "caller-owner" },
      },
    }]);
  });
});

describe("runEvalReport model comparison mode", () => {
  it("runs unique baseline-first models with sanitized artifacts, comparison writes, and ordered output hints", async () => {
    const evalItem = createDiscoveredEval();
    const events: string[] = [];
    const writes: WriteCall[] = [];
    const targetRuns: TargetRun[] = [];
    const exportConfigs: Array<EvalReportExportConfig | undefined> = [];
    const targetAdapters: Array<{ model: string; adapter: unknown }> = [];
    const policy: Omit<EvalModelComparisonOptions, "baselineModel"> = {
      minTokenImprovementPct: 0.1,
    };

    const outcome = await runEvalReport({
      kind: "model-comparison",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      datasetBase: "/repo/data",
      evalItem,
      baselineModel: " openai/gpt-5.2 ",
      candidateModels: [
        "moonshotai/kimi-k2.6",
        "openai/gpt-5.2",
        "anthropic/claude opus 4.6",
        "moonshotai/kimi-k2.6",
        " ",
      ],
      target: "agent:answers",
      comparisonPolicy: policy,
      report: "artifacts/comparison.json",
      exportConfig: {
        registry,
        exporterIds: ["json"],
        required: true,
        context: {
          projectReference: "project-a",
          tags: ["caller-tag"],
          metadata: { owner: "caller-owner" },
        },
      },
      provenance,
    }, {
      targets: {
        createModelTargetAdapter: (model: string) => {
          const adapter = { kind: "agent-adapter", model };
          targetAdapters.push({ model, adapter });
          events.push(`adapter:${model}`);
          return adapter;
        },
        runEval: (_evalItem: DiscoveredEval, runOptions: TargetRun) => {
          events.push(`target:${runOptions.selectedModel}`);
          targetRuns.push(runOptions);
          return Promise.resolve(createModelReport(
            runOptions.selectedModel!,
            runOptions.runId,
          ));
        },
      },
      artifacts: {
        readTextFile: () => Promise.resolve(""),
        writeTextFileEnsuringDir: (path: string, content: string) => {
          events.push(`write:${path}`);
          writes.push({ path, content });
          return Promise.resolve();
        },
      },
      billing: {
        runWithGatewayBillingGroup: async (
          billingGroupId: string,
          operation: () => Promise<EvalReport>,
        ) => {
          events.push(`billing:start:${billingGroupId}`);
          const report = await operation();
          events.push(`billing:end:${billingGroupId}`);
          return report;
        },
      },
      exporters: {
        exportReport: (report: EvalReport, config?: EvalReportExportConfig) => {
          events.push(`export:${report.metadata?.model}`);
          exportConfigs.push(config);
          return Promise.resolve({
            ...report,
            exports: [{ exporterId: "json", ok: true }],
          });
        },
      },
      clock: {
        now: () => now,
        createSuffix: () => "abcdef12",
      },
    });

    assertEquals(outcome.kind, "model-comparison");
    if (outcome.kind !== "model-comparison") throw new Error("expected model comparison outcome");
    assertEquals(outcome.exitCode, 0);
    assertEquals(targetAdapters.map((entry) => entry.model), [
      "openai/gpt-5.2",
      "moonshotai/kimi-k2.6",
      "anthropic/claude opus 4.6",
    ]);
    assertEquals(
      targetRuns.map((run) => ({
        runId: run.runId,
        targetKind: run.targetKind,
        target: run.target,
        selectedModel: run.selectedModel,
        targetAdapter: run.targetAdapter,
        metadata: run.metadata,
      })),
      [
        {
          runId: "evalrun_20260621_010203004_abcdef12_openai__gpt-5.2",
          targetKind: "agent",
          target: "agent:answers",
          selectedModel: "openai/gpt-5.2",
          targetAdapter: targetAdapters[0]!.adapter,
          metadata: { provenance, model: "openai/gpt-5.2" },
        },
        {
          runId: "evalrun_20260621_010203004_abcdef12_moonshotai__kimi-k2.6",
          targetKind: "agent",
          target: "agent:answers",
          selectedModel: "moonshotai/kimi-k2.6",
          targetAdapter: targetAdapters[1]!.adapter,
          metadata: { provenance, model: "moonshotai/kimi-k2.6" },
        },
        {
          runId: "evalrun_20260621_010203004_abcdef12_anthropic__claude__opus__4.6",
          targetKind: "agent",
          target: "agent:answers",
          selectedModel: "anthropic/claude opus 4.6",
          targetAdapter: targetAdapters[2]!.adapter,
          metadata: { provenance, model: "anthropic/claude opus 4.6" },
        },
      ],
    );
    assertEquals(outcome.artifacts, {
      directory: ".veryfront/evals/20260621_010203004_abcdef12-answers",
      comparisonJson: ".veryfront/evals/20260621_010203004_abcdef12-answers/comparison.json",
      comparisonMarkdown: ".veryfront/evals/20260621_010203004_abcdef12-answers/comparison.md",
      models: {
        "openai/gpt-5.2": {
          directory: ".veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2",
          summary:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/summary.json",
          results:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/results.jsonl",
          reportMarkdown:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/report.md",
          junit:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/junit.xml",
        },
        "moonshotai/kimi-k2.6": {
          directory:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6",
          summary:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/summary.json",
          results:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/results.jsonl",
          reportMarkdown:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/report.md",
          junit:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/junit.xml",
        },
        "anthropic/claude opus 4.6": {
          directory:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6",
          summary:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/summary.json",
          results:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/results.jsonl",
          reportMarkdown:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/report.md",
          junit:
            ".veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/junit.xml",
        },
      },
    });
    assertEquals(outcome.reports.map((report) => report.metadata?.model), [
      "openai/gpt-5.2",
      "moonshotai/kimi-k2.6",
      "anthropic/claude opus 4.6",
    ]);
    assertEquals(outcome.comparison.baselineModel, "openai/gpt-5.2");
    assertEquals(outcome.comparison.candidateModels, [
      "moonshotai/kimi-k2.6",
      "anthropic/claude opus 4.6",
    ]);
    assertEquals(outcome.outputHints, {
      reportDirectory: outcome.artifacts.directory,
      reportMarkdown: outcome.artifacts.comparisonMarkdown,
      report: "artifacts/comparison.json",
      models: outcome.outputHints.models,
      comparisonJson: outcome.artifacts.comparisonJson,
      comparisonMarkdown: outcome.artifacts.comparisonMarkdown,
      recommendation: outcome.comparison.recommendation,
    });
    assertEquals(outcome.outputHints.models, [
      { model: "openai/gpt-5.2", report: outcome.reports[0] },
      { model: "moonshotai/kimi-k2.6", report: outcome.reports[1] },
      { model: "anthropic/claude opus 4.6", report: outcome.reports[2] },
    ]);
    assertEquals(events, [
      "adapter:openai/gpt-5.2",
      "billing:start:evalrun_20260621_010203004_abcdef12_openai__gpt-5.2",
      "target:openai/gpt-5.2",
      "billing:end:evalrun_20260621_010203004_abcdef12_openai__gpt-5.2",
      "export:openai/gpt-5.2",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/summary.json",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/results.jsonl",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/report.md",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/junit.xml",
      "adapter:moonshotai/kimi-k2.6",
      "billing:start:evalrun_20260621_010203004_abcdef12_moonshotai__kimi-k2.6",
      "target:moonshotai/kimi-k2.6",
      "billing:end:evalrun_20260621_010203004_abcdef12_moonshotai__kimi-k2.6",
      "export:moonshotai/kimi-k2.6",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/summary.json",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/results.jsonl",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/report.md",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/junit.xml",
      "adapter:anthropic/claude opus 4.6",
      "billing:start:evalrun_20260621_010203004_abcdef12_anthropic__claude__opus__4.6",
      "target:anthropic/claude opus 4.6",
      "billing:end:evalrun_20260621_010203004_abcdef12_anthropic__claude__opus__4.6",
      "export:anthropic/claude opus 4.6",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/summary.json",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/results.jsonl",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/report.md",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/junit.xml",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/comparison.json",
      "write:.veryfront/evals/20260621_010203004_abcdef12-answers/comparison.md",
      "write:artifacts/comparison.json",
    ]);
    assertEquals(
      exportConfigs.map((config) => ({
        registry: config?.registry,
        exporterIds: config?.exporterIds,
        required: config?.required,
        context: config?.context,
      })),
      [
        {
          registry,
          exporterIds: ["json"],
          required: true,
          context: {
            evalId: "eval:answers",
            sourcePath: "evals/answers.eval.ts",
            reportPath:
              ".veryfront/evals/20260621_010203004_abcdef12-answers/models/openai__gpt-5.2/summary.json",
            projectReference: "project-a",
            tags: ["caller-tag"],
            metadata: { owner: "caller-owner" },
          },
        },
        {
          registry,
          exporterIds: ["json"],
          required: true,
          context: {
            evalId: "eval:answers",
            sourcePath: "evals/answers.eval.ts",
            reportPath:
              ".veryfront/evals/20260621_010203004_abcdef12-answers/models/moonshotai__kimi-k2.6/summary.json",
            projectReference: "project-a",
            tags: ["caller-tag"],
            metadata: { owner: "caller-owner" },
          },
        },
        {
          registry,
          exporterIds: ["json"],
          required: true,
          context: {
            evalId: "eval:answers",
            sourcePath: "evals/answers.eval.ts",
            reportPath:
              ".veryfront/evals/20260621_010203004_abcdef12-answers/models/anthropic__claude__opus__4.6/summary.json",
            projectReference: "project-a",
            tags: ["caller-tag"],
            metadata: { owner: "caller-owner" },
          },
        },
      ],
    );
    const reports = writes.filter((write) => write.path.endsWith("/report.md"));
    assertEquals(reports.length, 3);
    assertStringIncludes(reports[0]!.content, "| Internal provider cost (USD) | `$0.10` |");
    for (const report of reports) {
      assertStringIncludes(report.content, "| Cost credits | 3 |");
      assertStringIncludes(report.content, "| Internal provider input cost (USD) | `$0.04` |");
      assertStringIncludes(report.content, "| Internal provider output cost (USD) | `$0.06` |");
      assertEquals(report.content.includes("$0.50"), false);
    }
    assertEquals(writes.at(-3)?.content, JSON.stringify(outcome.comparison, null, 2));
    assertEquals(writes.at(-2)?.content.startsWith("# Eval Model Comparison\n"), true);
    assertEquals(writes.at(-1)?.content, JSON.stringify(outcome.comparison, null, 2));
  });

  it("gates comparison exit on failed reports and required export failures only", async () => {
    const baseInput = {
      kind: "model-comparison" as const,
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      baselineModel: "openai/gpt-5.2",
      candidateModels: ["moonshotai/kimi-k2.6"],
      target: "agent:answers",
      comparisonPolicy: {} satisfies Omit<EvalModelComparisonOptions, "baselineModel">,
      provenance,
    };
    const run = async (options: {
      failedReport?: boolean;
      exportRequired: boolean;
      exportOk: boolean;
    }) => {
      return await runEvalReport({
        ...baseInput,
        exportConfig: { required: options.exportRequired },
      }, {
        targets: {
          createModelTargetAdapter: (model: string) => ({ model }),
          runEval: (_evalItem: DiscoveredEval, runOptions: TargetRun) => {
            const failed = options.failedReport &&
              runOptions.selectedModel === "moonshotai/kimi-k2.6";
            return Promise.resolve(
              failed
                ? {
                  ...createFailingReport(),
                  runId: runOptions.runId,
                  metadata: { provenance, model: runOptions.selectedModel! },
                }
                : createModelReport(runOptions.selectedModel!, runOptions.runId),
            );
          },
        },
        artifacts: {
          readTextFile: () => Promise.resolve(""),
          writeTextFileEnsuringDir: () => Promise.resolve(),
        },
        billing: {
          runWithGatewayBillingGroup: (_id: string, operation: () => Promise<EvalReport>) =>
            operation(),
        },
        exporters: {
          exportReport: (report: EvalReport): Promise<EvalReport> => {
            const exportResult = options.exportOk
              ? { exporterId: "json", ok: true as const }
              : { exporterId: "json", ok: false as const, error: "export unavailable" };
            return Promise.resolve({
              ...report,
              metadata: report.metadata,
              exports: [exportResult],
            });
          },
        },
        clock: {
          now: () => now,
          createSuffix: () => "abcdef12",
        },
      });
    };

    const failedReport = await run({ failedReport: true, exportRequired: false, exportOk: true });
    const requiredExport = await run({ exportRequired: true, exportOk: false });
    const bestEffortExport = await run({ exportRequired: false, exportOk: false });

    assertEquals(failedReport.exitCode, 1);
    if (failedReport.kind !== "model-comparison") {
      throw new Error("expected model comparison outcome");
    }
    assertEquals(failedReport.reports.map((report) => report.metadata?.model), [
      "openai/gpt-5.2",
      "moonshotai/kimi-k2.6",
    ]);
    assertEquals(failedReport.comparison.candidateModels, ["moonshotai/kimi-k2.6"]);
    assertEquals(requiredExport.exitCode, 1);
    assertEquals(bestEffortExport.exitCode, 0);
  });

  it("preserves caller-resolved comparison export report paths when provided", async () => {
    const exportConfigs: Array<EvalReportExportConfig | undefined> = [];

    await runEvalReport({
      kind: "model-comparison",
      projectDir: "/repo",
      frameworkVersion: "1.2.3",
      evalItem: createDiscoveredEval(),
      baselineModel: "openai/gpt-5.2",
      candidateModels: ["moonshotai/kimi-k2.6"],
      target: "agent:answers",
      exportConfig: {
        exporterIds: ["json"],
        required: false,
        context: {
          reportPath: "caller/report.json",
          projectReference: "project-a",
        },
      },
      provenance,
    }, {
      targets: {
        createModelTargetAdapter: (model: string) => ({ model }),
        runEval: (_evalItem: DiscoveredEval, runOptions: TargetRun) =>
          Promise.resolve(createModelReport(runOptions.selectedModel!, runOptions.runId)),
      },
      artifacts: {
        readTextFile: () => Promise.resolve(""),
        writeTextFileEnsuringDir: () => Promise.resolve(),
      },
      billing: {
        runWithGatewayBillingGroup: (_id: string, operation: () => Promise<EvalReport>) =>
          operation(),
      },
      exporters: {
        exportReport: (report: EvalReport, config?: EvalReportExportConfig) => {
          exportConfigs.push(config);
          return Promise.resolve(report);
        },
      },
      clock: {
        now: () => now,
        createSuffix: () => "abcdef12",
      },
    });

    assertEquals(exportConfigs.map((config) => config?.context?.reportPath), [
      "caller/report.json",
      "caller/report.json",
    ]);
  });

  it("rejects unsupported report kinds inside the private API", async () => {
    await runEvalReport(
      {
        kind: "unknown",
        projectDir: "/repo",
        frameworkVersion: "1.2.3",
      } as unknown as Parameters<typeof runEvalReport>[0],
      createAdapters().adapters,
    ).then(
      () => {
        throw new Error("expected unsupported kind to reject");
      },
      (error) => {
        assertEquals(
          error instanceof Error ? error.message : String(error),
          "Unsupported eval report kind: unknown",
        );
      },
    );
  });

  it("rejects model ids whose sanitized artifact directories collide", async () => {
    const { adapters } = createAdapters();

    await assertRejects(
      () =>
        runEvalReport({
          kind: "model-comparison",
          projectDir: "/repo",
          frameworkVersion: "1.2.3",
          evalItem: createDiscoveredEval(),
          baselineModel: "provider/a?b",
          candidateModels: ["provider/a/b"],
          target: "agent:answers",
        }, adapters),
      Error,
      "same report directory",
    );
  });
});
