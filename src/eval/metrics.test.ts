import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type EvalRecord, metrics } from "veryfront/eval";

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
    assertEquals(slow.explanation, "Took 42ms, over the limit of 10ms.");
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
    assertEquals(overTotal.explanation, "Used 16 total tokens (limit 10).");
    assertEquals(
      overTotal.evidence?.limits,
      { maxTotal: 10 },
      "evidence must carry the violated limit",
    );

    const overSplit = await metrics.ops.tokens({ maxInput: 1, maxOutput: 1 }).budget().evaluate(
      createRecord(),
    );
    assertEquals(overSplit.pass, false, "12 input and 4 output tokens must fail limits of 1");
    assertEquals(
      overSplit.explanation,
      "Used 12 input tokens (limit 1) and 4 output tokens (limit 1).",
    );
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
          ...legacyCharges,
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
        explanation: "Used 1 credits, over the limit of 0.5.",
        evidence: {
          costCredits: 1,
          maxCredits: 0.5,
          costSource: "gateway",
        },
      },
    );
    assertEquals((await cost.evaluate(createRecord())).pass, true);
    assertEquals(
      (await cost.evaluate(createRecord({ usage: { ...legacyCharges } }))).explanation,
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
        label: 'Agent call count for tool "orders_lookup" within range',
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
        explanation:
          'Expected a call to tool "orders_lookup" with input that includes {"orderId":"A1050"}, but its only call did not match.',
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

  it("lets a threshold negate a check that passes or fails on its own", async () => {
    const present = createRecord({ output: { text: "Paris is nice" } });
    const absent = createRecord({ output: { text: "Berlin is nice" } });
    const negated = metrics.answer.contains({ text: "Paris" }).gate({ max: 0 });

    const found = await negated.evaluate(present);
    assertEquals([found.score, found.pass], [1, false]);
    assertEquals(found.explanation, 'Found "Paris" in the answer, but it must be absent.');
    assertEquals((await negated.evaluate(absent)).pass, true);
    assertEquals((await negated.evaluate(absent)).explanation, undefined);

    const noFailedTools = metrics.agent.noFailedTools().gate({ max: 0 });
    const failedTool = createRecord({
      trace: { events: [], toolCalls: [{ name: "search", status: "error" } as never] },
    });
    assertEquals((await noFailedTools.evaluate(failedTool)).pass, true);
    assertEquals((await noFailedTools.evaluate(createRecord())).pass, false);

    const judge = metrics.judge.rubric({
      rubric: "Answer must identify the correct city.",
      judge: async () => ({ score: 0.9, pass: false }),
    });
    assertEquals((await judge.gate({ min: 0.8 }).evaluate(createRecord())).pass, true);
    assertEquals((await judge.gate({ max: 0.5 }).evaluate(createRecord())).pass, false);
    assertEquals((await judge.gate().evaluate(createRecord())).pass, false);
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
