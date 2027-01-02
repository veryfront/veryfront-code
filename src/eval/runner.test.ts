import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { EVAL_REPORT_SCHEMA_VERSION } from "./report.ts";
import { runHostedEval } from "./runner.ts";
import { VeryfrontError } from "#veryfront/errors";
import { getVeryfrontCloudBootstrap } from "#veryfront/platform/cloud/resolver.ts";
import {
  buildProviderError,
  requestJson,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  compareEvalModelReports,
  datasets,
  evalAgent,
  evalDataset,
  type EvalMetric,
  type EvalRecord,
  evalTool,
  metrics,
  runEval,
} from "veryfront/eval";
import { createEvalReportExporterRegistry } from "veryfront/extensions/eval";
import {
  _resetShimForTests,
  type MetricsAPI,
  setGlobalActiveSpanAccessor,
  setGlobalMetricsAPI,
  type Span,
} from "../observability/tracing/api-shim.ts";
import { metrics as runtimeMetrics } from "#veryfront/metrics";
import { createOutboundFetchBoundary } from "#veryfront/security/http/outbound-fetch.ts";

async function createGatewayCreditDenial(): Promise<Error> {
  const error = await buildProviderError(
    "anthropic",
    new Response(
      JSON.stringify({
        slug: "insufficient-credits",
        error: "AI credit limit exceeded",
        suggestion: "Purchase additional credits or upgrade your subscription plan.",
        balance: 0,
        required: 0.25,
      }),
      { status: 402, headers: { "Content-Type": "application/json" } },
    ),
  );
  error.message = `veryfront-cloud request failed: ${error.message}`;
  return error;
}

function createUnprintableThrownValue(): object {
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  return revocable.proxy;
}

/** A guarded fetch whose DNS answers every host with `addresses`. */
function blockingGuardedFetch(baseUrl: string, addresses: string[]): typeof fetch {
  return createOutboundFetchBoundary({
    fetch: () => Promise.resolve(Response.json({ ok: true })),
    pinnedFetch: () => Promise.resolve(Response.json({ ok: true })),
    resolveHost: () => Promise.resolve(addresses),
  }).createOriginBoundFetch(baseUrl);
}

/** A model request whose provider transport the egress guard blocks. */
function blockedModelRequest(): Promise<unknown> {
  const apiBaseUrl = getVeryfrontCloudBootstrap().apiBaseUrl.replace(/\/+$/, "");
  const apiOrigin = new URL(apiBaseUrl).origin;
  return requestJson({
    url: `${apiBaseUrl}/ai/v1/responses`,
    fetchImpl: blockingGuardedFetch(apiOrigin, ["10.255.128.3"]),
    init: { method: "POST", body: "{}" },
    providerLabel: "veryfront-cloud",
    providerKind: "openai",
  });
}

const stalledMetricResult = {
  name: "answer.exactMatch",
  family: "answer",
  severity: "gate",
} as const;

/**
 * How far below a timer's delay a measured wait may read. The runner measures
 * with `Date.now()`, which truncates to whole milliseconds, and Node schedules
 * timers against a loop time cached at the start of the tick, so a 40ms timer
 * can fire about 1ms early. A duration that includes the wait still lands far
 * above a target-only measure (1-7ms here).
 */
const TIMER_WAIT_TOLERANCE_MS = 2;

