import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import {
  DEFAULT_HOSTED_CHILD_AGENT_ID,
  getHostedChildForkToolInputSchema,
  MAX_HOSTED_CHILD_DELEGATION_DEPTH,
  MAX_HOSTED_CHILD_PROJECT_REFERENCE_INPUT_CODE_UNITS,
  resolveHostedChildForkRuntimeConfig,
  resolveHostedChildForkThinkingOverride,
  withHostedChildInvocationContext,
} from "./child-tool-input.ts";
import { schemaToJsonSchema } from "#veryfront/schemas/index.ts";
import { INVALID_AGENT_PROJECT_REFERENCE_MESSAGE } from "../project/context.ts";
import { MAX_OPAQUE_ID_CODE_UNITS } from "#veryfront/utils/project-identity.ts";

Deno.test("getHostedChildForkToolInputSchema() accepts the hosted child fork fields", () => {
  const parsed = getHostedChildForkToolInputSchema().parse({
    description: "review auth flow",
    prompt: "Review the authentication flow and report issues.",
    context: {
      matched_invoice: {
        invoice_id: "INV-2026-00491",
        supplier: "Meyer Papier GmbH",
        amount: 2180,
      },
    },
    project_reference: "project-123",
    tools: ["readFile", "bash"],
    model: "sonnet",
    thinking: 1024,
    max_steps: 12,
  });

  assertEquals(parsed, {
    description: "review auth flow",
    prompt: "Review the authentication flow and report issues.",
    context: {
      matched_invoice: {
        invoice_id: "INV-2026-00491",
        supplier: "Meyer Papier GmbH",
        amount: 2180,
      },
    },
    project_reference: "project-123",
    tools: ["readFile", "bash"],
    model: "sonnet",
    thinking: 1024,
    max_steps: 12,
  });
});

Deno.test("resolveHostedChildForkRuntimeConfig appends structured child context", () => {
  const result = resolveHostedChildForkRuntimeConfig({
    forkInput: {
      description: "release invoice",
      prompt: "Release the invoice if the structured context is valid.",
      context: {
        matched_invoice: {
          invoice_id: "INV-2026-00491",
          supplier: "Meyer Papier GmbH",
          amount: 2180,
          currency: "EUR",
        },
      },
    },
    contextModel: "opus",
    defaultModel: "haiku",
    defaultMaxSteps: 80,
    runId: "tool-call-1",
    resolveModelId: (modelId) => `resolved-${modelId}`,
    resolveProvider: (modelId) => `provider-for-${modelId}`,
  });

  assertEquals(result.effectivePrompt.includes("<structured_context>"), true);
  assertEquals(result.effectivePrompt.includes('"supplier":"Meyer Papier GmbH"'), true);
  assertEquals(
    result.effectivePrompt.includes(
      "Treat structured_context as the authoritative data payload for the child task.",
    ),
    true,
  );
});

Deno.test("resolveHostedChildForkRuntimeConfig does not append evidence refs", () => {
  const result = resolveHostedChildForkRuntimeConfig({
    forkInput: {
      description: "release matched record",
      prompt: "Use the matched record and perform the requested action.",
      context: {},
      evidence_refs: [{
        run_id: "run_match",
        tool_call_id: "tool_match",
        result_path: "$.records[0]",
        label: "matched source record",
      }],
    } as never,
    contextModel: "opus",
    defaultModel: "haiku",
    defaultMaxSteps: 80,
    runId: "tool-call-1",
    resolveModelId: (modelId) => `resolved-${modelId}`,
    resolveProvider: (modelId) => `provider-for-${modelId}`,
  });

  assertEquals(result.effectivePrompt.includes("Use the matched record"), true);
  assertEquals(result.effectivePrompt.includes("<structured_context>\n{}"), true);
  assertEquals(result.effectivePrompt.includes("<evidence_refs>"), false);
  assertEquals(result.effectivePrompt.includes('"run_id":"run_match"'), false);
  assertEquals(result.effectivePrompt.includes('"result_path":"$.records[0]"'), false);
});

Deno.test("getHostedChildForkToolInputSchema() defaults omitted structured child context", () => {
  const parsed = getHostedChildForkToolInputSchema().parse({
    description: "write tests",
    prompt: "Add focused tests for the changed helper.",
  });

  assertEquals(parsed, {
    description: "write tests",
    prompt: "Add focused tests for the changed helper.",
    context: {},
  });
});

Deno.test("getHostedChildForkToolInputSchema() preserves omitted optional fork controls", () => {
  const parsed = getHostedChildForkToolInputSchema().parse({
    description: "write tests",
    prompt: "Add focused tests for the changed helper.",
    context: {},
  });

  assertEquals(parsed, {
    description: "write tests",
    prompt: "Add focused tests for the changed helper.",
    context: {},
  });
});

