import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { schemaToJsonSchema } from "#veryfront/schemas/index.ts";
import { getEvalRunUsageSummarySchema } from "./studio.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createEvalSourceDocument,
  datasets,
  type DiscoveredEval,
  evalAgent,
  evalDataset,
  type EvalRun,
  evalTool,
  getEvalRunSchema,
  getEvalSourceDocumentSchema,
  getEvalSourcePatchSchema,
  metrics,
} from "veryfront/eval";

describe("eval/studio", () => {
  it("preserves expected outcomes through source documents and patches", () => {
    for (const expectedOutcome of ["error", "success", undefined] as const) {
      const example = { id: "case", input: {}, ...(expectedOutcome ? { expectedOutcome } : {}) };
      const definition = evalAgent({ target: "test", dataset: [example] });
      const document = createEvalSourceDocument({
        id: "eval:test",
        name: "Test",
        filePath: "evals/test.eval.ts",
        exportName: "default",
        definition,
      });
      assertEquals(document.dataset.examples, [example]);
      assertEquals(getEvalSourceDocumentSchema().parse(document).dataset.examples, [example]);
      const patch = {
        kind: "eval-source-patch" as const,
        id: document.id,
        source: document.source,
        fields: { dataset: { ...document.dataset, examples: [example] } },
      };
      assertEquals(getEvalSourcePatchSchema().parse(patch), patch);
      assertThrows(() =>
        getEvalSourcePatchSchema().parse({
          ...patch,
          fields: {
            dataset: { ...document.dataset, examples: [{ ...example, expectedOutcome: "failed" }] },
          },
        })
      );
    }
  });

  it("preserves environment contexts through source documents and patches", () => {
    const example = { id: "case", input: "hi", environmentContext: "selected node: Header" };
    const definition = evalAgent({
      target: "agent:researcher",
      environmentContext: "active tab: app/page.tsx",
      dataset: [example, { id: "plain", input: "hi" }],
    });
    const document = createEvalSourceDocument({
      id: "eval:context",
      name: "Context",
      filePath: "evals/context.eval.ts",
      exportName: "default",
      definition,
    });

    assertEquals(document.environmentContext, "active tab: app/page.tsx");
    // Not advertised until Studio's own editable field enum accepts it: an
    // unknown value makes a deployed Studio reject the whole document.
    assertEquals(
      (document.editableFields as string[]).includes("environmentContext"),
      false,
    );
    assertEquals(document.dataset.examples, [example, { id: "plain", input: "hi" }]);
    assertEquals(getEvalSourceDocumentSchema().parse(document), document);
    const patch = {
      kind: "eval-source-patch" as const,
      id: document.id,
      source: document.source,
      fields: { environmentContext: "active tab: app/layout.tsx", dataset: document.dataset },
    };
    assertEquals(getEvalSourcePatchSchema().parse(patch), patch);
  });

  it("creates a source document Studio can render as an edit form", () => {
    const definition = evalAgent({
      id: "eval:deep-research",
      name: "Deep research quality",
      description: "Regression coverage for answer quality.",
      target: "agent:researcher",
      dataset: datasets.inline([
        {
          id: "q1",
          input: { question: "What is the capital of France?" },
          reference: "Paris",
          metadata: { split: "smoke" },
        },
      ]),
      metrics: [
        metrics.answer.contains({ text: "Paris" }).gate(),
        metrics.agent.noFailedTools().gate(),
        metrics.agent.calledTool("orders_lookup", {
          input: { orderId: "A1049" },
          match: "partial",
        }).gate(),
        metrics.agent.notCalledTool("refunds_issue").gate(),
        metrics.agent.toolCallCount("orders_lookup", { exact: 1 }).gate(),
        metrics.knowledge.recallAtK({
          k: 3,
          expected: ["knowledge/login-troubleshooting.md"],
        }).gate(),
        metrics.knowledge.citationPrecision().gate({ min: 0.9 }),
        metrics.knowledge.citationRecall().gate({ min: 0.8 }),
        metrics.answer.groundedness({
          judge: async () => ({ score: 1, pass: true }),
        }).gate(),
        metrics.judge.rubric({ rubric: "Answer must cite the correct city." }).soft({
          min: 0.8,
        }),
        metrics.answer.exactMatch().gate(),
      ],
      tags: ["smoke"],
      metadata: { owner: "ai-quality" },
    });
    const discovered: DiscoveredEval = {
      id: "eval:deep-research",
      name: definition.name,
      filePath: "evals/deep-research.eval.ts",
      exportName: "default",
      definition,
    };

    const document = createEvalSourceDocument(discovered, {
      sourceText: "export default evalAgent({})",
    });

    assertEquals(getEvalSourceDocumentSchema().parse(document), document);
    assertEquals(document.source, {
      filePath: "evals/deep-research.eval.ts",
      exportName: "default",
      content: "export default evalAgent({})",
    });
    assertEquals(document.capabilities, [
      "project.evals.read",
      "project.evals.write",
      "project.evals.run",
    ]);
    assertEquals(document.editableFields.includes("dataset"), true);
    assertEquals(document.dataset.kind, "inline");
    assertEquals(document.dataset.examples?.[0]?.reference, "Paris");
    assertEquals(
      document.metrics.map((metric) => ({
        name: metric.name,
        editable: metric.editable,
        dynamic: metric.dynamic,
      })),
      [
        { name: "answer.contains", editable: true, dynamic: false },
        { name: "agent.noFailedTools", editable: true, dynamic: false },
        { name: "agent.calledTool", editable: true, dynamic: false },
        { name: "agent.notCalledTool", editable: true, dynamic: false },
        { name: "agent.toolCallCount", editable: true, dynamic: false },
        { name: "knowledge.recallAtK", editable: true, dynamic: false },
        { name: "knowledge.citationPrecision", editable: true, dynamic: false },
        { name: "knowledge.citationRecall", editable: true, dynamic: false },
        { name: "answer.groundedness", editable: true, dynamic: true },
        { name: "judge.rubric", editable: true, dynamic: true },
        { name: "answer.exactMatch", editable: false, dynamic: false },
      ],
    );
  });

  it("excludes target editing from dataset eval source documents", () => {
    const definition = evalDataset({
      id: "eval:rubric-calibration",
      name: "Rubric calibration",
      dataset: datasets.inline([{ id: "case-1", input: "Standing answer." }]),
    });
    const document = createEvalSourceDocument({
      id: "eval:rubric-calibration",
      name: definition.name,
      filePath: "evals/rubric-calibration.eval.ts",
      exportName: "default",
      definition,
    });

    assertEquals(getEvalSourceDocumentSchema().parse(document), document);
    assertEquals(document.targetKind, "dataset");
    assertEquals(
      document.editableFields.includes("target"),
      false,
      "the dataset target is derived from id/name, so editing it cannot round-trip",
    );
    assertEquals(document.editableFields.includes("name"), true);
    assertEquals(document.editableFields.includes("dataset"), true);
  });

  it("validates V2-ready EvalRun projections", () => {
    const run: EvalRun = {
      kind: "eval-run",
      runId: "evalrun_123",
      evalId: "eval:deep-research",
      status: "completed",
      targetKind: "agent",
      target: "agent:researcher",
      source: {
        filePath: "evals/deep-research.eval.ts",
        exportName: "default",
      },
      summary: {
        records: 2,
        passed: 1,
        failed: 1,
        passRate: 0.5,
        skippedResults: 1,
        metrics: [
          {
            name: "answer.contains",
            family: "answer",
            severity: "gate",
            passed: 1,
            failed: 1,
            skipped: 0,
            passRate: 0.5,
          },
          {
            name: "knowledge.recallAtK",
            family: "knowledge",
            severity: "gate",
            passed: 2,
            failed: 0,
            skipped: 0,
            passRate: 1,
          },
        ],
        duration: {
          totalMs: 300,
          minMs: 100,
          maxMs: 200,
          meanMs: 150,
          p50Ms: 100,
          p95Ms: 200,
        },
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          costCredits: 20,
          providerInputCostUsd: 0.001,
          providerOutputCostUsd: 0.001,
          providerCostUsd: 0.002,
          cacheCreation1hInputTokens: 4,
        },
        gateFailures: [
          {
            recordId: "q2:1",
            exampleId: "q2",
            repetition: 1,
            name: "answer.contains",
            family: "answer",
            severity: "gate",
            label: 'Answer contains "Paris"',
            explanation: "Expected Paris.",
            evidence: { expected: "Paris" },
          },
        ],
        failedExamples: [
          {
            exampleId: "q2",
            records: 1,
            passed: 0,
            failed: 1,
            passRate: 0,
            flaky: false,
          },
        ],
        flakes: {
          examples: 2,
          stablePassed: 1,
          stableFailed: 1,
          flaky: 0,
        },
      },
      reportPath: ".veryfront/evals/deep-research.json",
      error: null,
      metadata: { suite: "smoke" },
      createdAt: "2026-06-20T08:00:00.000Z",
      startedAt: "2026-06-20T08:00:01.000Z",
      completedAt: "2026-06-20T08:00:05.000Z",
    };

    assertEquals(getEvalRunSchema().parse(run), run);
    const projected = getEvalRunSchema().parse({
      ...run,
      summary: {
        ...run.summary,
        usage: {
          ...run.summary?.usage,
          costUsd: 0.04,
          veryfrontInputChargeUsd: 0.01,
          veryfrontOutputChargeUsd: 0.02,
          veryfrontChargeUsd: 0.03,
          veryfrontBilledUsd: 0.03,
        },
      },
    });
    assertEquals(projected.summary?.usage?.costCredits, 20);
    assertEquals(projected, run);
  });

  it("declares credits and internal provider costs without customer USD fields", () => {
    const properties = schemaToJsonSchema(getEvalRunUsageSummarySchema()).properties;
    assertEquals(properties?.costCredits?.type, "number");
    for (
      const field of [
        "costUsd",
        "veryfrontInputChargeUsd",
        "veryfrontOutputChargeUsd",
        "veryfrontChargeUsd",
        "veryfrontBilledUsd",
      ]
    ) {
      assertEquals(Object.hasOwn(properties ?? {}, field), false);
    }
    for (const field of ["providerInputCostUsd", "providerOutputCostUsd", "providerCostUsd"]) {
      assertEquals(properties?.[field]?.type, "number");
      assertEquals(properties?.[field]?.description?.startsWith("Internal provider"), true);
    }
  });

  it("rejects unknown patch fields and out-of-enum run statuses", () => {
    const patch = {
      kind: "eval-source-patch" as const,
      id: "eval:x",
      source: { filePath: "evals/x.eval.ts", exportName: "default" },
      fields: { name: "X" },
    };

    assertEquals(getEvalSourcePatchSchema().parse(patch), patch);
    assertThrows(
      () =>
        getEvalSourcePatchSchema().parse({
          ...patch,
          fields: { ...patch.fields, evaluator: "nope" },
        }),
      Error,
      undefined,
      "unknown patch fields are rejected",
    );

    const run = {
      kind: "eval-run" as const,
      runId: "evalrun_status",
      evalId: "eval:x",
      status: "completed" as const,
      targetKind: "agent" as const,
      target: "agent:researcher",
      summary: null,
      reportPath: null,
      error: null,
      metadata: {},
      createdAt: "2026-06-20T08:00:00.000Z",
      startedAt: null,
      completedAt: null,
    };

    assertEquals(getEvalRunSchema().parse(run), run);
    assertThrows(
      () => getEvalRunSchema().parse({ ...run, status: "done" }),
      Error,
      undefined,
      "run status is a closed enum",
    );
  });

  it("accepts tool eval source documents and run projections", () => {
    const definition = evalTool({
      id: "eval:lookup-tool",
      name: "Lookup tool quality",
      target: "tool:lookup_order",
      dataset: datasets.inline([{ id: "order-1", input: { orderId: "A1049" } }]),
      input: (example) => example.input,
      metrics: [metrics.agent.calledTool("lookup_order").gate()],
    });
    const discovered: DiscoveredEval = {
      id: "eval:lookup-tool",
      name: definition.name,
      filePath: "evals/lookup-tool.eval.ts",
      exportName: "default",
      definition,
    };

    const document = createEvalSourceDocument(discovered);
    assertEquals(getEvalSourceDocumentSchema().parse(document), document);
    assertEquals(document.targetKind, "tool");
    assertEquals(document.target, "tool:lookup_order");
    assertEquals(document.dynamicFields, ["input"]);

    const run: EvalRun = {
      kind: "eval-run",
      runId: "evalrun_tool",
      evalId: "eval:lookup-tool",
      status: "completed",
      targetKind: "tool",
      target: "tool:lookup_order",
      source: {
        filePath: "evals/lookup-tool.eval.ts",
        exportName: "default",
      },
      summary: {
        records: 1,
        passed: 1,
        failed: 0,
        passRate: 1,
      },
      reportPath: ".veryfront/evals/lookup-tool.json",
      error: null,
      metadata: {},
      createdAt: "2026-06-20T08:00:00.000Z",
      startedAt: "2026-06-20T08:00:01.000Z",
      completedAt: "2026-06-20T08:00:02.000Z",
    };

    assertEquals(getEvalRunSchema().parse(run), run);
  });
});