describe("eval/runner", () => {
  afterEach(() => {
    _resetShimForTests();
    runtimeMetrics.__resetForTests();
  });

  it("runs an agent eval and summarizes metric results", async () => {
    const definition = evalAgent({
      id: "eval:capital-answer",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "France capital?", reference: "Paris" },
        { id: "q2", input: "Germany capital?", reference: "Berlin" },
      ]),
      metrics: [metrics.answer.exactMatch().gate()],
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async ({ example }) => ({ text: example.reference as string }),
      },
    });

    assertEquals(report.kind, "eval-report");
    assertEquals(report.schemaVersion, EVAL_REPORT_SCHEMA_VERSION);
    assertEquals(report.definitionId, "eval:capital-answer");
    assertEquals(report.target, "agent:researcher");
    assertEquals(report.dataset?.kind, "inline");
    assertEquals(report.dataset?.examples, 2);
    assertEquals(report.dataset?.hash.startsWith("sha256:"), true);
    assertEquals(report.summary.records, 2);
    assertEquals(report.summary.passed, 2);
    assertEquals(report.summary.failed, 0);
    assertEquals(report.summary.passRate, 1);
    assertEquals(report.summary.metrics, [
      {
        name: "answer.exactMatch",
        family: "answer",
        severity: "gate",
        passed: 2,
        failed: 0,
        skipped: 0,
        passRate: 1,
        label: "Answer matches the reference exactly",
      },
    ]);
  });

  it("records credits and provider costs without Veryfront USD charges", async () => {
    const definition = evalAgent({
      id: "eval:usage",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [metrics.answer.exactMatch()],
    });
    const retained = {
      totalTokens: 17,
      costCredits: 0.025,
      costUsd: 0.001,
      providerInputCostUsd: 0.0004,
      providerOutputCostUsd: 0.0006,
      providerCostUsd: 0.001,
      costSource: "gateway",
    } as const;
    const usage = Object.freeze({
      ...retained,
      ...legacyCharges,
    });

    const report = await runEval(definition, {
      adapters: { agent: async () => ({ text: "Paris", usage }) },
    });

    assertEquals(report.records[0]?.usage, retained);
  });

  it("requires review when charge-only usage has no measured credits", async () => {
    const definition = evalAgent({
      id: "eval:usage-comparison",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [metrics.answer.exactMatch()],
    });
    const baseline = await runEval(definition, {
      metadata: { model: "baseline" },
      adapters: { agent: () => ({ text: "Paris", usage: { totalTokens: 100 } }) },
    });
    const candidate = await runEval(definition, {
      metadata: { model: "candidate" },
      adapters: {
        agent: () => ({
          text: "Paris",
          usage: { totalTokens: 50, [Object.keys(legacyCharges)[0]!]: 0 },
        }),
      },
    });

    const comparison = compareEvalModelReports([baseline, candidate], {
      baselineModel: "baseline",
    });

    assertEquals(comparison.recommendation.decision, "needs-review");
    assertEquals(
      comparison.recommendation.reasons.at(-1),
      "Veryfront credits were not measured for both runs",
    );
    assertEquals(baseline.records[0]?.usage, { totalTokens: 100 });
    assertEquals(candidate.records[0]?.usage, { totalTokens: 50, costSource: "missing" });
  });

  it("grades a dataset eval's stored value without executing a target", async () => {
    const captured: EvalRecord[] = [];
    const capture: EvalMetric = {
      name: "capture",
      family: "check",
      severity: "soft",
      evaluate(record) {
        captured.push(record);
        return { name: "capture", family: "check", severity: "soft", pass: true };
      },
      gate: () => capture,
      soft: () => capture,
      budget: () => capture,
    };
    const definition = evalDataset({
      id: "eval:standing-text",
      dataset: datasets.inline([
        {
          id: "case-1",
          input: "Standing answer.",
          reference: "pass",
          metadata: { label: "good" },
        },
      ]),
      metrics: [capture],
      repetitions: 2,
    });

    const report = await runEval(definition, {
      adapters: {
        agent: () => {
          throw new Error("agent adapter must not run for dataset evals");
        },
        tool: () => {
          throw new Error("tool adapter must not run for dataset evals");
        },
      },
    });

    assertEquals(report.targetKind, "dataset");
    assertEquals(report.target, "eval:standing-text");
    assertEquals(report.summary.records, 2);
    assertEquals(report.summary.passed, 2);
    assertEquals(report.summary.failed, 0);
    assertEquals(captured.length, 2);
    for (const record of report.records) {
      assertEquals(record.output, "Standing answer.");
      assertEquals(record.input, "Standing answer.");
      assertEquals(record.reference, "pass");
      assertEquals(record.metadata, { label: "good" });
      assertEquals(record.completed, true);
      assertEquals(record.error, undefined);
      assertEquals(record.trace, { events: [], toolCalls: [] });
      assertEquals(record.usage, {});
      assertEquals(Object.hasOwn(record, "executionInput"), false);
    }
  });

  it("fails a record on a blown budget metric but not on a soft metric", async () => {
    const definition = evalAgent({
      id: "eval:budget-severity",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "over-budget", input: "France capital?", reference: "Paris" },
        { id: "soft-only", input: "Germany capital?", reference: "Berlin" },
      ]),
      metrics: [
        metrics.ops.cost({ maxCredits: 0.001 }).budget(),
        metrics.answer.exactMatch().soft(),
      ],
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async ({ example }) => ({
          text: "Wrong answer.",
          usage: { costCredits: example.id === "over-budget" ? 5 : 0 },
        }),
      },
    });

    const overBudget = report.records.find((record) => record.exampleId === "over-budget");
    const softOnly = report.records.find((record) => record.exampleId === "soft-only");
    assertExists(overBudget);
    assertExists(softOnly);
    assertEquals(report.summary.failed, 1, "a failing budget metric fails the run");
    assertEquals(
      overBudget.completed,
      true,
      "a failing budget metric leaves the target complete",
    );
    assertEquals(report.summary.gateFailures?.map((failure) => failure.name), ["ops.cost"]);
    assertEquals(
      softOnly.completed,
      true,
      "a failing soft metric leaves the record complete",
    );
  });

  it("reports only failed gates when the target completes", async () => {
    const definition = evalAgent({
      id: "eval:failed-gates",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [metrics.answer.exactMatch().gate()],
      check(ctx) {
        ctx.expect.outputContains("Paris").gate();
      },
    });
    const report = await runEval(definition, {
      adapters: { agent: async () => ({ text: "Wrong answer." }) },
    });

    assertEquals(report.records[0]?.completed, true);
    assertEquals(report.records[0]?.error, undefined);
    assertEquals(report.summary.failed, 1);
    assertEquals(report.summary.passed, 0);
    assertEquals(report.summary.gateFailures?.map((failure) => failure.name), [
      "answer.exactMatch",
      "expect.outputContains",
    ]);
  });

  it("matches an agent's strict JSON text as structured output", async () => {
    const definition = evalAgent({
      id: "eval:structured-answer",
      target: "agent:orchestrator",
      dataset: datasets.inline([{
        id: "run-1",
        input: "Report terminal counts",
        reference: { claimed_elsewhere: 2, failed: 0, succeeded: 1 },
      }]),
      metrics: [metrics.answer.jsonMatch().gate()],
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({
          text: '{"succeeded":1,"claimed_elsewhere":2,"failed":0}',
        }),
      },
    });

    assertEquals(report.summary.passed, 1);
    assertEquals(report.summary.failed, 0);
    assertEquals(report.summary.metrics[0]?.name, "answer.jsonMatch");
  });

  it("records check assertions alongside metric results", async () => {
    const definition = evalAgent({
      id: "eval:check-api",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      check(ctx) {
        ctx.expect.completed().gate();
        ctx.expect.outputContains("Paris").gate();
      },
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
    });

    const record = report.records[0];
    assertExists(record);
    assertEquals(record.checks?.map((check) => check.name), [
      "expect.completed",
      "expect.outputContains",
    ]);
    assertEquals(report.summary.passed, 1);
  });

  it("records agent tool behavior checks", async () => {
    const definition = evalAgent({
      id: "eval:tool-checks",
      target: "agent:support",
      dataset: datasets.inline([{ id: "refund", input: "Process refund A1049" }]),
      check(ctx) {
        ctx.expect.calledTool("orders_lookup", {
          input: { orderId: "A1049" },
          match: "partial",
        }).gate();
        ctx.expect.notCalledTool("refunds_issue").gate();
        ctx.expect.toolCallCount("orders_lookup", { exact: 1 }).gate();
      },
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({
          text: "I need to verify eligibility before issuing a refund.",
          trace: {
            toolCalls: [
              {
                name: "orders_lookup",
                status: "ok",
                input: { orderId: "A1049", includeHistory: true },
              },
              { name: "policy_lookup", status: "ok", input: { topic: "refunds" } },
            ],
          },
        }),
      },
    });

    const record = report.records[0];
    assertExists(record);
    assertEquals(record.checks?.map((check) => check.name), [
      "expect.calledTool",
      "expect.notCalledTool",
      "expect.toolCallCount",
    ]);
    assertEquals(record.checks?.map((check) => check.pass), [true, true, true]);
    assertEquals(report.summary.passed, 1);
  });

  it("runs a realistic RAG eval with retrieval, groundedness, citations, and report summaries", async () => {
    const definition = evalAgent({
      id: "eval:support-rag",
      name: "Support RAG answer quality",
      target: "agent:support",
      dataset: datasets.inline([
        {
          id: "billing-credit-expiry",
          input: {
            question:
              "A customer says their credits disappeared after the billing cycle. What should support check first?",
          },
          reference:
            "Check the billing ledger, credit grant, expiration policy, and recent usage before changing the account.",
          metadata: {
            expectedKnowledge: [
              "knowledge/billing/credits.md",
              "knowledge/support/playbooks/billing-ledger.md",
            ],
          },
        },
      ]),
      metrics: [
        metrics.agent.calledTool("search_knowledge").gate(),
        metrics.agent.noFailedTools().gate(),
        metrics.knowledge.recallAtK({ k: 3 }).gate({ min: 1 }),
        metrics.knowledge.precisionAtK({ k: 3 }).soft({ min: 0.6 }),
        metrics.knowledge.citationPrecision().gate({ min: 1 }),
        metrics.knowledge.citationRecall().gate({ min: 1 }),
        metrics.answer.groundedness({
          judge: async ({ evidence, output, sources }) => {
            const joinedEvidence = evidence.join("\n");
            const pass = String(output.text).includes("billing ledger") &&
              joinedEvidence.includes("expiration policy") &&
              sources.includes("knowledge/billing/credits.md");
            return {
              score: pass ? 0.92 : 0.1,
              pass,
              explanation: "The answer is supported by retrieved billing knowledge.",
            };
          },
        }).gate({ min: 0.8 }),
      ],
      check(ctx) {
        ctx.expect.completed().gate();
        ctx.expect.outputContains("billing ledger").gate();
      },
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({
          text:
            "Check the billing ledger, credit grant, expiration policy, and recent usage before changing the account. [credits] [ledger]",
          retrievedContext: [
            {
              source: "knowledge/billing/credits.md",
              content:
                "Credit grants can expire by expiration policy and should be checked against the usage ledger.",
            },
            {
              source: "knowledge/support/playbooks/billing-ledger.md",
              content: "Support must review the billing ledger before changing a customer account.",
            },
            {
              source: "knowledge/unrelated.md",
              content: "General account settings.",
            },
          ],
          citations: [
            { source: "knowledge/billing/credits.md", text: "[credits]" },
            { source: "knowledge/support/playbooks/billing-ledger.md", text: "[ledger]" },
          ],
          trace: {
            toolCalls: [
              {
                name: "search_knowledge",
                status: "ok",
                input: { query: "billing credit expiry ledger" },
                output: {
                  data: [
                    {
                      path: "knowledge/billing/credits.md",
                      content:
                        "Credit grants can expire by expiration policy and should be checked against the usage ledger.",
                    },
                    {
                      path: "knowledge/support/playbooks/billing-ledger.md",
                      content:
                        "Support must review the billing ledger before changing a customer account.",
                    },
                    {
                      path: "knowledge/unrelated.md",
                      content: "General account settings.",
                    },
                  ],
                },
              },
            ],
          },
          usage: { inputTokens: 800, outputTokens: 120, totalTokens: 920 },
          durationMs: 840,
        }),
      },
    });

    assertEquals(report.summary.records, 1);
    assertEquals(report.summary.passed, 1);
    assertEquals(report.summary.failed, 0);
    assertEquals(report.records[0]?.retrievedContext?.length, 3);
    assertEquals(report.records[0]?.citations?.map((citation) => citation.source), [
      "knowledge/billing/credits.md",
      "knowledge/support/playbooks/billing-ledger.md",
    ]);
    assertEquals(
      report.records[0]?.metrics?.map((metric) => ({
        name: metric.name,
        score: metric.score,
        pass: metric.pass,
      })),
      [
        { name: "agent.calledTool", score: 1, pass: true },
        { name: "agent.noFailedTools", score: 1, pass: true },
        { name: "knowledge.recallAtK", score: 1, pass: true },
        { name: "knowledge.precisionAtK", score: 2 / 3, pass: true },
        { name: "knowledge.citationPrecision", score: 1, pass: true },
        { name: "knowledge.citationRecall", score: 1, pass: true },
        { name: "answer.groundedness", score: 0.92, pass: true },
      ],
    );
    assertEquals(report.summary.metrics.map((metric) => metric.name), [
      "agent.calledTool",
      "agent.noFailedTools",
      "knowledge.recallAtK",
      "knowledge.precisionAtK",
      "knowledge.citationPrecision",
      "knowledge.citationRecall",
      "answer.groundedness",
      "expect.completed",
      "expect.outputContains",
    ]);
  });

  it("runs a tool eval and records the direct tool call trace", async () => {
    const definition = evalTool({
      id: "eval:lookup-tool",
      target: "tool:lookup_order",
      dataset: datasets.inline([
        {
          id: "order-1",
          input: { orderId: "A1049", prompt: "Find order A1049" },
          reference: { status: "shipped" },
        },
      ]),
      input: (example) => ({ orderId: (example.input as { orderId: string }).orderId }),
      metrics: [
        metrics.agent.calledTool("lookup_order", {
          input: { orderId: "A1049" },
          match: "partial",
        }).gate(),
        metrics.answer.jsonMatch({ expected: { status: "shipped" } }).gate(),
      ],
    });

    const report = await runEval(definition, {
      adapters: {
        tool: async ({ input }) => ({
          output: { status: input === undefined ? "missing" : "shipped" },
          toolCallId: "eval-lookup-tool-order-1",
          durationMs: 12,
          usage: { totalTokens: 0, costUsd: 0 },
        }),
      },
    });

    const record = report.records[0];
    assertExists(record);
    assertEquals(report.targetKind, "tool");
    assertEquals(report.target, "tool:lookup_order");
    assertEquals(report.summary.records, 1);
    assertEquals(report.summary.passed, 1);
    assertEquals(record.input, { orderId: "A1049", prompt: "Find order A1049" });
    assertEquals(record.executionInput, { orderId: "A1049" });
    assertEquals(record.output, { status: "shipped" });
    assertEquals(record.trace.toolCalls, [
      {
        id: "eval-lookup-tool-order-1",
        name: "lookup_order",
        status: "ok",
        input: { orderId: "A1049" },
        output: { status: "shipped" },
        metadata: { durationMs: 12 },
      },
    ]);
  });

  it("keeps direct tool string outputs as JSON string values", async () => {
    const definition = evalTool({
      id: "eval:string-tool",
      target: "tool:string_value",
      dataset: datasets.inline([{
        id: "string-1",
        input: null,
        reference: "not-json",
      }]),
      metrics: [metrics.answer.jsonMatch().gate()],
    });

    const report = await runEval(definition, {
      adapters: {
        tool: async () => ({ output: "not-json" }),
      },
    });

    assertEquals(report.summary.passed, 1);
    assertEquals(report.summary.failed, 0);
  });

  it("preserves mapped undefined tool input in direct tool traces", async () => {
    const definition = evalTool({
      id: "eval:lookup-tool-empty-input",
      target: "tool:lookup_order",
      dataset: datasets.inline([
        {
          id: "order-1",
          input: { orderId: "A1049" },
        },
      ]),
      input: () => undefined,
      metrics: [
        metrics.agent.calledTool("lookup_order", {
          input: undefined,
          match: "exact",
        }).gate(),
      ],
    });

    const report = await runEval(definition, {
      adapters: {
        tool: async ({ input }) => ({
          output: { sawUndefinedInput: input === undefined },
        }),
      },
    });

    const record = report.records[0];
    assertExists(record);
    assertEquals(report.summary.passed, 1);
    assertEquals(record.output, { sawUndefinedInput: true });
    assertEquals(Object.hasOwn(record, "executionInput"), true);
    assertEquals(record.executionInput, undefined);
    assertEquals(record.trace.toolCalls[0]?.input, undefined);
  });

  it("does not synthesize a direct tool call when tool input mapping fails", async () => {
    const definition = evalTool({
      id: "eval:lookup-tool-input-error",
      target: "tool:lookup_order",
      dataset: datasets.inline([{ id: "order-1", input: { orderId: "A1049" } }]),
      input: () => {
        throw new Error("Invalid order fixture");
      },
      metrics: [metrics.agent.calledTool("lookup_order").gate()],
    });

    const report = await runEval(definition, {
      adapters: {
        tool: async () => ({
          output: { status: "should-not-run" },
        }),
      },
    });

    const record = report.records[0];
    assertExists(record);
    assertEquals(report.summary.passed, 0);
    assertEquals(record.completed, false);
    assertEquals(record.error, "Invalid order fixture");
    assertEquals(record.trace.toolCalls, []);
  });

  it("counts adapter errors as failed records even without metrics", async () => {
    const definition = evalAgent({
      id: "eval:adapter-error",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => {
          throw new Error("AG-UI request failed");
        },
      },
    });

    assertEquals(report.summary.records, 1);
    assertEquals(report.summary.passed, 0);
    assertEquals(report.summary.failed, 1);
    assertEquals(report.summary.passRate, 0);
    assertEquals(report.records[0]?.completed, false);
    assertEquals(report.records[0]?.error, "AG-UI request failed");
  });

  it("stops at the first model access denial instead of grading empty output", async () => {
    let adapterCalls = 0;
    let checkCalls = 0;
    const definition = evalAgent({
      id: "eval:no-model-access",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First" },
        { id: "q2", input: "Second" },
        { id: "q3", input: "Third" },
      ]),
      check({ record }) {
        checkCalls += 1;
        JSON.parse(String(record.output ?? ""));
      },
    });
    const denial = await createGatewayCreditDenial();

    const error = (await assertRejects(
      () =>
        runEval(definition, {
          adapters: {
            agent: async () => {
              adapterCalls += 1;
              throw denial;
            },
          },
        }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-model-access-denied");
    assertEquals(
      error.detail,
      'Eval "eval:no-model-access" stopped at its first refused model request: AI credit limit exceeded: 0.25 credits required, 0 available. Purchase additional credits or upgrade your subscription plan.',
    );
    assertEquals(adapterCalls, 1);
    assertEquals(checkCalls, 0);
  });

  // veryfront-issue-inbox#5485: a refused judge stopped the run without saying which call was refused.
  it("names the metric whose judge request was refused", async () => {
    let targetCalls = 0;
    const denial = await createGatewayCreditDenial();
    const judge: EvalMetric = {
      name: "Answer Correctness",
      family: "judge",
      severity: "soft",
      evaluate() {
        throw denial;
      },
      gate: () => judge,
      soft: () => judge,
      budget: () => judge,
    };
    const definition = evalAgent({
      id: "eval:judge-refused",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First" }, { id: "q2", input: "Second" }]),
      metrics: [judge],
    });

    const error = (await assertRejects(
      () =>
        runEval(definition, {
          adapters: {
            agent: () => {
              targetCalls += 1;
              return Promise.resolve({ text: "answer" });
            },
          },
        }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-model-access-denied");
    assertEquals(
      error.detail,
      'Eval "eval:judge-refused" stopped at its first refused model request (metric "Answer Correctness"): AI credit limit exceeded: 0.25 credits required, 0 available. Purchase additional credits or upgrade your subscription plan.',
    );
    assertEquals(
      (error.context as { refusedCall?: string } | undefined)?.refusedCall,
      'metric "Answer Correctness"',
    );
    // The run records the error's message as its failure, so that names the call too.
    assertEquals(error.message.includes('metric "Answer Correctness"'), true);
    assertEquals(targetCalls, 1);
  });

  it("stops at the first gateway project-required rejection", async () => {
    let adapterCalls = 0;
    const definition = evalAgent({
      id: "eval:no-project",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First" },
        { id: "q2", input: "Second" },
      ]),
    });

    const error = (await assertRejects(
      () =>
        runEval(definition, {
          adapters: {
            agent: async () => {
              adapterCalls += 1;
              return await requestJson({
                url: `${new URL(getVeryfrontCloudBootstrap().apiBaseUrl).origin}/ai/v1/messages`,
                fetchImpl: () =>
                  Promise.resolve(
                    new Response(
                      JSON.stringify({
                        error: "A project is required to use Veryfront-managed AI inference",
                        code: "gateway_project_required",
                      }),
                      { status: 400, headers: { "Content-Type": "application/json" } },
                    ),
                  ),
                init: { method: "POST", body: "{}" },
                providerLabel: "veryfront-cloud",
                providerKind: "anthropic",
              }) as never;
            },
          },
        }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-project-required");
    assertEquals(adapterCalls, 1);
  });

  it("stops at the first Veryfront Cloud credential rejection", async () => {
    let adapterCalls = 0;
    const definition = evalAgent({
      id: "eval:rejected-credential",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First" },
        { id: "q2", input: "Second" },
      ]),
    });

    const error = (await assertRejects(
      () =>
        runEval(definition, {
          adapters: {
            agent: async () => {
              adapterCalls += 1;
              return await requestJson({
                url: `${new URL(getVeryfrontCloudBootstrap().apiBaseUrl).origin}/ai/v1/messages`,
                fetchImpl: () =>
                  Promise.resolve(new Response('{"error":"Unauthorized"}', { status: 401 })),
                init: { method: "POST", body: "{}" },
                providerLabel: "veryfront-cloud",
                providerKind: "anthropic",
              }) as never;
            },
          },
        }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-model-unauthorized");
    assertEquals(adapterCalls, 1);
  });

  it("stops at the first model request the egress guard blocks", async () => {
    let adapterCalls = 0;
    const definition = evalAgent({
      id: "eval:blocked-endpoint",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First" },
        { id: "q2", input: "Second" },
      ]),
    });

    const error = (await assertRejects(
      () =>
        runEval(definition, {
          adapters: {
            agent: async () => {
              adapterCalls += 1;
              return await blockedModelRequest() as never;
            },
          },
        }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-model-egress-blocked");
    assertEquals(
      error.detail,
      'Eval "eval:blocked-endpoint" stopped at its first refused model request: Veryfront blocked the request to the configured Veryfront API because its host resolves to a private network address',
    );
    assertEquals(adapterCalls, 1);
  });

  it("keeps a tool eval that calls a blocked private endpoint as a record failure", async () => {
    let adapterCalls = 0;
    const definition = evalTool({
      id: "eval:tool-private-endpoint",
      target: "tool:lookup",
      dataset: datasets.inline([
        { id: "q1", input: { q: "First" } },
        { id: "q2", input: { q: "Second" } },
      ]),
    });
    const blockedFetch = blockingGuardedFetch("https://internal.example", ["10.0.0.8"]);

    const report = await runEval(definition, {
      adapters: {
        tool: async () => {
          adapterCalls += 1;
          await blockedFetch("https://internal.example/lookup");
          return { output: "unreachable" };
        },
      },
    });

    assertEquals(adapterCalls, 2);
    assertEquals(report.records.map((record) => record.completed), [false, false]);
  });

  it("stops when an eval check is refused model access", async () => {
    let checkCalls = 0;
    const definition = evalAgent({
      id: "eval:check-blocked-endpoint",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First" },
        { id: "q2", input: "Second" },
      ]),
      check: async () => {
        checkCalls += 1;
        await blockedModelRequest();
      },
    });

    const error = (await assertRejects(
      () => runEval(definition, { adapters: { agent: async () => ({ text: "Paris" }) } }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-model-egress-blocked");
    assertEquals(checkCalls, 1);
  });

  it("contains a rejecting async progress listener", async () => {
    const definition = evalAgent({
      id: "eval:async-progress",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First" }]),
      metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
    });
    const seen: string[] = [];

    const report = await runEval(definition, {
      adapters: { agent: () => "Paris" },
      onProgress: (event) => {
        seen.push(event.type);
        return Promise.reject(new Error("listener failed"));
      },
    });
    // Let the rejected listener promises settle before the test ends.
    await new Promise((resolve) => setTimeout(resolve, 0));

    assertEquals(seen, ["eval-started", "record-started", "record-finished"]);
    assertEquals(report.summary.passed, 1);
  });

  it("stops before loading a cancelled eval", async () => {
    const controller = new AbortController();
    // Keep the expected reason rooted across Bun's AbortSignal garbage collection.
    const reason = new Error("run cancelled");
    controller.abort(reason);
    let loaded = false;
    const dataset = datasets.inline([{ id: "q1", input: "First" }]);
    dataset.load = async () => {
      loaded = true;
      return [];
    };
    const definition = evalAgent({
      id: "eval:cancelled",
      target: "agent:researcher",
      dataset,
    });
    Object.defineProperty(controller.signal, "throwIfAborted", {
      configurable: true,
      value: () => {
        throw undefined;
      },
    });
    const error = await assertRejects(
      () => runEval(definition, { signal: controller.signal, adapters: {} }),
      Error,
      "run cancelled",
    );
    assertStrictEquals(error, reason);
    assertEquals(loaded, false);
  });

  for (const recordTimeoutMs of [0, 1_000]) {
    it(`passes cancellation to the active case and stops later cases (timeout ${recordTimeoutMs})`, async () => {
      const controller = new AbortController();
      const started: string[] = [];
      let activeSignal: AbortSignal | undefined;
      const definition = evalAgent({
        id: "eval:cancel-mid-run",
        target: "agent:researcher",
        dataset: datasets.inline([
          { id: "q1", input: "First" },
          { id: "q2", input: "Second" },
        ]),
      });
      await assertRejects(
        () =>
          runEval(definition, {
            signal: controller.signal,
            recordTimeoutMs,
            adapters: {
              agent: ({ example, signal }) => {
                started.push(example.id);
                activeSignal = signal;
                controller.abort(new Error("run cancelled"));
                return { text: "Paris" };
              },
            },
          }),
        Error,
        "run cancelled",
      );
      assertEquals(started, ["q1"]);
      assertExists(activeSignal);
      assertEquals(activeSignal.aborted, true);
    });
  }

  it("reports progress for every record in dataset order", async () => {
    const definition = evalAgent({
      id: "eval:progress",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First" },
        { id: "q2", input: "Second" },
      ]),
      metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
    });
    const events: string[] = [];

    const report = await runEval(definition, {
      adapters: { agent: async ({ example }) => example.id === "q1" ? "Paris" : "Lyon" },
      onProgress: (event) => {
        events.push(
          event.type === "eval-started"
            ? `${event.type} ${event.evalId} total=${event.total}`
            : event.type === "record-started"
            ? `${event.type} ${event.recordId} ${event.index + 1}/${event.total}`
            : `${event.type} ${event.recordId} completed=${event.completed}`,
        );
        throw new Error("a failing progress listener must not affect the run");
      },
    });

    assertEquals(report.records.map((record) => record.completed), [true, true]);
    assertEquals(report.summary.failed, 1);
    assertEquals(events, [
      "eval-started eval:progress total=2",
      "record-started q1:1 1/2",
      "record-finished q1:1 completed=true",
      "record-started q2:1 2/2",
      "record-finished q2:1 completed=false",
    ]);
  });

  it("reports the whole case duration in progress, not just target execution", async () => {
    const slowMetric = metrics.answer.exactMatch().gate();
    slowMetric.evaluate = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { name: "answer.exactMatch", family: "answer", severity: "gate", pass: true };
    };
    const definition = evalAgent({
      id: "eval:case-duration",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First", reference: "Paris" }]),
      metrics: [slowMetric],
    });
    let reportedMs = 0;

    const report = await runEval(definition, {
      onProgress: (event) => {
        if (event.type === "record-finished") reportedMs = event.durationMs;
      },
      // The adapter reports its own duration, which covers the target alone.
      adapters: { agent: () => ({ text: "Paris", durationMs: 1 }) },
    });

    assertEquals(report.records[0]?.durationMs, 1);
    assertEquals(
      reportedMs >= 30 - TIMER_WAIT_TOLERANCE_MS,
      true,
      `progress duration ${reportedMs}ms must include grading`,
    );
  });

  it("fails a record whose metric stalls past the record timeout and keeps its target data", async () => {
    const metricSignals: AbortSignal[] = [];
    // Released at the end of the test so no promise outlives it.
    const releases: Array<() => void> = [];
    const stalled = metrics.answer.exactMatch().gate();
    stalled.evaluate = (_record, context) => {
      if (context?.signal) metricSignals.push(context.signal);
      return new Promise((resolve) => releases.push(() => resolve(stalledMetricResult)));
    };
    const definition = evalAgent({
      id: "eval:stalled-metric",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "First", reference: "Paris" },
        { id: "q2", input: "Second", reference: "Paris" },
      ]),
      metrics: [stalled],
    });
    const signals: AbortSignal[] = [];

    const report = await runEval(definition, {
      recordTimeoutMs: 50,
      adapters: {
        agent: ({ signal }) => {
          if (signal) signals.push(signal);
          return { text: "Paris", usage: { totalTokens: 7 } };
        },
      },
    });

    assertEquals(report.records.map((record) => record.error), [
      'Eval "eval:stalled-metric" case "q1" did not finish within 0.05s.',
      'Eval "eval:stalled-metric" case "q2" did not finish within 0.05s.',
    ]);
    assertEquals(report.summary.failed, 2);
    assertEquals(signals.map((signal) => signal.aborted), [true, true]);
    assertEquals(metricSignals.map((signal) => signal.aborted), [true, true]);
    assertEquals(report.records.map((record) => record.output), [
      { text: "Paris" },
      { text: "Paris" },
    ]);
    assertEquals(report.records.map((record) => record.usage.totalTokens), [7, 7]);
    assertEquals(report.records.map((record) => record.metrics), [[], []]);
    for (const release of releases) release();
  });

  it("starts no grading work once a target rejects at the record deadline", async () => {
    const evaluated: string[] = [];
    let checks = 0;
    const lateMetric = metrics.answer.exactMatch().gate();
    lateMetric.evaluate = (record) => {
      evaluated.push(record.exampleId);
      return { name: "answer.exactMatch", family: "answer", severity: "gate", pass: true };
    };
    const definition = evalAgent({
      id: "eval:aborted-target",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First" }]),
      metrics: [lateMetric],
      check() {
        checks += 1;
      },
    });

    const report = await runEval(definition, {
      recordTimeoutMs: 20,
      adapters: {
        // A target that honors the signal rejects as soon as the deadline passes.
        agent: ({ signal }) =>
          new Promise((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
    });
    // Give the abandoned record a chance to run any grading it would still start.
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertEquals(
      report.records[0]?.error,
      'Eval "eval:aborted-target" case "q1" did not finish within 0.02s.',
    );
    assertEquals(evaluated, []);
    assertEquals(checks, 0);
  });

  it("does not execute a tool when its input mapper outlives the record deadline", async () => {
    let mapperSignal: AbortSignal | undefined;
    let executions = 0;
    const definition = evalTool({
      id: "eval:slow-input",
      target: "tool:lookup",
      dataset: datasets.inline([{ id: "q1", input: { query: "one" } }]),
      input: (example, context) => {
        mapperSignal = context?.signal;
        // Resolves after the deadline, the way an I/O-bound mapper would.
        return new Promise((resolve) => setTimeout(() => resolve(example.input), 40));
      },
    });

    const report = await runEval(definition, {
      recordTimeoutMs: 20,
      adapters: {
        tool: () => {
          executions += 1;
          return { output: { ok: true } };
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    assertEquals(
      report.records[0]?.error,
      'Eval "eval:slow-input" case "q1" did not finish within 0.02s.',
    );
    assertEquals(mapperSignal?.aborted, true);
    assertEquals(executions, 0);
  });

  for (const stage of ["mapper", "tool", "metric", "check"]) {
    it(`fails a tool case when synchronous ${stage} work delays the timer`, async () => {
      const originalNow = performance.now;
      let clock = 0;
      const steps: string[] = [];
      let signal: AbortSignal | undefined;
      const visit = (step: string) => {
        steps.push(step);
        if (step === stage) clock += 25_000;
      };
      const metric = metrics.answer.jsonMatch().gate();
      metric.evaluate = () => {
        visit("metric");
        return { name: metric.name, family: metric.family, severity: "gate", pass: true };
      };
      const definition = evalTool({
        id: "eval:late",
        target: "tool:shout",
        dataset: datasets.inline([{ id: "one", input: "one" }]),
        input(example, context) {
          signal = context?.signal;
          visit("mapper");
          return { text: example.input };
        },
        metrics: [metric],
        check() {
          visit("check");
        },
      });
      try {
        performance.now = () => clock;
        const report = await runEval(definition, {
          recordTimeoutMs: 25_000,
          adapters: {
            tool: () => {
              visit("tool");
              return { output: "ONE" };
            },
          },
        });
        const record = report.records[0];
        assertExists(record);
        assertEquals(record.error, 'Eval "eval:late" case "one" did not finish within 25s.');
        assertEquals(record.completed, false);
        assertEquals(signal?.aborted, true);
        assertEquals(record.metrics, []);
        assertEquals(record.output, stage === "mapper" || stage === "tool" ? undefined : "ONE");
        const stages = ["mapper", "tool", "metric", "check"];
        assertEquals(steps, stages.slice(0, stages.indexOf(stage) + 1));
      } finally {
        performance.now = originalNow;
      }
    });
  }

  it("keeps the target duration when grading times out", async () => {
    let releaseMetric: (() => void) | undefined;
    const stalled = metrics.answer.exactMatch().gate();
    stalled.evaluate = () =>
      new Promise((resolve) => {
        releaseMetric = () => resolve(stalledMetricResult);
      });
    const definition = evalAgent({
      id: "eval:target-duration",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First", reference: "Paris" }]),
      metrics: [stalled],
    });
    let progressMs = 0;

    const report = await runEval(definition, {
      recordTimeoutMs: 40,
      onProgress: (event) => {
        if (event.type === "record-finished") progressMs = event.durationMs;
      },
      adapters: { agent: () => ({ text: "Paris", durationMs: 7 }) },
    });
    releaseMetric?.();

    // The record keeps the adapter's target measure, as a graded record does.
    assertEquals(report.records[0]?.durationMs, 7);
    assertEquals(report.records[0]?.completed, false);
    assertEquals(
      progressMs >= 40 - TIMER_WAIT_TOLERANCE_MS,
      true,
      `progress duration ${progressMs}ms covers the wait`,
    );
  });

  for (const stage of ["mapper", "grading"]) {
    it(`counts stalled ${stage} work only against its own hosted tool run`, async () => {
      const stalled = Promise.withResolvers<void>();
      const mapped: string[] = [];
      const definition = evalTool({
        id: "eval:stalled",
        target: "tool:echo",
        dataset: datasets.inline([{ id: "q1", input: "one", expectedOutcome: "error" }]),
        repetitions: 2,
        input(example) {
          mapped.push(example.id);
          return stage === "mapper" ? stalled.promise : example.input;
        },
        check() {
          if (stage === "grading") return stalled.promise;
        },
      });
      const adapters = { tool: () => ({ output: "ONE" }) };
      try {
        const report = await runHostedEval(definition, { adapters, recordTimeoutMs: 30 });
        assertEquals(report.summary.failed, 2);
        assertEquals(mapped, ["q1"]);
        assertEquals(report.records[0]?.output, stage === "grading" ? "ONE" : undefined);
        assertEquals(report.records[1]?.repetition, 2);
        assertEquals(report.records[1]?.expectedOutcome, "error");
        assertEquals(report.records[1]?.durationMs, 0);
        assertEquals(report.records[1]?.trace.toolCalls, []);
        const other = evalTool({
          id: "eval:other",
          target: "tool:echo",
          dataset: datasets.inline([{ id: "q2", input: "one" }]),
        });
        const independent = await runHostedEval(other, { adapters, recordTimeoutMs: 30 });
        assertEquals(independent.summary.passed, 1);
      } finally {
        stalled.resolve();
      }
    });
  }

  it("frees hosted tool capacity after a mapper honors cancellation", async () => {
    const definition = evalTool({
      id: "eval:cooperative",
      target: "tool:echo",
      dataset: datasets.inline([{ id: "q1", input: "one" }, { id: "q2", input: "two" }]),
      input(example, context) {
        if (example.id === "q2") return example.input;
        return new Promise((_, reject) => {
          context?.signal?.addEventListener("abort", () => reject(context.signal?.reason), {
            once: true,
          });
        });
      },
    });
    const report = await runHostedEval(definition, {
      recordTimeoutMs: 30,
      adapters: { tool: ({ input }) => ({ output: input }) },
    });
    assertEquals(report.summary.failed, 1);
    assertEquals(report.records[1]?.output, "two");
  });

  it("keeps a second hosted worker available when the first tool stays pending", async () => {
    const stalled = Promise.withResolvers<{ output: string }>();
    const calls: string[] = [];
    const definition = evalTool({
      id: "eval:concurrent-tools",
      target: "tool:echo",
      dataset: datasets.inline(["a", "b", "c", "d"].map((id) => ({ id, input: id }))),
    });
    try {
      const report = await runHostedEval(definition, {
        concurrency: 2,
        recordTimeoutMs: 30,
        adapters: {
          tool: ({ example, signal }) => {
            calls.push(example.id);
            if (example.id === "a") return stalled.promise;
            if (example.id === "b") {
              return new Promise<never>((_, reject) => {
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
            return { output: example.id };
          },
        },
      });
      assertEquals(calls, ["a", "b", "c", "d"]);
      assertEquals(report.summary.failed, 2);
      assertEquals(report.records.map((record) => record.output), [undefined, undefined, "c", "d"]);
    } finally {
      stalled.resolve({ output: "late" });
    }
  });

  it("stops waiting for tool cleanup when the hosted run is cancelled", async () => {
    const controller = new AbortController();
    const stalled = Promise.withResolvers<{ output: string }>();
    const definition = evalTool({
      id: "eval:cancel-cleanup",
      target: "tool:echo",
      dataset: datasets.inline([{ id: "q1", input: "one" }, { id: "q2", input: "two" }]),
    });
    const started: string[] = [];
    try {
      await assertRejects(
        () =>
          runHostedEval(definition, {
            signal: controller.signal,
            recordTimeoutMs: 30,
            adapters: { tool: () => stalled.promise },
            onProgress(event) {
              if (event.type === "record-started") started.push(event.exampleId);
              if (event.type === "record-finished") {
                queueMicrotask(() => controller.abort(new Error("cancel cleanup")));
              }
            },
          }),
        Error,
        "cancel cleanup",
      );
      assertEquals(started, ["q1"]);
    } finally {
      stalled.resolve({ output: "late" });
    }
  });

  it("keeps advancing local tool evals after a record times out", async () => {
    const stalled = Promise.withResolvers<{ output: string }>();
    const definition = evalTool({
      id: "eval:local",
      target: "tool:echo",
      dataset: datasets.inline([{ id: "q1", input: "one" }, { id: "q2", input: "two" }]),
    });
    try {
      const report = await runEval(definition, {
        recordTimeoutMs: 30,
        adapters: { tool: ({ input }) => input === "one" ? stalled.promise : { output: input } },
      });
      assertEquals(report.summary.failed, 1);
      assertEquals(report.records[1]?.output, "two");
    } finally {
      stalled.resolve({ output: "late" });
    }
  });

  it("keeps the mapped tool input when the tool times out", async () => {
    let releaseTool: (() => void) | undefined;
    const definition = evalTool({
      id: "eval:tool-timeout",
      target: "tool:lookup",
      dataset: datasets.inline([{ id: "q1", input: { orderId: "A1" } }]),
      input: (example) => ({ mapped: (example.input as { orderId: string }).orderId }),
    });

    const report = await runEval(definition, {
      recordTimeoutMs: 30,
      adapters: {
        tool: () =>
          new Promise((resolve) => {
            releaseTool = () => resolve({ output: { late: true } });
          }),
      },
    });
    releaseTool?.();

    assertEquals(report.records[0]?.executionInput, { mapped: "A1" });
    assertEquals(report.records[0]?.completed, false);
    assertEquals(
      report.records[0]?.error,
      'Eval "eval:tool-timeout" case "q1" did not finish within 0.03s.',
    );
  });

  it("passes the record signal to a stalled check", async () => {
    let checkSignal: AbortSignal | undefined;
    let releaseCheck: (() => void) | undefined;
    const definition = evalAgent({
      id: "eval:stalled-check",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First" }]),
      check({ signal }) {
        checkSignal = signal;
        return new Promise<void>((resolve) => {
          releaseCheck = resolve;
        });
      },
    });

    const report = await runEval(definition, {
      recordTimeoutMs: 50,
      adapters: { agent: () => "Paris" },
    });

    assertEquals(
      report.records[0]?.error,
      'Eval "eval:stalled-check" case "q1" did not finish within 0.05s.',
    );
    assertEquals(checkSignal?.aborted, true);
    releaseCheck?.();
  });

  it("rejects a record timeout outside the timer range", async () => {
    const definition = evalAgent({
      id: "eval:bad-timeout",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First" }]),
    });

    for (const recordTimeoutMs of [-1, Number.POSITIVE_INFINITY, 2 ** 31]) {
      const error = await assertRejects(
        () => runEval(definition, { recordTimeoutMs, adapters: { agent: async () => "ok" } }),
      ) as Error;
      assertEquals(error.message.includes("Eval record timeout must be finite"), true);
    }
  });

  it("stops when a judge metric is refused model access", async () => {
    const denial = await createGatewayCreditDenial();
    const judge = metrics.answer.exactMatch().gate();
    judge.evaluate = () => Promise.reject(denial);
    const definition = evalAgent({
      id: "eval:judge-no-model-access",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First", reference: "Paris" }]),
      metrics: [judge],
    });

    const error = (await assertRejects(
      () => runEval(definition, { adapters: { agent: async () => ({ text: "Paris" }) } }),
      VeryfrontError,
    )) as VeryfrontError;

    assertEquals(error.slug, "eval-model-access-denied");
  });

  it("attributes a check that throws on a failed target output to the target failure", async () => {
    const definition = evalAgent({
      id: "eval:check-after-target-failure",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "First" }]),
      check({ record }) {
        // A fixed message keeps the assertion independent of each engine's
        // JSON.parse wording.
        if (!(record.output as { text?: string } | undefined)?.text) {
          throw new Error("output is not valid JSON");
        }
      },
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => {
          throw new Error("upstream unavailable");
        },
      },
    });

    assertEquals(
      report.records[0]?.error,
      "upstream unavailable; Eval check could not evaluate the failed target output: output is not valid JSON",
    );
  });

  it("contains hostile adapter throws as structured record failures", async () => {
    const definition = evalAgent({
      id: "eval:hostile-adapter-error",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => {
          throw createUnprintableThrownValue();
        },
      },
    });

    assertEquals(report.records[0]?.completed, false);
    assertEquals(report.records[0]?.error, "[unprintable thrown value]");
  });

  it("contains hostile metric and check throws as structured evaluation failures", async () => {
    const hostileMetric = metrics.answer.exactMatch().gate();
    hostileMetric.evaluate = () => {
      throw createUnprintableThrownValue();
    };
    const definition = evalAgent({
      id: "eval:hostile-evaluation-errors",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [hostileMetric],
      check() {
        throw createUnprintableThrownValue();
      },
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
    });

    assertEquals(report.records[0]?.completed, false);
    assertEquals(
      report.records[0]?.error,
      "Metric evaluation failed: [unprintable thrown value]; Eval check failed: [unprintable thrown value]",
    );
  });

  it("normalizes revoked trace arrays into structured adapter failures", async () => {
    const definition = evalAgent({
      id: "eval:revoked-trace",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
    });
    const revokedEvents = Proxy.revocable([], {});
    revokedEvents.revoke();

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({
          text: "Paris",
          trace: { events: revokedEvents.proxy },
        }),
      },
    });

    assertEquals(report.records[0]?.completed, false);
    assertEquals(report.records[0]?.error, "Eval adapter trace events must be an array");
  });

  it("emits eval result and duration metrics through the runtime metrics API", async () => {
    const counterCalls: unknown[] = [];
    const histogramCalls: unknown[] = [];

    setGlobalMetricsAPI({
      getMeter() {
        return {
          createCounter(name: string) {
            return {
              add(value: number, attributes?: Record<string, unknown>) {
                counterCalls.push({ name, value, attributes });
              },
            };
          },
          createHistogram(name: string) {
            return {
              record(value: number, attributes?: Record<string, unknown>) {
                histogramCalls.push({ name, value, attributes });
              },
            };
          },
          createUpDownCounter() {
            return { add() {} };
          },
          createObservableGauge() {
            return { addCallback() {} };
          },
        };
      },
    } as MetricsAPI);

    const definition = evalAgent({
      id: "metrics-smoke-runtime",
      target: "agent:researcher",
      dataset: datasets.inline([
        { id: "q1", input: "France capital?", reference: "Paris" },
      ]),
      metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
    });

    await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris", durationMs: 1558 }),
      },
    });

    assertEquals(counterCalls, [
      {
        name: "vf_eval_result_total",
        value: 1,
        attributes: {
          eval_id: "metrics-smoke-runtime",
          target_kind: "agent",
          metric: "answer.contains",
          family: "answer",
          severity: "gate",
          outcome: "pass",
        },
      },
    ]);
    assertEquals(histogramCalls, [
      {
        name: "vf_eval_duration_ms",
        value: 1558,
        attributes: {
          eval_id: "metrics-smoke-runtime",
          target_kind: "agent",
          metric: "duration",
          outcome: "pass",
        },
      },
    ]);
  });

  it("exports completed reports through selected eval report exporters", async () => {
    const registry = createEvalReportExporterRegistry();
    const exportedReports: unknown[] = [];

    registry.register({
      id: "capture",
      export(report, context) {
        exportedReports.push({ report, context });
        return {
          externalRunId: "capture-run-1",
          url: "https://evals.example.test/runs/capture-run-1",
        };
      },
    });

    const definition = evalAgent({
      id: "eval:export",
      target: "agent:researcher",
      dataset: datasets.inline([
        {
          id: "q1",
          input: { prompt: "France capital?", secret: "private" },
          reference: "Paris",
          metadata: { dataset: "smoke", tenantId: "tenant-private" },
        },
      ]),
      metrics: [metrics.answer.exactMatch().gate()],
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
      export: {
        registry,
        exporterIds: ["capture", "missing"],
        context: {
          projectReference: "docs-agent",
          sourcePath: "evals/export.eval.ts",
          redaction: { metadataAllowlist: ["dataset"] },
        },
      },
    });

    assertEquals(report.exports, [
      {
        exporterId: "capture",
        ok: true,
        receipt: {
          externalRunId: "capture-run-1",
          url: "https://evals.example.test/runs/capture-run-1",
        },
      },
      {
        exporterId: "missing",
        ok: false,
        error: 'No EvalReportExporter registered for "missing".',
      },
    ]);
    assertEquals(exportedReports.length, 1);
    const exported = exportedReports[0] as {
      report: { records: Array<{ input: unknown; reference?: unknown; metadata: unknown }> };
      context: unknown;
    };
    assertEquals(exported.report.records[0]?.input, "[redacted]");
    assertEquals(exported.report.records[0]?.reference, "[redacted]");
    assertEquals(exported.report.records[0]?.metadata, { dataset: "smoke" });
    assertEquals(exported.context, {
      projectReference: "docs-agent",
      sourcePath: "evals/export.eval.ts",
      redaction: { metadataAllowlist: ["dataset"] },
    });
  });

  it("contains hostile exporter registry throws as structured export failures", async () => {
    const registry = createEvalReportExporterRegistry();
    registry.get = () => {
      throw createUnprintableThrownValue();
    };
    const definition = evalAgent({
      id: "eval:hostile-exporter-error",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
    });

    const report = await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
      export: {
        registry,
        exporterIds: ["hostile"],
      },
    });

    assertEquals(report.exports, [{
      exporterId: "hostile",
      ok: false,
      error: "[unprintable thrown value]",
    }]);
  });

  it("adds the active runtime trace context to eval report exports", async () => {
    const registry = createEvalReportExporterRegistry();
    const exportedContexts: unknown[] = [];

    registry.register({
      id: "capture",
      export(_report, context) {
        exportedContexts.push(context);
      },
    });

    setGlobalActiveSpanAccessor({
      getActiveSpan: () => ({
        spanContext: () => ({
          traceId: "trace-1234567890abcdef1234567890abcdef",
          spanId: "span-1234567890",
          traceFlags: 1,
        }),
      } as Span),
      getSpan: () => undefined,
    });

    const definition = evalAgent({
      id: "eval:trace-export",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [metrics.answer.exactMatch().gate()],
    });

    await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
      export: {
        registry,
        exporterIds: ["capture"],
        context: {
          projectReference: "docs-agent",
        },
      },
    });

    assertEquals(exportedContexts, [
      {
        projectReference: "docs-agent",
        trace: {
          traceId: "trace-1234567890abcdef1234567890abcdef",
          spanId: "span-1234567890",
        },
      },
    ]);
  });

  it("suppresses an inactive all-zero span context from eval report exports", async () => {
    const registry = createEvalReportExporterRegistry();
    const exportedContexts: unknown[] = [];

    registry.register({
      id: "capture",
      export(_report, context) {
        exportedContexts.push(context);
      },
    });

    setGlobalActiveSpanAccessor({
      getActiveSpan: () => ({
        spanContext: () => ({
          traceId: "0".repeat(32),
          spanId: "0".repeat(16),
          traceFlags: 0,
        }),
      } as Span),
      getSpan: () => undefined,
    });

    const definition = evalAgent({
      id: "eval:inactive-trace-export",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [metrics.answer.exactMatch().gate()],
    });

    await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
      export: {
        registry,
        exporterIds: ["capture"],
        context: {
          projectReference: "docs-agent",
        },
      },
    });

    assertEquals(
      exportedContexts,
      [{ projectReference: "docs-agent" }],
      "an all-zero span context is not exported as a trace",
    );
  });

  it("preserves explicit eval report export trace context", async () => {
    const registry = createEvalReportExporterRegistry();
    const exportedContexts: unknown[] = [];

    registry.register({
      id: "capture",
      export(_report, context) {
        exportedContexts.push(context);
      },
    });

    setGlobalActiveSpanAccessor({
      getActiveSpan: () => ({
        spanContext: () => ({
          traceId: "active-trace",
          spanId: "active-span",
          traceFlags: 1,
        }),
      } as Span),
      getSpan: () => undefined,
    });

    const definition = evalAgent({
      id: "eval:explicit-trace-export",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?", reference: "Paris" }]),
      metrics: [metrics.answer.exactMatch().gate()],
    });

    await runEval(definition, {
      adapters: {
        agent: async () => ({ text: "Paris" }),
      },
      export: {
        registry,
        exporterIds: ["capture"],
        context: {
          trace: {
            traceId: "explicit-trace",
            spanId: "explicit-span",
            parentSpanId: "explicit-parent",
          },
        },
      },
    });

    assertEquals(exportedContexts, [
      {
        trace: {
          traceId: "explicit-trace",
          spanId: "explicit-span",
          parentSpanId: "explicit-parent",
        },
      },
    ]);
  });
});