Deno.test("getHostedChildForkToolInputSchema() rejects negative thinking budgets", () => {
  const result = getHostedChildForkToolInputSchema().safeParse({
    description: "bad budget",
    prompt: "Try an invalid budget.",
    context: {},
    thinking: -1,
  });

  assertEquals(result.success, false);
});

Deno.test("getHostedChildForkToolInputSchema() rejects unsafe project references", () => {
  for (
    const projectReference of [
      "",
      "project-\n123",
      "p".repeat(MAX_OPAQUE_ID_CODE_UNITS + 1),
    ]
  ) {
    const result = getHostedChildForkToolInputSchema().safeParse({
      description: "invalid project",
      prompt: "Try an invalid project reference.",
      context: {},
      project_reference: projectReference,
    });

    assertEquals(result.success, false);
    if (result.success) {
      throw new Error("Expected invalid hosted child fork input");
    }
    const error = result.error as { issues?: Array<{ message?: string }> };
    assertEquals(
      error.issues?.[0]?.message,
      projectReference.length > MAX_OPAQUE_ID_CODE_UNITS
        ? `Too big: expected string to have <=${MAX_OPAQUE_ID_CODE_UNITS} characters`
        : INVALID_AGENT_PROJECT_REFERENCE_MESSAGE,
    );
  }
});

Deno.test("getHostedChildForkToolInputSchema() trims project references", () => {
  const result = getHostedChildForkToolInputSchema().parse({
    description: "switch project",
    prompt: "Open the requested project.",
    project_reference: "  project-123  ",
  });

  assertEquals(result.project_reference, "project-123");
});

Deno.test("getHostedChildForkToolInputSchema() trims project references before enforcing canonical length", () => {
  const canonicalReference = "p".repeat(MAX_OPAQUE_ID_CODE_UNITS);
  const result = getHostedChildForkToolInputSchema().parse({
    description: "switch project",
    prompt: "Open the requested project.",
    project_reference: ` ${canonicalReference} `,
  });

  assertEquals(result.project_reference, canonicalReference);
});

Deno.test("getHostedChildForkToolInputSchema() rejects raw project-reference payloads beyond the DoS bound", () => {
  const result = getHostedChildForkToolInputSchema().safeParse({
    description: "switch project",
    prompt: "Open the requested project.",
    project_reference: `${
      " ".repeat(MAX_HOSTED_CHILD_PROJECT_REFERENCE_INPUT_CODE_UNITS)
    }project-123`,
  });

  assertEquals(result.success, false);
});

Deno.test("hosted child fork JSON Schema exposes project-reference input bounds", () => {
  const schema = schemaToJsonSchema(getHostedChildForkToolInputSchema());
  const projectReference = schema.properties?.project_reference as
    | Record<string, unknown>
    | undefined;

  assertEquals(projectReference?.type, "string");
  assertEquals(projectReference?.minLength, 1);
  assertEquals(projectReference?.maxLength, MAX_HOSTED_CHILD_PROJECT_REFERENCE_INPUT_CODE_UNITS);
});

// A saved target agent refuses any model outside its allowlist, so the schema
// must steer the model to omit the override rather than suggest a model name.
Deno.test("hosted child fork JSON Schema tells the model to omit the model override by default", () => {
  const schema = schemaToJsonSchema(getHostedChildForkToolInputSchema());
  const model = schema.properties?.model as Record<string, unknown> | undefined;
  const description = String(model?.description ?? "");

  assertEquals(/sonnet|e\.g\./i.test(description), false);
  assertEquals(description.includes("Omit"), true);
});

Deno.test("DEFAULT_HOSTED_CHILD_AGENT_ID names the hosted child runtime agent", () => {
  assertEquals(DEFAULT_HOSTED_CHILD_AGENT_ID, "invoke-agent-child");
});

Deno.test("resolveHostedChildForkThinkingOverride maps child fork thinking values", () => {
  assertEquals(resolveHostedChildForkThinkingOverride(undefined), undefined);
  assertEquals(resolveHostedChildForkThinkingOverride(0), { enabled: false });
  assertEquals(resolveHostedChildForkThinkingOverride(2048), {
    enabled: true,
    budgetTokens: 2048,
  });
});

