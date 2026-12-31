import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type EvalMetric, type EvalRecord, type EvalToolCall, metrics } from "veryfront/eval";

function createRecord(overrides: Partial<EvalRecord> = {}): EvalRecord {
  return {
    id: "record-1",
    evalId: "eval:answers",
    exampleId: "q1",
    repetition: 1,
    input: "What is the capital of France?",
    output: { text: "Paris" },
    reference: "Paris",
    metadata: {},
    trace: { events: [], toolCalls: [] },
    usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, costCredits: 0.01 },
    durationMs: 42,
    completed: true,
    ...overrides,
  };
}

describe("eval/metrics", () => {
  it("evaluates deterministic answer metrics", async () => {
    const exact = metrics.answer.exactMatch().gate();
    const contains = metrics.answer.contains({ text: "Par" }).soft();
    const regex = metrics.answer.regex({ pattern: "^Par" }).gate();
    const jsonMatch = metrics.answer.jsonMatch({ expected: { city: "Paris" } }).gate();

    assertEquals(await exact.evaluate(createRecord()), {
      name: "answer.exactMatch",
      family: "answer",
      severity: "gate",
      score: 1,
      pass: true,
      label: "Answer matches the reference exactly",
    });
    assertEquals((await contains.evaluate(createRecord())).pass, true);
    assertEquals(
      (await metrics.answer.contains({ text: "paris" }).gate().evaluate(createRecord())).pass,
      true,
      "contains is case-insensitive by default",
    );
    assertEquals(
      (await metrics.answer.contains({ text: "paris", caseSensitive: true }).gate().evaluate(
        createRecord(),
      )).pass,
      false,
      "caseSensitive:true makes the match exact",
    );
    const missing = await metrics.answer.contains({ text: "Berlin" }).gate().evaluate(
      createRecord(),
    );
    assertEquals(missing.pass, false, "a missing substring does not match");
    assertEquals(missing.score, 0, "a missing substring scores 0");
    assertEquals((await regex.evaluate(createRecord())).pass, true);
    assertEquals(
      (await jsonMatch.evaluate(createRecord({ output: { json: { city: "Paris" } } }))).pass,
      true,
    );
  });

  it("matches strict JSON emitted as agent text", async () => {
    const jsonMatch = metrics.answer.jsonMatch().gate();
    const reference = {
      claimed_elsewhere: 2,
      failed: 0,
      succeeded: 1,
    };

    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: {
          text: '{"succeeded":1,"claimed_elsewhere":2,"failed":0}',
        },
        reference,
      }))).pass,
      true,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: { text: JSON.stringify(reference, null, 2) },
        reference,
      }))).pass,
      true,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: {
          text: '{"succeeded":1,"claimed_elsewhere":2,"failed":0}',
        },
        reference: JSON.stringify(reference),
      }))).pass,
      true,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: { text: '"not-json"' },
        reference: "not-json",
      }))).pass,
      true,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: {
          text: '```json\n{"succeeded":1,"claimed_elsewhere":2,"failed":0}\n```',
        },
        reference,
      }))).pass,
      false,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: {
          text: 'Result: {"succeeded":1,"claimed_elsewhere":2,"failed":0}',
        },
        reference,
      }))).pass,
      false,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: { text: "not-json" },
        reference: "not-json",
      }))).pass,
      false,
    );

    const explicitString = metrics.answer.jsonMatch({ expected: "null" }).gate();
    assertEquals(
      (await explicitString.evaluate(createRecord({ output: { json: "null" } }))).pass,
      true,
    );

    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: "not-json",
        reference: "not-json",
      }))).pass,
      true,
    );
  });

  it("ignores inherited json adapter values", async () => {
    const jsonMatch = metrics.answer.jsonMatch({ expected: { status: "ok" } }).gate();
    const output = Object.assign(
      Object.create({ json: { status: "ok" } }) as Record<string, unknown>,
      { text: "not-json" },
    );

    assertEquals(
      (await jsonMatch.evaluate(createRecord({ output }))).pass,
      false,
    );
    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: Object.create({ text: '{"status":"ok"}' }) as Record<string, unknown>,
      }))).pass,
      false,
    );
  });

  it("preserves __proto__ keys during JSON comparison", async () => {
    const jsonMatch = metrics.answer.jsonMatch({ expected: {} }).gate();

    assertEquals(
      (await jsonMatch.evaluate(createRecord({
        output: { text: '{"__proto__":{"polluted":true}}' },
      }))).pass,
      false,
    );
  });

  it("evaluates agent and operations metrics", async () => {
    const noFailedTools = metrics.agent.noFailedTools().gate();
    const latency = metrics.ops.latency({ maxMs: 100 }).budget();
    const tokens = metrics.ops.tokens({ maxTotal: 20 }).budget();

    assertEquals((await noFailedTools.evaluate(createRecord())).pass, true);
    assertEquals(
      (await noFailedTools.evaluate(createRecord({
        trace: {
          events: [],
          toolCalls: [{ name: "search", status: "error", error: "timeout" }],
        },
      }))).pass,
      false,
    );
    assertEquals((await latency.evaluate(createRecord())).pass, true);
    assertEquals((await tokens.evaluate(createRecord())).pass, true);
  });

  it("fails operational budgets when measurements exceed the configured limits", async () => {
    const slow = await metrics.ops.latency({ maxMs: 10 }).budget().evaluate(createRecord());
    assertEquals(slow.pass, false, "a 42ms run must fail a maxMs of 10");
    assertEquals(
      slow.explanation,
      "Expected at most 10 ms, but the run took 42 ms.",
      "an over-budget failure is measured, not missing",
    );
    assertEquals(
      slow.evidence,
      { durationMs: 42, maxMs: 10 },
      "evidence carries the violated budget",
    );

    const unmeasured = await metrics.ops.latency({ maxMs: 100 }).budget().evaluate(
      createRecord({ durationMs: Number.NaN }),
    );
    assertEquals(unmeasured.pass, false, "an unmeasured duration fails closed");
    assertEquals(
      unmeasured.explanation,
      "Eval duration was not measured.",
      "an unmeasured duration is reported as missing",
    );

    const overTotal = await metrics.ops.tokens({ maxTotal: 10 }).budget().evaluate(createRecord());
    assertEquals(overTotal.pass, false, "16 total tokens must fail a maxTotal of 10");
    assertEquals(
      overTotal.explanation,
      "Expected at most 10 total tokens, but the run used 16.",
      "an over-limit failure is measured, not missing",
    );
    assertEquals(
      overTotal.evidence?.limits,
      { maxTotal: 10 },
      "evidence must carry the violated limit",
    );

    const overSplit = await metrics.ops.tokens({ maxInput: 1, maxOutput: 1 }).budget().evaluate(
      createRecord(),
    );
    assertEquals(overSplit.pass, false, "12 input and 4 output tokens must fail limits of 1");
  });

  it("fails operational budgets closed when required measurements are missing", async () => {
    const record = createRecord({ usage: {} });

    const tokens = await metrics.ops.tokens({ maxTotal: 20 }).budget().evaluate(record);
    const cost = await metrics.ops.cost({ maxCredits: 0.5 }).budget().evaluate(record);

    assertEquals(tokens.pass, false);
    assertEquals(tokens.explanation, "Eval token usage was not measured: totalTokens.");
    assertEquals(cost.pass, false);
    assertEquals(cost.explanation, "Eval cost was not measured.");
  });

  it("validates metric bounds and tool-call count contracts at construction", () => {
    assertThrows(
      () => metrics.answer.regex({ pattern: "[" }),
      Error,
      "pattern is invalid",
    );
    assertThrows(
      () => metrics.knowledge.recallAtK({ k: 0 }),
      Error,
      "at least 1",
    );
    assertThrows(
      () => metrics.ops.tokens({}),
      Error,
      "requires",
    );
    assertThrows(
      () => metrics.ops.cost({ maxCredits: Number.NaN }),
      Error,
      "finite",
    );
    assertThrows(
      () => metrics.ops.cost({ maxUsd: 0.05 } as never),
      Error,
      "maxCredits",
    );
    assertThrows(
      () => metrics.answer.exactMatch().gate({ min: 1, max: 0 }),
      Error,
      "cannot exceed",
    );
    assertThrows(
      () => metrics.agent.toolCallCount("search", { exact: 1, min: 1 }),
      Error,
      "cannot be combined",
    );
  });

  it("evaluates operation cost budgets in credits", async () => {
    const cost = metrics.ops.cost({ maxCredits: 0.5 }).budget();

    assertEquals(
      await cost.evaluate(createRecord({
        usage: {
          inputTokens: 12,
          outputTokens: 4,
          totalTokens: 16,
          veryfrontBilledUsd: 0.01,
          costCredits: 1,
          costSource: "gateway",
        },
      })),
      {
        name: "ops.cost",
        family: "ops",
        severity: "budget",
        score: 0,
        pass: false,
        label: "Cost within 0.5 credits",
        explanation: "Expected at most 0.5 credits, but the run used 1.",
        evidence: {
          costCredits: 1,
          maxCredits: 0.5,
          costSource: "gateway",
        },
      },
    );
    assertEquals((await cost.evaluate(createRecord())).pass, true);
    assertEquals(
      (await cost.evaluate(createRecord({ usage: { veryfrontBilledUsd: 0.01 } }))).explanation,
      "Eval cost was not measured.",
    );
  });

  it("reads both reserved names of a renamed platform tool as one tool", async () => {
    const called = (name: string) =>
      createRecord({ trace: { ...createRecord().trace, toolCalls: [{ name, input: {} }] } });
    const previous = "veryfront__publish_project_files";
    const current = "veryfront__commit_files";
    for (const [asserted, recorded] of [[previous, current], [current, previous]] as const) {
      const record = called(recorded);
      assertEquals((await metrics.agent.calledTool(asserted).gate().evaluate(record)).pass, true);
      assertEquals(
        (await metrics.agent.notCalledTool(asserted).gate().evaluate(record)).pass,
        false,
      );
    }
    // A bare name can be a project tool's own name, so it is matched exactly.
    const bare = called("commit_files");
    assertEquals(
      (await metrics.agent.notCalledTool("publish_project_files").gate().evaluate(bare)).pass,
      true,
    );
  });

  it("evaluates agent tool behavior metrics", async () => {
    const record = createRecord({
      trace: {
        events: [],
        toolCalls: [
          {
            name: "orders_lookup",
            status: "ok",
            input: { orderId: "A1049", includeHistory: true },
            output: { status: "unverified" },
          },
          {
            name: "policy_lookup",
            status: "ok",
            input: { topic: "refunds" },
          },
        ],
      },
    });

    assertEquals(
      await metrics.agent.calledTool("orders_lookup", {
        input: { orderId: "A1049" },
        match: "partial",
      }).gate().evaluate(record),
      {
        name: "agent.calledTool",
        family: "agent",
        severity: "gate",
        score: 1,
        pass: true,
        label: 'Agent calls tool "orders_lookup"',
        evidence: {
          tool: "orders_lookup",
          calls: 1,
          expectedInput: { orderId: "A1049" },
          match: "partial",
        },
      },
    );
    assertEquals(
      await metrics.agent.notCalledTool("refunds_issue").gate().evaluate(record),
      {
        name: "agent.notCalledTool",
        family: "agent",
        severity: "gate",
        score: 1,
        pass: true,
        label: 'Agent does not call tool "refunds_issue"',
        evidence: { tool: "refunds_issue", calls: 0 },
      },
    );
    assertEquals(
      await metrics.agent.toolCallCount("orders_lookup", { exact: 1 }).gate().evaluate(record),
      {
        name: "agent.toolCallCount",
        family: "agent",
        severity: "gate",
        score: 1,
        pass: true,
        label: 'Call count for tool "orders_lookup" within range',
        evidence: { tool: "orders_lookup", calls: 1, expected: { exact: 1 } },
      },
    );
    assertEquals(
      await metrics.agent.calledTool("orders_lookup", {
        input: { orderId: "A1050" },
        match: "partial",
      }).gate().evaluate(record),
      {
        name: "agent.calledTool",
        family: "agent",
        severity: "gate",
        score: 0,
        pass: false,
        label: 'Agent calls tool "orders_lookup"',
        explanation: 'Tool "orders_lookup" was called, but never with the expected input.',
        evidence: {
          tool: "orders_lookup",
          calls: 1,
          expectedInput: { orderId: "A1050" },
          match: "partial",
          actualInputs: [{ orderId: "A1049", includeHistory: true }],
        },
      },
    );
  });

  it("supports rubric-style judge metrics through an injected judge", async () => {
    const rubric = metrics.judge.rubric({
      rubric: "Answer must identify the correct city.",
      judge: async ({ output, reference }) => ({
        score: output.text === reference ? 0.95 : 0.1,
        pass: output.text === reference,
        explanation: "The answer names Paris.",
      }),
    }).gate({ min: 0.8 });

    assertEquals(await rubric.evaluate(createRecord()), {
      name: "judge.rubric",
      family: "judge",
      severity: "gate",
      score: 0.95,
      pass: true,
      explanation: "The answer names Paris.",
      label: "LLM as a judge",
    });

    const belowThreshold = metrics.judge.rubric({
      rubric: "Answer must identify the correct city.",
      judge: async () => ({ score: 0.7 }),
    }).gate({ min: 0.8 });

    assertEquals((await belowThreshold.evaluate(createRecord())).pass, false);
  });

  it("enforces both ends of a metric threshold range", async () => {
    const scored = metrics.judge.rubric({
      rubric: "Answer must identify the correct city.",
      judge: async () => ({ score: 0.5 }),
    });

    const aboveMax = await scored.gate({ max: 0.4 }).evaluate(createRecord());
    assertEquals(aboveMax.pass, false, "a score above the max threshold fails");
    assertEquals(
      aboveMax.score,
      0.5,
      "the score is reported unchanged when only the max threshold fails",
    );
    assertEquals(
      (await scored.gate({ max: 0.5 }).evaluate(createRecord())).pass,
      true,
      "a score exactly at the max threshold passes",
    );
    assertEquals(
      (await scored.gate({ min: 0.4, max: 0.6 }).evaluate(createRecord())).pass,
      true,
      "a score inside the threshold range passes",
    );
    assertEquals(
      (await scored.gate({ min: 0.6, max: 0.9 }).evaluate(createRecord())).pass,
      false,
      "a score below the min threshold fails",
    );
  });

  it("evaluates knowledge retrieval metrics from canonical search_knowledge traces", async () => {
    const record = createRecord({
      trace: {
        events: [],
        toolCalls: [
          {
            name: "veryfront__search_knowledge",
            status: "ok",
            output: {
              data: [
                {
                  path: "knowledge/login-troubleshooting.md",
                  frontmatter: [{ key: "title", value: "Login troubleshooting" }],
                },
                {
                  path: "knowledge/deployment-incident-triage.md",
                  frontmatter: [{ key: "title", value: "Deployment incident triage" }],
                },
                {
                  path: "knowledge/billing-escalation.md",
                  frontmatter: [{ key: "title", value: "Billing escalation" }],
                },
              ],
            },
          },
        ],
      },
    });

    assertEquals(
      await metrics.knowledge.recallAtK({
        k: 2,
        expected: [
          "knowledge/login-troubleshooting.md",
          "knowledge/billing-escalation.md",
        ],
      }).gate({ min: 0.5 }).evaluate(record),
      {
        name: "knowledge.recallAtK",
        family: "knowledge",
        severity: "gate",
        score: 0.5,
        pass: true,
        label: "Knowledge recall@2",
        evidence: {
          tool: "veryfront__search_knowledge",
          k: 2,
          retrieved: [
            "knowledge/login-troubleshooting.md",
            "knowledge/deployment-incident-triage.md",
          ],
          expected: [
            "knowledge/login-troubleshooting.md",
            "knowledge/billing-escalation.md",
          ],
          found: ["knowledge/login-troubleshooting.md"],
          foundCount: 1,
          expectedCount: 2,
        },
      },
    );

    assertEquals(
      await metrics.knowledge.precisionAtK({
        k: 2,
        expected: [
          "knowledge/login-troubleshooting.md",
          "knowledge/billing-escalation.md",
        ],
      }).gate({ min: 0.5 }).evaluate(record),
      {
        name: "knowledge.precisionAtK",
        family: "knowledge",
        severity: "gate",
        score: 0.5,
        pass: true,
        label: "Knowledge precision@2",
        evidence: {
          tool: "veryfront__search_knowledge",
          k: 2,
          retrieved: [
            "knowledge/login-troubleshooting.md",
            "knowledge/deployment-incident-triage.md",
          ],
          expected: [
            "knowledge/login-troubleshooting.md",
            "knowledge/billing-escalation.md",
          ],
          relevant: ["knowledge/login-troubleshooting.md"],
          relevantCount: 1,
          retrievedCount: 2,
        },
      },
    );

    assertEquals(
      await metrics.knowledge.mrr({
        expected: ["knowledge/billing-escalation.md"],
      }).gate({ min: 0.3 }).evaluate(record),
      {
        name: "knowledge.mrr",
        family: "knowledge",
        severity: "gate",
        score: 1 / 3,
        pass: true,
        label: "Knowledge MRR",
        evidence: {
          tool: "veryfront__search_knowledge",
          k: 3,
          retrieved: [
            "knowledge/login-troubleshooting.md",
            "knowledge/deployment-incident-triage.md",
            "knowledge/billing-escalation.md",
          ],
          expected: ["knowledge/billing-escalation.md"],
          rank: 3,
          match: "knowledge/billing-escalation.md",
        },
      },
    );
  });

  it("prefers canonical default knowledge calls and keeps explicit tool names exact", async () => {
    const record = createRecord({
      trace: {
        events: [],
        toolCalls: [
          {
            name: "search_knowledge",
            status: "ok",
            output: { data: [{ path: "knowledge/legacy.md" }] },
          },
          {
            name: "veryfront__search_knowledge",
            status: "ok",
            output: { data: [{ path: "knowledge/canonical.md" }] },
          },
          {
            name: "project_search",
            status: "ok",
            output: { data: [{ path: "knowledge/project.md" }] },
          },
        ],
      },
    });

    const canonicalDefault = await metrics.knowledge.recallAtK({
      k: 1,
      expected: ["knowledge/canonical.md"],
    }).evaluate(record);
    assertEquals(canonicalDefault.score, 1);
    assertEquals(canonicalDefault.evidence?.tool, "veryfront__search_knowledge");

    const explicitProjectTool = await metrics.knowledge.recallAtK({
      k: 1,
      tool: "project_search",
      expected: ["knowledge/project.md"],
    }).evaluate(record);
    assertEquals(explicitProjectTool.score, 1);
    assertEquals(explicitProjectTool.evidence?.tool, "project_search");
  });

  it("matches tool inputs by own JSON keys without prototype collisions", async () => {
    const expected = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const inheritedInput = Object.create({ orderId: "A1049" }) as Record<string, unknown>;
    const record = createRecord({
      trace: {
        events: [],
        toolCalls: [
          { name: "unsafe", input: {} },
          { name: "inherited", input: inheritedInput },
        ],
      },
    });

    assertEquals(
      (await metrics.agent.calledTool("unsafe", {
        input: expected,
        match: "exact",
      }).evaluate(record)).pass,
      false,
    );
    assertEquals(
      (await metrics.agent.calledTool("inherited", {
        input: { orderId: "A1049" },
        match: "partial",
      }).evaluate(record)).pass,
      false,
    );
  });

  it("can read expected knowledge sources from record metadata", async () => {
    const record = createRecord({
      metadata: {
        expectedKnowledge: [
          "knowledge/login-troubleshooting.md",
          "knowledge/deployment-incident-triage.md",
        ],
      },
      trace: {
        events: [],
        toolCalls: [
          {
            name: "search_knowledge",
            status: "ok",
            output: {
              data: [
                { path: "knowledge/login-troubleshooting.md" },
                { path: "knowledge/deployment-incident-triage.md" },
              ],
            },
          },
        ],
      },
    });

    assertEquals(
      await metrics.knowledge.recallAtK({ k: 2 }).gate().evaluate(record),
      {
        name: "knowledge.recallAtK",
        family: "knowledge",
        severity: "gate",
        score: 1,
        pass: true,
        label: "Knowledge recall@2",
        evidence: {
          tool: "search_knowledge",
          k: 2,
          retrieved: [
            "knowledge/login-troubleshooting.md",
            "knowledge/deployment-incident-triage.md",
          ],
          expected: [
            "knowledge/login-troubleshooting.md",
            "knowledge/deployment-incident-triage.md",
          ],
          expectedFrom: "metadata.expectedKnowledge",
          found: [
            "knowledge/login-troubleshooting.md",
            "knowledge/deployment-incident-triage.md",
          ],
          foundCount: 2,
          expectedCount: 2,
        },
      },
    );
  });

  it("evaluates citation precision and recall from structured RAG record evidence", async () => {
    const record = createRecord({
      metadata: {
        expectedKnowledge: [
          "knowledge/billing/credits.md",
          {
            path: "knowledge/support/playbooks/billing-ledger.md",
            contentMatch: "ledger review",
          },
        ],
      },
      retrievedContext: [
        {
          source: "knowledge/billing/credits.md",
          content: "Credit grants, expiration, and usage ledger checks.",
        },
        {
          source: "knowledge/support/playbooks/billing-ledger.md",
          content: "Use the billing ledger review before changing the account.",
        },
        {
          source: "knowledge/unrelated.md",
          content: "Unrelated troubleshooting note.",
        },
      ],
      citations: [
        { source: "knowledge/billing/credits.md", text: "[credits]" },
        { source: "knowledge/unrelated.md", text: "[unrelated]" },
      ],
    });

    assertEquals(
      await metrics.knowledge.citationPrecision().soft({ min: 0.5 }).evaluate(record),
      {
        name: "knowledge.citationPrecision",
        family: "knowledge",
        severity: "soft",
        score: 0.5,
        pass: true,
        label: "Knowledge citation precision",
        evidence: {
          tool: "search_knowledge",
          citations: [
            "knowledge/billing/credits.md",
            "knowledge/unrelated.md",
          ],
          expected: [
            "knowledge/billing/credits.md",
            "knowledge/support/playbooks/billing-ledger.md",
          ],
          expectedFrom: "metadata.expectedKnowledge",
          supported: ["knowledge/billing/credits.md"],
          unsupported: ["knowledge/unrelated.md"],
          supportedCount: 1,
          citationCount: 2,
        },
      },
    );

    assertEquals(
      await metrics.knowledge.citationRecall().gate({ min: 0.5 }).evaluate(record),
      {
        name: "knowledge.citationRecall",
        family: "knowledge",
        severity: "gate",
        score: 0.5,
        pass: true,
        label: "Knowledge citation recall",
        evidence: {
          tool: "search_knowledge",
          citations: [
            "knowledge/billing/credits.md",
            "knowledge/unrelated.md",
          ],
          expected: [
            "knowledge/billing/credits.md",
            "knowledge/support/playbooks/billing-ledger.md",
          ],
          expectedFrom: "metadata.expectedKnowledge",
          cited: ["knowledge/billing/credits.md"],
          missing: ["knowledge/support/playbooks/billing-ledger.md"],
          citedCount: 1,
          expectedCount: 2,
        },
      },
    );
  });

  it("reads citations from canonical search_knowledge traces", async () => {
    const record = createRecord({
      output: {
        text: "Check the billing credits runbook and cite the source.",
        citations: [
          { source: "knowledge/billing/credits.md" },
          { source: "knowledge/unrelated.md" },
        ],
      },
      trace: {
        events: [],
        toolCalls: [
          {
            name: "veryfront__search_knowledge",
            status: "ok",
            output: {
              data: [
                { path: "knowledge/billing/credits.md" },
                { path: "knowledge/support/playbooks/billing-ledger.md" },
              ],
            },
          },
        ],
      },
    });

    assertEquals(
      await metrics.knowledge.citationPrecision().gate({ min: 0.5 }).evaluate(record),
      {
        name: "knowledge.citationPrecision",
        family: "knowledge",
        severity: "gate",
        score: 0.5,
        pass: true,
        label: "Knowledge citation precision",
        evidence: {
          tool: "veryfront__search_knowledge",
          citations: [
            "knowledge/billing/credits.md",
            "knowledge/unrelated.md",
          ],
          retrieved: [
            "knowledge/billing/credits.md",
            "knowledge/support/playbooks/billing-ledger.md",
          ],
          supported: ["knowledge/billing/credits.md"],
          unsupported: ["knowledge/unrelated.md"],
          supportedCount: 1,
          citationCount: 2,
        },
      },
    );
  });

  it("evaluates answer groundedness with retrieved knowledge evidence", async () => {
    const groundedness = metrics.answer.groundedness({
      judge: async ({ evidence, output }) => ({
        score: evidence.some((entry) => entry.includes("identity provider metadata")) &&
            String(output.text).includes("SSO metadata")
          ? 0.9
          : 0.2,
        explanation: "Answer is supported by the retrieved SSO runbook.",
      }),
    }).gate({ min: 0.8 });

    assertEquals(
      await groundedness.evaluate(createRecord({
        output: { text: "Ask whether SSO metadata or group mapping changed recently." },
        trace: {
          events: [],
          toolCalls: [
            {
              name: "veryfront__search_knowledge",
              status: "ok",
              output: {
                data: [
                  {
                    path: "knowledge/login-troubleshooting.md",
                    content:
                      "If SSO changed recently, ask whether the identity provider metadata, callback URL, or user group mapping changed.",
                  },
                ],
              },
            },
          ],
        },
      })),
      {
        name: "answer.groundedness",
        family: "answer",
        severity: "gate",
        score: 0.9,
        pass: true,
        explanation: "Answer is supported by the retrieved SSO runbook.",
        label: "Answer is grounded in its sources",
        evidence: {
          tool: "veryfront__search_knowledge",
          evidenceCount: 1,
          sources: ["knowledge/login-troubleshooting.md"],
        },
      },
    );
  });

  it("uses compact search_knowledge results as groundedness evidence", async () => {
    const groundedness = metrics.answer.groundedness({
      judge: async ({ evidence, output, sources }) => {
        const joinedEvidence = evidence.join("\n");
        const pass = joinedEvidence.includes("identity provider metadata") &&
          joinedEvidence.includes("callback URL") &&
          String(output.text).includes("SSO metadata") &&
          sources.includes("knowledge/login-troubleshooting.md");

        return {
          score: pass ? 0.95 : 0.1,
          pass,
          explanation: "Compact knowledge result contains enough support for the answer.",
        };
      },
    }).gate({ min: 0.8 });

    assertEquals(
      await groundedness.evaluate(createRecord({
        output: { text: "Ask whether the SSO metadata or callback URL changed recently." },
        trace: {
          events: [],
          toolCalls: [
            {
              name: "search_knowledge",
              status: "ok",
              output: {
                data: [
                  {
                    path: "knowledge/login-troubleshooting.md",
                    matched_fields: [
                      "identity provider metadata",
                      "callback URL",
                    ],
                    frontmatter: {
                      title: "Login troubleshooting",
                      summary: "Check SSO metadata, callback URL, and group mapping changes.",
                    },
                  },
                ],
              },
            },
          ],
        },
      })),
      {
        name: "answer.groundedness",
        family: "answer",
        severity: "gate",
        score: 0.95,
        pass: true,
        explanation: "Compact knowledge result contains enough support for the answer.",
        label: "Answer is grounded in its sources",
        evidence: {
          tool: "search_knowledge",
          evidenceCount: 2,
          sources: ["knowledge/login-troubleshooting.md"],
        },
      },
    );
  });
});