describe("expected error outcomes", () => {
  it("bounds thrown and returned grading diagnostics on hosted tool records only", async () => {
    const oversized = "\n".repeat(524_288);
    const metric = metrics.answer.exactMatch().gate();
    metric.evaluate = (record) => {
      if (record.exampleId === "metric") throw new Error(oversized);
      return {
        name: metric.name,
        family: metric.family,
        severity: metric.severity,
        pass: true,
        explanation: record.exampleId === "returned" ? oversized : "ok",
      };
    };
    const definition = evalTool({
      target: "tool:test",
      dataset: ["metric", "returned", "check", "next"].map((id) => ({ id, input: {} })),
      metrics: [metric],
      check({ record }) {
        if (record.exampleId === "check") throw new Error(oversized);
      },
    });
    const adapters = { tool: () => ({ output: "ok" }) };
    const hosted = await runHostedEval(definition, { adapters });
    assertEquals(hosted.summary.failed, 3);
    for (const record of hosted.records.slice(0, 3)) {
      assertEquals(record.completed, false);
      assertEquals(record.error?.includes("over the limit of 1048576 bytes"), true);
      assertEquals(record.error?.includes(oversized), false);
      if (record.exampleId !== "check") {
        assertEquals(record.metrics?.[0]?.pass, false);
        assertEquals(record.metrics?.[0]?.explanation === record.error, true);
      }
    }
    assertEquals(hosted.records[3]?.completed, true);
    const local = await runEval(definition, { adapters });
    assertEquals(local.summary.failed, 2);
    assertEquals(local.records[0]?.metrics?.[0]?.explanation?.includes(oversized), true);
    assertEquals(local.records[1]?.metrics?.[0]?.explanation === oversized, true);
    assertEquals(local.records[2]?.error?.includes(oversized), true);
  });

  it("bounds combined errors when grading a limit-sized tool error fails or times out", async () => {
    const boundary = "é".repeat(524_287);
    const originalNow = performance.now;
    let clock = 0;
    const definition = evalTool({
      target: "tool:test",
      dataset: ["combined", "timeout"].map((id) => ({
        id,
        input: {},
        expectedOutcome: "error" as const,
      })),
      check({ record }) {
        if (record.exampleId === "combined") throw new Error("failed check");
        clock += 25_000;
      },
    });
    try {
      performance.now = () => clock;
      const report = await runHostedEval(definition, {
        recordTimeoutMs: 25_000,
        adapters: {
          tool: () => ({ output: undefined, outcome: "error", error: boundary }),
        },
      });
      assertEquals(report.summary.failed, 2);
      for (const record of report.records) {
        assertEquals(record.trace.toolCalls[0]?.error === boundary, true);
        assertEquals(record.outcome, undefined);
        assertEquals(record.error?.includes(boundary), false);
      }
      assertEquals(report.records[0]?.error?.includes("over the limit"), true);
      assertEquals(report.records[1]?.error?.includes("did not finish within 25s"), true);
    } finally {
      performance.now = originalNow;
    }
  });

  it("fails an oversized hosted tool diagnostic even when an error is expected", async () => {
    // Two JSON quotes and 524,287 two-byte characters fill exactly 1 MiB.
    const boundary = "é".repeat(524_287);
    const oversized = boundary + "!";
    const graded: number[] = [];
    const definition = evalTool({
      target: "tool:test",
      dataset: ["boundary", "oversized", "thrown"].map((id) => ({
        id,
        input: {},
        expectedOutcome: "error" as const,
      })),
      check({ record }) {
        graded.push(record.error?.length ?? 0);
      },
    });
    const adapters = {
      tool: ({ example }: { example: { id: string } }) => {
        if (example.id === "thrown") throw new Error(oversized);
        return {
          output: undefined,
          outcome: "error" as const,
          error: example.id === "boundary" ? boundary : oversized,
        };
      },
    };
    const hosted = await runHostedEval(definition, { adapters });
    assertEquals(hosted.summary.failed, 2);
    assertEquals(hosted.records[0]?.error === boundary, true);
    for (const record of hosted.records.slice(1)) {
      assertEquals(record.outcome, undefined);
      assertEquals(
        record.error,
        "Tool error message is 1048577 bytes, over the limit of 1048576 bytes",
      );
      assertEquals(record.trace.toolCalls[0]?.error, record.error);
    }
    assertEquals(graded, hosted.records.map((record) => record.error?.length));
    const local = await runEval(definition, { adapters });
    assertEquals(local.summary.failed, 1);
    assertEquals(local.records[1]?.error === oversized, true);
  });

  it("passes a declared terminal error and keeps its error and trace", async () => {
    const definition = evalAgent({
      target: "agent:test",
      dataset: [{ id: "invalid-reference", input: "invalid", expectedOutcome: "error" }],
      check({ record }) {
        assertEquals(record.error, "Invalid reference");
      },
    });
    const report = await runEval(definition, {
      adapters: {
        agent: () => ({ completed: false, outcome: "error", error: "Invalid reference" }),
      },
    });
    assertEquals(report.summary.passed, 1);
    assertEquals(report.summary.gateFailures, []);
    assertEquals(report.records[0]?.completed, false);
    assertEquals(report.records[0]?.error, "Invalid reference");
  });
});