Deno.test("withHostedChildInvocationContext starts trusted root lineage and ignores model-supplied root resets", () => {
  const result = withHostedChildInvocationContext(
    {
      description: "review child task",
      prompt: "Review the delegated task.",
      context: {
        veryfront_invocation_context: {
          root_conversation_id: "model-root-conversation",
          root_run_id: "model-root-run",
          root_message_id: "model-root-message",
          delegation_depth: 99,
        },
      },
    },
    {
      parentConversationId: "root-conversation",
      conversationId: "root-conversation",
      parentRunId: "root-run",
      parentMessageId: "root-message",
      toolCallId: "tool-call-1",
    },
  );

  assertEquals(result.context?.veryfront_invocation_context, {
    root_conversation_id: "root-conversation",
    parent_conversation_id: "root-conversation",
    root_run_id: "root-run",
    root_message_id: "root-message",
    parent_run_id: "root-run",
    parent_message_id: "root-message",
    tool_call_id: "tool-call-1",
    delegation_depth: 1,
  });
});

Deno.test("withHostedChildInvocationContext preserves root lineage and advances immediate parent for grandchildren", () => {
  const child = withHostedChildInvocationContext(
    {
      description: "child task",
      prompt: "Handle child work.",
      context: {},
    },
    {
      parentConversationId: "root-conversation",
      conversationId: "root-conversation",
      parentRunId: "root-run",
      parentMessageId: "root-message",
      toolCallId: "tool-call-child",
    },
  );

  const grandchild = withHostedChildInvocationContext(
    {
      description: "grandchild task",
      prompt: "Handle grandchild work.",
      context: {},
    },
    {
      parentConversationId: "child-conversation",
      conversationId: "legacy-conversation-value",
      parentRunId: "child-run",
      parentMessageId: "child-message",
      toolCallId: "tool-call-grandchild",
      trustedInvocationContext: child.context?.veryfront_invocation_context as never,
    },
  );

  assertEquals(grandchild.context?.veryfront_invocation_context, {
    root_conversation_id: "root-conversation",
    parent_conversation_id: "child-conversation",
    root_run_id: "root-run",
    root_message_id: "root-message",
    parent_run_id: "child-run",
    parent_message_id: "child-message",
    tool_call_id: "tool-call-grandchild",
    delegation_depth: 2,
  });
});

Deno.test("withHostedChildInvocationContext clamps negative trusted delegation depth", () => {
  const result = withHostedChildInvocationContext(
    {
      description: "child task",
      prompt: "Handle child work.",
      context: {},
    },
    {
      parentConversationId: "child-conversation",
      parentRunId: "child-run",
      parentMessageId: "child-message",
      toolCallId: "tool-call-child",
      trustedInvocationContext: {
        root_conversation_id: "root-conversation",
        root_run_id: "root-run",
        root_message_id: "root-message",
        parent_conversation_id: "parent-conversation",
        parent_run_id: "parent-run",
        parent_message_id: "parent-message",
        tool_call_id: "tool-call-parent",
        delegation_depth: -4,
      },
    },
  );

  assertEquals(result.context?.veryfront_invocation_context, {
    root_conversation_id: "root-conversation",
    parent_conversation_id: "child-conversation",
    root_run_id: "root-run",
    root_message_id: "root-message",
    parent_run_id: "child-run",
    parent_message_id: "child-message",
    tool_call_id: "tool-call-child",
    delegation_depth: 1,
  });
});

Deno.test("withHostedChildInvocationContext enforces the delegation depth cap", () => {
  let message = "";

  try {
    withHostedChildInvocationContext(
      {
        description: "too deep",
        prompt: "This should not run.",
        context: {},
      },
      {
        conversationId: "child-conversation",
        parentRunId: "child-run",
        parentMessageId: "child-message",
        toolCallId: "tool-call-deep",
        trustedInvocationContext: {
          root_conversation_id: "root-conversation",
          root_run_id: "root-run",
          root_message_id: "root-message",
          parent_conversation_id: "parent-conversation",
          parent_run_id: "parent-run",
          parent_message_id: "parent-message",
          tool_call_id: "tool-call-parent",
          delegation_depth: MAX_HOSTED_CHILD_DELEGATION_DEPTH,
        },
      },
    );
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }

  assertEquals(
    message,
    `invoke_agent delegation depth limit exceeded: maximum depth is ${MAX_HOSTED_CHILD_DELEGATION_DEPTH}.`,
  );
});