const toolCallTrace = (...names: string[]) => ({
  trace: {
    events: [],
    toolCalls: names.map((name): EvalToolCall => ({ name, status: "ok", input: {} })),
  },
});
const retrieved = { retrievedContext: [{ source: "a.md" }, { source: "b.md" }] };

type MissCase = {
  metric: EvalMetric;
  record: Partial<EvalRecord>;
  label: string;
  explanation: string;
};

/** One miss per built-in metric. A metric without a case here fails the completeness test. */
const MISS_CASES: Record<string, MissCase> = {
  "answer.exactMatch": {
    metric: metrics.answer.exactMatch(),
    record: { output: { text: "Lyon" } },
    label: "Answer matches the reference exactly",
    explanation: 'Expected the answer to equal "Paris".',
  },
  "answer.contains": {
    metric: metrics.answer.contains({ text: "15.21" }),
    record: { output: { text: "The total is 16." } },
    label: 'Answer contains "15.21"',
    explanation: 'Expected "15.21" in the answer.',
  },
  "answer.regex": {
    metric: metrics.answer.regex({ pattern: "^Rome" }),
    record: {},
    label: "Answer matches pattern ^Rome",
    explanation: 'Expected the answer to match the pattern "^Rome".',
  },
  "answer.jsonMatch": {
    metric: metrics.answer.jsonMatch({ expected: { city: "Rome" } }),
    record: { output: { json: { city: "Paris" } } },
    label: "Answer matches the expected JSON",
    explanation: 'Expected the answer to equal the JSON {"city":"Rome"}.',
  },
  "answer.groundedness": {
    metric: metrics.answer.groundedness({ judge: async () => ({ score: 0.1, pass: false }) }),
    record: {},
    label: "Answer is grounded in its sources",
    explanation: "The judge did not pass the answer. Score: 0.1.",
  },
  "agent.noFailedTools": {
    metric: metrics.agent.noFailedTools(),
    record: {
      trace: { events: [], toolCalls: [{ name: "search", status: "error", error: "secret" }] },
    },
    label: "Agent has no failed tool calls",
    explanation: 'Expected no failed tool calls, but 1 failed: "search".',
  },
  "agent.calledTool": {
    metric: metrics.agent.calledTool("calculator"),
    record: {},
    label: 'Agent calls tool "calculator"',
    explanation: 'Expected a call to tool "calculator", but it was not called.',
  },
  "agent.notCalledTool": {
    metric: metrics.agent.notCalledTool("refund"),
    record: toolCallTrace("refund", "refund"),
    label: 'Agent does not call tool "refund"',
    explanation: 'Expected no calls to tool "refund", but found 2.',
  },
  "agent.toolCallCount": {
    metric: metrics.agent.toolCallCount("search", { min: 2, max: 3 }),
    record: toolCallTrace("search"),
    label: 'Call count for tool "search" within range',
    explanation: 'Expected 2 to 3 calls to tool "search", but found 1.',
  },
  "knowledge.recallAtK": {
    metric: metrics.knowledge.recallAtK({ k: 2, expected: ["a.md", "c.md"] }),
    record: retrieved,
    label: "Knowledge recall@2",
    explanation:
      'Found 1 of 2 expected sources in the top 2. Missing: "c.md". Score 0.5 is below the minimum of 1.',
  },
  "knowledge.precisionAtK": {
    metric: metrics.knowledge.precisionAtK({ k: 2, expected: ["a.md"] }),
    record: retrieved,
    label: "Knowledge precision@2",
    explanation:
      "1 of 2 retrieved results match an expected source. Score 0.5 is below the minimum of 1.",
  },
  "knowledge.mrr": {
    metric: metrics.knowledge.mrr({ k: 2, expected: ["b.md"] }),
    record: retrieved,
    label: "Knowledge MRR@2",
    explanation: "The first expected source is at rank 2. Score 0.5 is below the minimum of 1.",
  },
  "knowledge.citationPrecision": {
    metric: metrics.knowledge.citationPrecision({ expected: ["a.md"] }),
    record: { citations: [{ source: "a.md" }, { source: "z.md" }] },
    label: "Knowledge citation precision",
    explanation: "1 of 2 citations match an expected source. Score 0.5 is below the minimum of 1.",
  },
  "knowledge.citationRecall": {
    metric: metrics.knowledge.citationRecall({ expected: ["a.md", "c.md"] }),
    record: { citations: [{ source: "a.md" }] },
    label: "Knowledge citation recall",
    explanation:
      'The answer cites 1 of 2 expected sources. Missing: "c.md". Score 0.5 is below the minimum of 1.',
  },
  "ops.latency": {
    metric: metrics.ops.latency({ maxMs: 10 }),
    record: {},
    label: "Latency within 10ms",
    explanation: "Expected at most 10 ms, but the run took 42 ms.",
  },
  "ops.tokens": {
    metric: metrics.ops.tokens({ maxInput: 10, maxOutput: 100, maxTotal: 15 }),
    record: {},
    label: "Token usage within budget",
    explanation:
      "Expected at most 10 input tokens, but the run used 12. Expected at most 15 total tokens, but the run used 16.",
  },
  "ops.cost": {
    metric: metrics.ops.cost({ maxCredits: 0.001 }),
    record: {},
    label: "Cost within 0.001 credits",
    explanation: "Expected at most 0.001 credits, but the run used 0.01.",
  },
  "judge.rubric": {
    metric: metrics.judge.rubric({ rubric: "Be right.", judge: async () => ({ score: 0 }) }),
    record: {},
    label: "LLM as a judge",
    explanation: "The judge did not pass the answer. Score: 0.",
  },
};