describe("expected outcome gates", () => {
  for (const targetKind of ["agent", "tool"] as const) {
    it(`keeps ${targetKind} success, infrastructure, and grading failures strict`, async () => {
      const define = targetKind === "agent" ? evalAgent : evalTool;
      const results = [
        { completed: true },
        { completed: false, error: "Connection failed" },
        { completed: false },
        { completed: false, error: "Invalid input", outcome: "error" as const },
        { completed: true, outcome: "error" as const },
        { outcome: "error" as const },
      ];
      for (const [index, result] of results.entries()) {
        for (const expectedOutcome of [undefined, "success", "error"] as const) {
          const definition = define({
            target: "test",
            dataset: [{ id: "case", input: {}, expectedOutcome }],
          });
          const report = await runEval(definition, {
            adapters: { [targetKind]: () => ({ output: {}, ...result }) },
          });
          if (index === 5) assertEquals(report.records[0]?.completed, false);
          assertEquals(
            report.summary.passed,
            expectedOutcome === "error" ? Number(index === 3 || index === 5) : Number(index === 0),
          );
        }
      }
      for (const grading of ["assertion", "check-throw", "metric-throw", "timeout"] as const) {
        const definition = define({
          target: "test",
          dataset: [{ id: "case", input: {}, expectedOutcome: "error" }],
          metrics: grading === "metric-throw"
            ? [{
              ...metrics.answer.exactMatch().soft(),
              evaluate() {
                throw new Error("Grading failed");
              },
            }]
            : [],
          async check({ expect, signal }) {
            if (grading === "assertion") expect.completed().gate();
            if (grading === "check-throw") throw new Error("Grading failed");
            if (grading === "timeout") {
              assertExists(signal);
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          },
        });
        const report = await runEval(definition, {
          recordTimeoutMs: grading === "timeout" ? 5 : undefined,
          adapters: {
            [targetKind]: () => ({
              output: {},
              completed: false,
              outcome: "error",
              error: "Invalid input",
            }),
          },
        });
        assertEquals(report.summary.failed, 1, grading);
      }
    });
  }
});

describe("expected outcome review regressions", () => {
  it("marks outcome-only direct tool traces as failed for behavior gates", async () => {
    const report = await runEval(
      evalTool({
        target: "tool:test",
        dataset: [{ id: "negative", input: {}, expectedOutcome: "error" }],
        check({ expect }) {
          expect.noFailedTools().gate();
        },
      }),
      { adapters: { tool: () => ({ output: {}, outcome: "error" }) } },
    );
    assertEquals(report.records[0]?.trace.toolCalls[0]?.status, "error");
    assertEquals(report.records[0]?.checks?.[0]?.pass, false);
    assertEquals(report.summary.failed, 1);
  });

  for (const targetKind of ["agent", "tool"] as const) {
    it(`preserves the ${targetKind} expectation when the target times out`, async () => {
      const define = targetKind === "agent" ? evalAgent : evalTool;
      const report = await runEval(
        define({
          target: "test",
          dataset: [{ id: "negative", input: {}, expectedOutcome: "error" }],
        }),
        {
          recordTimeoutMs: 5,
          adapters: { [targetKind]: () => new Promise(() => {}) },
        },
      );
      assertEquals(report.records[0]?.expectedOutcome, "error");
      assertEquals(report.records[0]?.outcome, undefined);
      assertEquals(report.summary.failed, 1);
    });
  }
});