Deno.test("resolveHostedChildForkRuntimeConfig resolves reusable child fork runtime options", () => {
  const result = resolveHostedChildForkRuntimeConfig({
    forkInput: {
      description: "research solar panels",
      prompt: "Research solar panels and save the report to the project.",
      context: {},
      tools: ["readFile"],
      model: "sonnet",
      thinking: 1024,
      max_steps: 120,
    },
    contextModel: "opus",
    defaultModel: "haiku",
    defaultMaxSteps: 80,
    runId: "run-1",
    resolveModelId: (modelId) => `resolved-${modelId}`,
    resolveProvider: (modelId) => `provider-for-${modelId}`,
  });

  assertEquals(result.description, "research solar panels");
  assertEquals(result.requestedTools, ["readFile"]);
  assertEquals(result.forkModel, "resolved-sonnet");
  assertEquals(result.provider, "provider-for-resolved-sonnet");
  assertEquals(result.maxSteps, 120);
  assertEquals(result.thinkingConfig, { enabled: true, budgetTokens: 1024 });
  assertEquals(
    result.effectivePrompt.includes("/research/solar-panels/runs/run-1.report.md"),
    true,
  );
});

Deno.test("resolveHostedChildForkRuntimeConfig defaults child thinking from the resolved model", () => {
  const result = resolveHostedChildForkRuntimeConfig(
    {
      forkInput: {
        description: "write tests",
        prompt: "Write focused tests.",
        context: {},
        model: "gpt-5.4-nano",
      },
      contextModel: "opus",
      defaultModel: "haiku",
      defaultMaxSteps: 80,
      runId: "tool-call-1",
      resolveModelId: (modelId) => modelId,
      resolveProvider: (modelId) => `provider-for-${modelId}`,
      resolveModelThinking: (modelId) => modelId === "gpt-5.4-nano" ? { enabled: true } : undefined,
    } as Parameters<typeof resolveHostedChildForkRuntimeConfig>[0] & {
      resolveModelThinking: (modelId: string) => { enabled: boolean } | undefined;
    },
  );

  assertEquals(result.thinkingConfig, { enabled: true });
});

Deno.test("resolveHostedChildForkRuntimeConfig preserves explicit child thinking opt-out", () => {
  const result = resolveHostedChildForkRuntimeConfig(
    {
      forkInput: {
        description: "write tests",
        prompt: "Write focused tests.",
        context: {},
        model: "gpt-5.4-nano",
        thinking: 0,
      },
      contextModel: "opus",
      defaultModel: "haiku",
      defaultMaxSteps: 80,
      runId: "tool-call-1",
      resolveModelId: (modelId) => modelId,
      resolveProvider: (modelId) => `provider-for-${modelId}`,
      resolveModelThinking: () => ({ enabled: true }),
    } as Parameters<typeof resolveHostedChildForkRuntimeConfig>[0] & {
      resolveModelThinking: () => { enabled: boolean };
    },
  );

  assertEquals(result.thinkingConfig, { enabled: false });
});

Deno.test("resolveHostedChildForkRuntimeConfig raises low requested child max steps to the hosted minimum", () => {
  const result = resolveHostedChildForkRuntimeConfig({
    forkInput: {
      description: "research services",
      prompt: "Research the available services and report findings.",
      context: {},
      max_steps: 15,
    },
    contextModel: "opus",
    defaultModel: "haiku",
    defaultMaxSteps: 80,
    runId: "tool-call-1",
    resolveModelId: (modelId) => `resolved-${modelId}`,
    resolveProvider: (modelId) => `provider-for-${modelId}`,
  });

  assertEquals(result.maxSteps, 80);
});

Deno.test("resolveHostedChildForkRuntimeConfig preserves high requested child max steps", () => {
  const result = resolveHostedChildForkRuntimeConfig({
    forkInput: {
      description: "build feature",
      prompt: "Build the requested feature.",
      context: {},
      max_steps: 160,
    },
    contextModel: "opus",
    defaultModel: "haiku",
    defaultMaxSteps: 80,
    runId: "tool-call-1",
    resolveModelId: (modelId) => `resolved-${modelId}`,
    resolveProvider: (modelId) => `provider-for-${modelId}`,
  });

  assertEquals(result.maxSteps, 160);
});

Deno.test("resolveHostedChildForkRuntimeConfig falls back to context model and default max steps", () => {
  const result = resolveHostedChildForkRuntimeConfig({
    forkInput: {
      description: "write tests",
      prompt: "Write focused tests.",
      context: {},
    },
    contextModel: "opus",
    defaultModel: "haiku",
    defaultMaxSteps: 80,
    runId: "tool-call-1",
    resolveModelId: (modelId) => `resolved-${modelId}`,
    resolveProvider: (modelId) => `provider-for-${modelId}`,
  });

  assertEquals(result.forkModel, "resolved-opus");
  assertEquals(result.provider, "provider-for-resolved-opus");
  assertEquals(result.maxSteps, 80);
  assertEquals(result.thinkingConfig, undefined);
  assertEquals(result.effectivePrompt.includes("Write focused tests."), true);
  assertEquals(result.effectivePrompt.includes("<structured_context>\n{}"), true);
});