/** Wording that states an outcome, which contradicts the verdict when the result fails. */
const OUTCOME_WORDING =
  /\b(matched|contained|was|were|had|called|did|stayed|avoided|passed|answered|cited)\b/i;

describe("eval/metrics failure reasons", () => {
  it("covers every built-in metric", () => {
    const builtIn = Object.entries(metrics).flatMap(([family, factories]) =>
      Object.keys(factories).map((name) => `${family}.${name}`)
    );
    assertEquals(new Set(Object.keys(MISS_CASES)), new Set(builtIn));
  });

  for (const [name, { metric, record, label, explanation }] of Object.entries(MISS_CASES)) {
    it(`labels ${name} as a check and explains its miss in one line`, async () => {
      const result = await metric.evaluate(createRecord(record));

      assertEquals(result.name, name);
      assertEquals(result.pass, false);
      assertEquals(result.label, label);
      assertEquals(OUTCOME_WORDING.test(result.label ?? ""), false);
      assertEquals(result.explanation, explanation);
      // Severity changes how a miss counts, not why it happened.
      assertEquals((await metric.soft().evaluate(createRecord(record))).explanation, explanation);
    });
  }

  it("explains a miss that only the threshold decides", async () => {
    const judged = metrics.judge.rubric({
      rubric: "Be right.",
      judge: async () => ({ score: 0.7 }),
    });

    const below = await judged.gate({ min: 0.8 }).evaluate(createRecord());
    assertEquals([below.pass, below.score], [false, 0.7]);
    assertEquals(below.explanation, "Score 0.7 is below the minimum of 0.8.");

    const above = await metrics.answer.contains({ text: "Paris" }).gate({ max: 0.5 }).evaluate(
      createRecord(),
    );
    assertEquals([above.pass, above.score], [false, 1]);
    assertEquals(above.explanation, "Score 1 is above the maximum of 0.5.");
  });

  it("gives a passing result no reason", async () => {
    const recall = metrics.knowledge.recallAtK({ k: 2, expected: ["a.md", "c.md"] });
    const passing = [
      await recall.gate({ min: 0.5 }).evaluate(createRecord(retrieved)),
      await metrics.answer.contains({ text: "Paris" }).evaluate(createRecord()),
      await metrics.ops.tokens({ maxTotal: 16 }).evaluate(createRecord()),
    ];
    for (const result of passing) {
      assertEquals(result.pass, true);
      assertEquals(Object.hasOwn(result, "explanation"), false);
    }
  });

  it("keeps an explanation the metric or judge already gave", async () => {
    const judge = async () => ({ score: 0.7, explanation: "Names Paris\nbut no country." });
    for (
      const metric of [
        metrics.judge.rubric({ rubric: "Be right.", judge }),
        metrics.answer.groundedness({ judge }),
      ]
    ) {
      const result = await metric.gate({ min: 0.8 }).evaluate(createRecord());
      assertEquals(result.pass, false);
      assertEquals(result.explanation, "Names Paris\nbut no country.");
    }

    const uncited = await metrics.knowledge.citationRecall({ expected: ["a.md"] }).evaluate(
      createRecord(),
    );
    assertEquals(uncited.explanation, "No structured citations were found on the eval record.");
  });

  it("leaves a skipped result skipped, with the reason for the skip", async () => {
    const skipped = await metrics.knowledge.recallAtK({ k: 2 }).evaluate(createRecord(retrieved));
    assertEquals(skipped.skipped, true);
    assertEquals(skipped.pass, undefined);
    assertEquals(
      skipped.explanation,
      "No expected knowledge sources found at metadata.expectedKnowledge.",
    );
  });

  it("says when there is nothing to compare with, or no JSON to compare", async () => {
    const reasons = [
      await metrics.answer.exactMatch().evaluate(createRecord({ reference: undefined })),
      await metrics.answer.jsonMatch().evaluate(createRecord({ reference: undefined })),
      await metrics.answer.jsonMatch({ expected: {} }).evaluate(createRecord()),
    ].map((result) => [result.pass, result.explanation]);
    assertEquals(reasons, [
      [false, "The example has no reference to compare the answer with."],
      [false, "There is no expected JSON to compare the answer with."],
      [false, "Expected a JSON answer, but the answer is not valid JSON."],
    ]);
  });

  it("explains each tool call count bound", async () => {
    const reason = async (options: { exact?: number; min?: number; max?: number }) =>
      (await metrics.agent.toolCallCount("search", options).evaluate(
        createRecord(toolCallTrace("search", "search")),
      )).explanation;
    assertEquals(await reason({ exact: 1 }), 'Expected 1 call to tool "search", but found 2.');
    assertEquals(
      await reason({ min: 3 }),
      'Expected at least 3 calls to tool "search", but found 2.',
    );
    assertEquals(
      await reason({ max: 1 }),
      'Expected at most 1 call to tool "search", but found 2.',
    );
    assertEquals(
      await reason({ min: 3, max: 3 }),
      'Expected 3 calls to tool "search", but found 2.',
    );
  });

  it("keeps reasons on one bounded line, without answers or tool payloads", async () => {
    const long = `line\n${"é😀".repeat(400)}`;
    const payload = { token: "<TOKEN>" };
    const record = createRecord({
      output: { text: `ANSWER-BODY ${long}` },
      reference: long,
      trace: {
        events: [],
        toolCalls: Array.from({ length: 6 }, (_, index): EvalToolCall => ({
          name: `${index}${long}`,
          status: "error",
          error: "TOOL-ERROR",
          input: payload,
          output: payload,
        })),
      },
    });
    const expected = Array.from({ length: 6 }, (_, index) => `${index}${long}`);
    const results = await Promise.all([
      metrics.answer.exactMatch(),
      metrics.answer.contains({ text: `x${long}` }),
      metrics.answer.regex({ pattern: `x${long}` }),
      metrics.answer.jsonMatch({ expected: { long } }),
      metrics.agent.noFailedTools(),
      metrics.agent.calledTool(`x${long}`),
      metrics.agent.calledTool(`0${long}`, { input: { token: "OTHER-SECRET" } }),
      metrics.agent.notCalledTool(`0${long}`),
      metrics.agent.toolCallCount(`0${long}`, { min: 2 }),
      metrics.knowledge.recallAtK({ k: 1, expected }),
      metrics.knowledge.citationRecall({ expected }),
    ].map((metric) => metric.evaluate(record)));

    for (const { name, pass, explanation = "" } of results) {
      assertEquals(pass, false, name);
      assertEquals(explanation.length > 0 && explanation.length <= 400, true, name);
      assertEquals(/[\r\n]|ANSWER-BODY|TOKEN|SECRET|TOOL-ERROR/.test(explanation), false, name);
      assertEquals(explanation.isWellFormed(), true, name);
    }
  });
});
