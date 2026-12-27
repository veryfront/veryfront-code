import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { CURATED_PROVIDER_FAILURE_CODES } from "#veryfront/chat/provider-error-registry.ts";
import { createExecutorModelFailure } from "#veryfront/agent/hosted/executor-model-errors.ts";
import {
  ExecutorAgentError,
  executorAgentFailureCode,
  getExecutorAgentFailureCodeSchema,
} from "#veryfront/agent/hosted/executor-agent-schema.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  executorToolBytes,
  executorToolDefinition,
  executorToolFailure,
  executorToolJson,
  executorToolLimits,
  executorToolProgress,
  getExecutorToolCallSchema,
  getExecutorToolFrameSchema,
  getExecutorToolListSchema,
  parseExecutorToolData,
  throwExecutorToolFailure,
} from "./executor-tool-schema.ts";

describe("executor tool schema", () => {
  it("reconstructs an unconfirmed start from a fixed code without forwarding diagnostic text", () => {
    const frame = executorToolFailure({
      code: "APPROVED_TOOL_START_UNCONFIRMED",
      message: "synthetic private diagnostic",
    });
    assertEquals(frame, { type: "failure", code: "APPROVED_TOOL_START_UNCONFIRMED" });
    const error = assertThrows(
      () => throwExecutorToolFailure(getExecutorToolFrameSchema().parse(frame)),
      ExecutorAgentError,
      "It may already have run.",
    );
    assert(error instanceof ExecutorAgentError);
    assert(!error.message.includes("synthetic private diagnostic"));
    assertEquals(
      executorToolFailure({
        code: "PERMISSION_DENIED",
        message: "It may already have run.",
      }),
      { type: "failure", code: "PERMISSION_DENIED" },
    );
  });

  it("accepts every curated model failure at hosted agent and tool boundaries", () => {
    for (const code of CURATED_PROVIDER_FAILURE_CODES) {
      assertEquals(getExecutorAgentFailureCodeSchema().safeParse(code).success, true, code);
      assertEquals(
        executorAgentFailureCode(createExecutorModelFailure(code), "EXECUTOR_AGENT_STREAM_FAILED"),
        code,
      );
    }
  });

  it("preserves the existing node and depth limits while measuring array-heavy JSON", () => {
    const value = { items: Array.from({ length: 50_000 }, () => []) };
    assertEquals(executorToolBytes(executorToolJson(value)), 150_011);
    let nested: JsonValue = [];
    for (let depth = 0; depth < 128; depth++) nested = [nested];
    assertEquals(executorToolBytes(executorToolJson(nested)), 258);
  });

  it("requires data-only JSON without coercing unsupported values", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (
      const input of [
        undefined,
        { value: undefined },
        NaN,
        Infinity,
        new Date(0),
        new Error("synthetic"),
        { value() {} },
        circular,
      ]
    ) {
      assertThrows(() => executorToolJson(input), TypeError);
    }
    const input = { nested: { value: 1 } };
    const snapshot = executorToolJson(input);
    input.nested.value = 2;
    assertEquals(snapshot, { nested: { value: 1 } });
  });

  it("preserves ordinary argument and JSON Schema keys without treating them as authority", () => {
    const args = JSON.parse(
      '{"__proto__":{"type":"string"},"constructor":"synthetic","url":"https://example.test","context":{"projectId":"data-only"}}',
    );
    const parsed = parseExecutorToolData(getExecutorToolCallSchema(), {
      sourceId: "source",
      toolName: "tool",
      args,
    });
    assertEquals(parsed.args, args);
    assert(Object.hasOwn(parsed.args, "__proto__"));
    const definition = executorToolDefinition({
      name: "tool",
      description: "Synthetic",
      parameters: { properties: args },
      title: undefined,
    }, executorToolLimits());
    assertEquals(definition.parameters.properties, args);
    assert(!Object.hasOwn(definition, "title"));
  });

  it("preserves a declared output schema and omits an absent one", () => {
    const source = {
      name: "create_file",
      description: "Create file",
      parameters: { type: "object" },
      outputSchema: { type: "object", properties: { path: { type: "string" } } },
    } as const;
    assertEquals(
      executorToolDefinition(source, executorToolLimits()).outputSchema,
      source.outputSchema,
    );
    assertEquals(
      Object.hasOwn(
        executorToolDefinition({ ...source, outputSchema: undefined }, executorToolLimits()),
        "outputSchema",
      ),
      false,
    );
  });

  it("omits absent registration metadata and rejects invalid bindings", () => {
    const source = { name: "tracker__close_issue", description: "Close", parameters: {} };
    const limits = executorToolLimits();
    assertEquals(
      executorToolDefinition({ ...source, registeredMcpServer: undefined }, limits),
      source,
    );
    for (
      const registeredMcpServer of [
        null,
        { id: "invalid", approvalRequired: true },
        { id: "44444444-4444-4444-8444-444444444444", approvalRequired: "false" },
      ]
    ) {
      assertThrows(
        () => executorToolDefinition({ ...source, registeredMcpServer }, limits),
        TypeError,
      );
    }
  });

  it("carries a tool's published approval and refuses one that is not a valid policy", () => {
    const source = { name: "transfer", description: "Move money", parameters: { type: "object" } };
    const limits = executorToolLimits();
    const approval = {
      approvers: [{ kind: "role" as const, role: "admin" as const }],
      stepUpSeconds: 300,
    };
    assertEquals(executorToolDefinition({ ...source, approval }, limits).approval, approval);
    assertEquals(
      executorToolDefinition({ ...source, approval: { perCall: true } }, limits).approval,
      {
        perCall: true,
      },
    );
    assertEquals(
      executorToolDefinition({ ...source, approval: undefined }, limits).approval,
      undefined,
    );
    // Gates with nobody in common publish an empty list: still a gate, which refuses every call.
    assertEquals(
      executorToolDefinition({ ...source, approval: { approvers: [] } }, limits).approval,
      { approvers: [] },
    );
    for (
      const invalid of [
        { perCall: false },
        { perCall: true, quorum: 2 },
        { summary: "text" },
        { approvers: [{ kind: "group", name: "x" }] },
        { quorum: 0 },
        { unknown: 1 },
        "required",
        null,
      ]
    ) {
      assertThrows(
        () => executorToolDefinition({ ...source, approval: invalid }, limits),
        TypeError,
      );
    }
  });

  it("carries a tool's sensitive arguments and refuses a list it cannot read", () => {
    const source = {
      name: "pay",
      description: "Pay someone",
      parameters: { type: "object", properties: { iban: { type: "string" } } },
    };
    const limits = executorToolLimits();
    const read = (sensitiveArguments: unknown) =>
      executorToolDefinition({ ...source, sensitiveArguments }, limits).sensitiveArguments;
    assertEquals(read(["iban"]), ["iban"]);
    assertEquals(read(undefined), undefined);
    for (const invalid of ["iban", ["amount"], [1], [""], null, { iban: true }]) {
      assertThrows(() => read(invalid), TypeError);
    }
  });

  it("preserves bounded discovery metadata through executor definition validation", () => {
    const discovery = {
      version: 1 as const,
      type: "platform" as const,
      domain: "agents",
      resource: "Agents",
    };
    const source = {
      name: "list_agents",
      description: "List agents",
      parameters: { type: "object" },
      discovery,
    };
    assertEquals(executorToolDefinition(source, executorToolLimits()).discovery, discovery);
    assertEquals(
      executorToolDefinition({ ...source, discovery: undefined }, executorToolLimits()).discovery,
      undefined,
    );
    assertThrows(() =>
      executorToolDefinition(
        { ...source, discovery: { version: 2, type: "platform" } },
        executorToolLimits(),
      )
    );
  });
  it("bounds IDs, correlations, definitions, progress and JSON byte size", () => {
    const call = { sourceId: "source", toolName: "tool", args: {} };
    for (
      const input of [
        { ...call, sourceId: "" },
        { ...call, toolName: "x".repeat(257) },
        { ...call, args: [] },
        { ...call, toolCallId: "x".repeat(257) },
        { ...call, progressToken: Infinity },
        { ...call, progressToken: {} },
      ]
    ) assertThrows(() => parseExecutorToolData(getExecutorToolCallSchema(), input));
    assertEquals(
      parseExecutorToolData(getExecutorToolListSchema(), {
        sourceId: "source",
        toolCallId: "list-call",
        progressToken: 0,
      }),
      { sourceId: "source", toolCallId: "list-call", progressToken: 0 },
    );
    for (
      const correlation of [{ toolCallId: "" }, { toolCallId: "x".repeat(257) }, {
        progressToken: Infinity,
      }, { progressToken: "x".repeat(257) }]
    ) {
      assertThrows(() =>
        parseExecutorToolData(getExecutorToolListSchema(), { sourceId: "source", ...correlation })
      );
    }
    assertThrows(() => executorToolJson("é".repeat(20), 30));
    assertThrows(() =>
      executorToolDefinition({
        name: "tool",
        description: "Synthetic",
        parameters: {},
        url: "https://example.test",
      }, executorToolLimits())
    );
    assertThrows(() => executorToolProgress({ type: "" }, executorToolLimits()));
    assertThrows(() =>
      executorToolProgress(
        { type: "progress", value: "x".repeat(100) },
        executorToolLimits({ maxProgressEventBytes: 50 }),
      )
    );
    assertEquals(
      executorToolProgress(
        { type: "progress", name: "custom", value: 1, data: null },
        executorToolLimits(),
      ),
      { type: "progress", name: "custom", value: 1, data: null },
    );
  });
});
