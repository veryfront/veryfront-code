import "#veryfront/schemas/_test-setup.ts";
import { getRuntimeAgentRuntimeOverridesSchema } from "../runtime/agent-invocation-contract.ts";
import { assertEquals, assertInstanceOf, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  getForwardedHostedModelId,
  getForwardedHostedRuntimeOverrides,
  getServerResolvedProviderReplayCheckpoints,
  getServerResolvedToolExposureCheckpoint,
  hasExplicitHostedToolName,
  resolveHostedRuntimeAllowedTools,
  resolveHostedRuntimeRequestConfig,
  resolveHostedRuntimeThinkingOverride,
} from "#veryfront/agent/hosted/runtime-request-config.ts";

describe("authored tool selector snapshots", () => {
  it("reads configured tools and delegates by index without invoking collection hooks", () => {
    const tools = ["read_file"];
    const delegates = ["writer"];
    Object.defineProperty(tools, Symbol.iterator, {
      value: () => ["hidden_tool"].values(),
    });
    Object.defineProperty(delegates, "map", {
      value: () => ["agent_hidden"],
    });
    assertEquals(
      resolveHostedRuntimeAllowedTools({
        configuredTools: tools,
        configuredDelegates: delegates,
        configuredSkills: [],
        requestedTools: undefined,
      }),
      ["read_file", "agent_writer"],
    );
  });
});

it("server-resolved tool exposure checkpoint parses strictly and fails closed", () => {
  const checkpoint = {
    version: 1 as const,
    loadedToolNames: ["get_release"],
  };
  assertEquals(
    getServerResolvedToolExposureCheckpoint({
      serverResolvedToolExposureCheckpoint: checkpoint,
    }, true),
    checkpoint,
  );
  assertEquals(
    getServerResolvedToolExposureCheckpoint({
      serverResolvedToolExposureCheckpoint: {
        ...checkpoint,
        version: 2,
      },
    }, true),
    {
      version: 2,
      loadedToolNames: ["get_release"],
    },
  );
  assertEquals(
    getServerResolvedToolExposureCheckpoint({
      serverResolvedToolExposureCheckpoint: {
        ...checkpoint,
        version: 3,
      },
    }, true),
    undefined,
  );
  assertEquals(
    getServerResolvedToolExposureCheckpoint({
      serverResolvedToolExposureCheckpoint: {
        ...checkpoint,
        loadedToolNames: ["get_release", "get_release"],
      },
    }, true),
    undefined,
  );
  assertEquals(
    getServerResolvedToolExposureCheckpoint({
      serverResolvedToolExposureCheckpoint: checkpoint,
    }, false),
    undefined,
  );
});

it("server-resolved provider replay checkpoints require a verified envelope and valid state", () => {
  const checkpoint = {
    version: 1 as const,
    messageId: "assistant-message-1",
    provider: "anthropic" as const,
    providerBlocks: [{
      type: "provider-block" as const,
      provider: "anthropic" as const,
      block: { type: "thinking", thinking: "", signature: "sig-secret-verified" },
    }],
    providerBlockPositions: [0],
    totalPartCount: 1,
  };
  assertEquals(
    getServerResolvedProviderReplayCheckpoints({
      serverResolvedProviderReplayCheckpoints: [checkpoint],
    }, true),
    [checkpoint],
    "verified envelope delivers parsed checkpoints",
  );
  assertEquals(
    getServerResolvedProviderReplayCheckpoints({
      serverResolvedProviderReplayCheckpoints: [checkpoint],
    }, false),
    undefined,
    "unverified envelope never yields replay state",
  );
  assertEquals(
    getServerResolvedProviderReplayCheckpoints({}, true),
    undefined,
    "absent replay state resolves to undefined",
  );
  assertEquals(
    getServerResolvedProviderReplayCheckpoints(undefined, true),
    undefined,
    "absent forwarded props resolve to undefined",
  );
});

it("server-resolved provider replay checkpoints prefer verified private request state outside forwarded props", () => {
  const forwardedCheckpoint = {
    version: 1 as const,
    messageId: "assistant-message-forwarded",
    provider: "anthropic" as const,
    providerBlocks: [{
      type: "provider-block" as const,
      provider: "anthropic" as const,
      block: { type: "thinking", thinking: "", signature: "sig-forwarded" },
    }],
    providerBlockPositions: [0],
    totalPartCount: 1,
  };
  const privateCheckpoint = {
    ...forwardedCheckpoint,
    messageId: "assistant-message-private",
    providerBlocks: [{
      type: "provider-block" as const,
      provider: "anthropic" as const,
      block: { type: "thinking", thinking: "", signature: "sig-private" },
    }],
  };

  assertEquals(
    getServerResolvedProviderReplayCheckpoints({
      forwardedProps: {
        serverResolvedProviderReplayCheckpoints: [forwardedCheckpoint],
      },
      serverResolvedProviderReplayCheckpoints: [privateCheckpoint],
      serverEnvelopeVerified: true,
    }),
    [privateCheckpoint],
    "verified top-level state carries replay without consuming forwardedProps budget",
  );
  assertEquals(
    getServerResolvedProviderReplayCheckpoints({
      forwardedProps: {
        serverResolvedProviderReplayCheckpoints: [forwardedCheckpoint],
      },
      serverResolvedProviderReplayCheckpoints: [privateCheckpoint],
      serverEnvelopeVerified: false,
    }),
    undefined,
    "unverified top-level state is ignored",
  );

  const nullError = assertThrows(() =>
    getServerResolvedProviderReplayCheckpoints({
      forwardedProps: {
        serverResolvedProviderReplayCheckpoints: [forwardedCheckpoint],
      },
      serverResolvedProviderReplayCheckpoints: null,
      serverEnvelopeVerified: true,
    })
  );
  assertInstanceOf(nullError, VeryfrontError);
  assertEquals(nullError.slug, "provider-replay-checkpoint-invalid");
});

it("server-resolved provider replay checkpoints reject providers this runtime cannot replay", () => {
  // Contract-valid on the wire, but stage 1 only reconstructs anthropic
  // replay: accepting it and skipping later would be silent degraded replay,
  // so deployment skew fails loudly at request preparation instead.
  const error = assertThrows(() =>
    getServerResolvedProviderReplayCheckpoints({
      serverResolvedProviderReplayCheckpoints: [{
        version: 1,
        messageId: "assistant-message-1",
        provider: "openai-responses",
        providerBlocks: [{
          type: "provider-block",
          provider: "openai-responses",
          block: { type: "reasoning", id: "rs-1" },
        }],
        providerBlockPositions: [0],
        totalPartCount: 1,
      }],
    }, true)
  );
  assertInstanceOf(error, VeryfrontError);
  assertEquals(error.slug, "provider-replay-checkpoint-invalid", "registry slug");
});

it("server-resolved provider replay checkpoints reject sparse deliveries", () => {
  const error = assertThrows(() =>
    getServerResolvedProviderReplayCheckpoints({
      serverResolvedProviderReplayCheckpoints: [{
        version: 1,
        messageId: "assistant-message-1",
        provider: "anthropic",
        providerBlocks: [{
          type: "provider-block",
          provider: "anthropic",
          block: { type: "thinking", thinking: "", signature: "sig-sparse" },
        }],
        providerBlockPositions: [1],
        totalPartCount: 2,
      }],
    }, true)
  );
  assertInstanceOf(error, VeryfrontError);
  assertEquals(error.slug, "provider-replay-checkpoint-invalid", "registry slug");
});

it("server-resolved provider replay checkpoints fail explicitly on forgery-shaped state", () => {
  const validBlock = {
    type: "provider-block" as const,
    provider: "anthropic" as const,
    block: { type: "thinking", thinking: "", signature: "sig-secret-forgery" },
  };
  const forgeries: unknown[] = [
    "not-an-array",
    [{ version: 1 }],
    [{
      version: 1,
      messageId: "assistant-message-1",
      provider: "anthropic",
      providerBlocks: [validBlock],
      providerBlockPositions: [0],
      totalPartCount: 1,
      injected: "extra",
    }],
    [{
      version: 1,
      messageId: "assistant-message-1",
      provider: "forged-provider",
      providerBlocks: [validBlock],
      providerBlockPositions: [0],
      totalPartCount: 1,
    }],
    [{
      version: 1,
      messageId: "assistant-message-1",
      provider: "anthropic",
      providerBlocks: [validBlock],
      providerBlockPositions: [1],
      totalPartCount: 1,
    }],
  ];
  for (const forgery of forgeries) {
    const error = assertThrows(() =>
      getServerResolvedProviderReplayCheckpoints({
        serverResolvedProviderReplayCheckpoints: forgery,
      }, true)
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "provider-replay-checkpoint-invalid", "registry slug");
    assertEquals(
      `${error.message}${JSON.stringify(error.context ?? {})}`.includes("sig-secret-forgery"),
      false,
      "rejection never echoes signed block material",
    );
  }
});

it("ordinary hosted request resolution ignores forwarded private tool exposure state", () => {
  const result = resolveHostedRuntimeRequestConfig({
    agentConfig: {
      model: "anthropic/claude-opus-4-6",
    },
    request: {
      forwardedProps: {
        serverResolvedToolExposureCheckpoint: {
          version: 1,
          loadedToolNames: ["delete_project"],
        },
      },
    },
    resolveModelId: (model) => model,
  });

  assertEquals(
    (result as unknown as Record<string, unknown>).serverResolvedToolExposureCheckpoint,
    undefined,
  );
  assertEquals(
    result.requestedAllowedTools,
    [],
    "an agent without configured tools must resolve to no allowed tools regardless of forwarded checkpoint",
  );
  assertEquals(
    result.requestedAllowedProviderTools,
    [],
    "forwarded checkpoint must not add provider tools",
  );
  assertEquals(
    result.includeRuntimeEssentialToolsWhenEmpty,
    true,
    "no runtime overrides were supplied",
  );
  assertEquals(
    JSON.stringify(result).includes("delete_project"),
    false,
    "forwarded private checkpoint must not influence any resolved field",
  );
});
import type { RuntimeAgentMarkdownDefinition } from "../runtime/agent-definition.ts";

function createAgentConfig(
  overrides: Partial<RuntimeAgentMarkdownDefinition> = {},
): RuntimeAgentMarkdownDefinition {
  return {
    id: "veryfront",
    name: "Veryfront",
    description: "Veryfront agent",
    instructions: "Help the user.",
    model: "anthropic/claude-sonnet-4-6",
    thinking: { enabled: true, budgetTokens: 5000 },
    maxSteps: 12,
    ...overrides,
  };
}

Deno.test("getForwardedHostedModelId returns non-empty forwarded models", () => {
  assertEquals(getForwardedHostedModelId({ model: "opus" }), "opus");
  assertEquals(getForwardedHostedModelId({ model: "" }), undefined);
  assertEquals(getForwardedHostedModelId({ model: "   " }), undefined);
  assertEquals(getForwardedHostedModelId({ model: 42 }), undefined);
  assertEquals(getForwardedHostedModelId(undefined), undefined);
});

Deno.test("getForwardedHostedRuntimeOverrides parses non-empty forwarded runtime overrides", () => {
  assertEquals(getForwardedHostedRuntimeOverrides(undefined), undefined);
  assertEquals(getForwardedHostedRuntimeOverrides({ runtimeOverrides: "bad" }), undefined);
  assertEquals(getForwardedHostedRuntimeOverrides({ runtimeOverrides: null }), undefined);
  assertEquals(getForwardedHostedRuntimeOverrides({ runtimeOverrides: {} }), undefined);
  assertEquals(getForwardedHostedRuntimeOverrides({ runtimeOverrides: { thinking: 1000 } }), {
    thinking: 1000,
  });
  assertEquals(getForwardedHostedRuntimeOverrides({ maxOutputTokens: 1200 }), {
    maxOutputTokens: 1200,
  });
  assertEquals(
    getForwardedHostedRuntimeOverrides({ runtimeOverrides: { toolLoading: "eager" } }),
    undefined,
  );
});

Deno.test("resolveHostedRuntimeThinkingOverride applies optional thinking override", () => {
  const configuredThinking = { enabled: true, budgetTokens: 5000 };
  assertEquals(
    resolveHostedRuntimeThinkingOverride({
      configuredThinking,
      requestedThinking: undefined,
    }),
    configuredThinking,
  );
  assertEquals(
    resolveHostedRuntimeThinkingOverride({
      configuredThinking,
      requestedThinking: false,
    }),
    { enabled: false },
  );
  assertEquals(
    resolveHostedRuntimeThinkingOverride({
      configuredThinking: undefined,
      requestedThinking: 2000,
    }),
    { enabled: true, budgetTokens: 2000 },
  );
});

Deno.test("resolveHostedRuntimeRequestConfig prefers request model over forwarded and configured models", () => {
  const result = resolveHostedRuntimeRequestConfig({
    request: {
      model: "openai/gpt-5.2",
      forwardedProps: { model: "anthropic/claude-opus-4-6" },
    },
    agentConfig: createAgentConfig({ model: "anthropic/claude-haiku-4-5" }),
    resolveModelId: (model) => model ? `veryfront-cloud/${model}` : undefined,
  });

  assertEquals(result.requestedModel, "veryfront-cloud/openai/gpt-5.2");
});

describe("explicit hosted runtime tool denials", () => {
  it("resolveHostedRuntimeRequestConfig carries explicit tool denials through", () => {
    const result = resolveHostedRuntimeRequestConfig({
      request: { forwardedProps: {} },
      agentConfig: createAgentConfig({
        deniedTools: ["execute_skill_script", "load_skill", "load_skill_reference"],
      }),
      resolveModelId: (model) => model,
    });

    assertEquals(result.deniedToolNames, [
      "execute_skill_script",
      "load_skill",
      "load_skill_reference",
    ]);
  });

  it("resolveHostedRuntimeRequestConfig fails closed for tools true with denials", () => {
    const result = resolveHostedRuntimeRequestConfig({
      request: { forwardedProps: {} },
      agentConfig: createAgentConfig({
        tools: true,
        deniedTools: ["update_file"],
      }),
      resolveModelId: (model) => model,
    });

    assertEquals(result.requestedAllowedTools, []);
    assertEquals(result.includeRuntimeEssentialToolsWhenEmpty, false);
    assertEquals(result.deniedToolNames, ["update_file"]);
  });

  it("resolveHostedRuntimeRequestConfig resolves no denials when none are configured", () => {
    const result = resolveHostedRuntimeRequestConfig({
      request: { forwardedProps: {} },
      agentConfig: createAgentConfig(),
      resolveModelId: (model) => model,
    });

    assertEquals(result.deniedToolNames, undefined);
  });
});

Deno.test("resolveHostedRuntimeRequestConfig resolves overrides, thinking, max steps, and client profile", () => {
  const result = resolveHostedRuntimeRequestConfig({
    request: {
      model: "anthropic/claude-sonnet-4-6",
      forwardedProps: {
        veryfront: {
          client: {
            id: "veryfront-studio",
          },
        },
        runtimeOverrides: {
          allowedTools: ["read_file"],
          maxSteps: 8,
        },
      },
      runtimeOverrides: { thinking: false },
    },
    agentConfig: createAgentConfig({ maxSteps: 12 }),
    resolveModelId: (model) => model ? `veryfront-cloud/${model}` : undefined,
    resolveModelThinking: (model) =>
      model === "veryfront-cloud/anthropic/claude-sonnet-4-6"
        ? { enabled: true, budgetTokens: 2048 }
        : undefined,
  });

  assertEquals(result.effectiveRuntimeOverrides, { thinking: false });
  assertEquals(result.requestedMaxSteps, 12);
  assertEquals(result.requestedThinking, { enabled: false });
  assertEquals(result.clientProfile, {
    id: "veryfront-studio",
    type: "web",
    trusted: true,
    capabilities: [
      "ui_panels",
      "form_input",
      "media_display",
      "project_switching",
      "project.evals.read",
      "project.evals.write",
      "project.evals.run",
    ],
  });
});

Deno.test("resolveHostedRuntimeRequestConfig honors configured thinking before model defaults", () => {
  const resolveModelThinking = (model: string | undefined) =>
    model === "veryfront-cloud/anthropic/claude-sonnet-4-6"
      ? { enabled: true, budgetTokens: 2048 }
      : undefined;

  const disabledResult = resolveHostedRuntimeRequestConfig({
    request: {},
    agentConfig: createAgentConfig({
      model: "anthropic/claude-sonnet-4-6",
      thinking: { enabled: false },
    }),
    resolveModelId: (model) => model ? `veryfront-cloud/${model}` : undefined,
    resolveModelThinking,
  });

  assertEquals(disabledResult.requestedThinking, { enabled: false });

  const omittedResult = resolveHostedRuntimeRequestConfig({
    request: {},
    agentConfig: createAgentConfig({
      model: "anthropic/claude-sonnet-4-6",
      thinking: undefined,
    }),
    resolveModelId: (model) => model ? `veryfront-cloud/${model}` : undefined,
    resolveModelThinking,
  });

  assertEquals(omittedResult.requestedThinking, { enabled: true, budgetTokens: 2048 });
});

Deno.test("resolveHostedRuntimeRequestConfig uses forwarded overrides when request overrides are absent", () => {
  const result = resolveHostedRuntimeRequestConfig({
    request: {
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["read_file"],
          maxSteps: 8,
        },
        maxOutputTokens: 1200,
      },
    },
    agentConfig: createAgentConfig({ maxSteps: 12 }),
    resolveModelId: (model) => model ? `veryfront-cloud/${model}` : undefined,
  });

  assertEquals(result.effectiveRuntimeOverrides, {
    allowedTools: ["read_file"],
    maxSteps: 8,
    maxOutputTokens: 1200,
  });
  assertEquals(result.requestedMaxSteps, 8);
  assertEquals(result.requestedMaxOutputTokens, 1200);
});

Deno.test("resolveHostedRuntimeRequestConfig defaults to configured agent tools", () => {
  const result = resolveHostedRuntimeRequestConfig({
    request: {},
    agentConfig: createAgentConfig({
      tools: ["get_agent", "get_agent_source", "update_agent"],
      delegates: ["writer"],
      providerTools: ["web_search"],
    }),
    resolveModelId: (model) => model,
  });

  assertEquals(result.requestedAllowedTools, [
    "get_agent",
    "get_agent_source",
    "update_agent",
    "agent_writer",
  ]);
  assertEquals(result.requestedAllowedProviderTools, ["web_search"]);
  assertEquals(result.includeRuntimeEssentialToolsWhenEmpty, true);
});

Deno.test("resolveHostedRuntimeRequestConfig only lets request tool overrides narrow configured tools", () => {
  const resolve = (allowedTools: string[]) => {
    const result = resolveHostedRuntimeRequestConfig({
      request: { runtimeOverrides: { allowedTools } },
      agentConfig: createAgentConfig({
        tools: ["get_agent", "update_agent"],
        providerTools: ["web_search"],
      }),
      resolveModelId: (model) => model,
    });
    assertEquals(
      result.requestedAllowedProviderTools,
      allowedTools.includes("web_search") ? ["web_search"] : [],
    );
    assertEquals(result.includeRuntimeEssentialToolsWhenEmpty, false);
    return result.requestedAllowedTools;
  };

  assertEquals(resolve(["unbound_tool", "update_agent", "web_search"]), [
    "update_agent",
  ]);
  assertEquals(resolve([]), []);
});

Deno.test("resolveHostedRuntimeRequestConfig preserves explicitly requested canonical delegation", () => {
  const resolve = (
    skills: RuntimeAgentMarkdownDefinition["skills"],
    deniedTools: string[] = [],
  ) =>
    resolveHostedRuntimeRequestConfig({
      request: {
        runtimeOverrides: { allowedTools: ["get_file", "veryfront__invoke_agent"] },
      },
      agentConfig: createAgentConfig({
        tools: ["get_file"],
        deniedTools,
        skills,
      }),
      resolveModelId: (model) => model,
    }).requestedAllowedTools;

  assertEquals(resolve(["plan"]), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve("plan"), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve({ plan: true }), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve(true), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve(undefined), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve(false), ["get_file"]);
  assertEquals(resolve([]), ["get_file"]);
  assertEquals(resolve({ plan: false }), ["get_file"]);
  assertEquals(resolve(["plan"], ["veryfront__invoke_agent"]), ["get_file"]);
});

Deno.test("resolveHostedRuntimeRequestConfig maps implicit legacy delegation to canonical", () => {
  const resolve = (
    skills: RuntimeAgentMarkdownDefinition["skills"],
    deniedTools: string[] = [],
  ) =>
    resolveHostedRuntimeRequestConfig({
      request: {
        runtimeOverrides: { allowedTools: ["get_file", "invoke_agent"] },
      },
      agentConfig: createAgentConfig({
        tools: ["get_file"],
        deniedTools,
        skills,
      }),
      resolveModelId: (model) => model,
    }).requestedAllowedTools;

  assertEquals(resolve(["plan"]), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve("plan"), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve({ plan: true }), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve(true), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve(undefined), ["get_file", "veryfront__invoke_agent"]);
  assertEquals(resolve(false), ["get_file"]);
  assertEquals(resolve([]), ["get_file"]);
  assertEquals(resolve({ plan: false }), ["get_file"]);
  assertEquals(resolve(["plan"], ["veryfront__invoke_agent"]), ["get_file"]);
});

Deno.test("resolveHostedRuntimeRequestConfig preserves configured project legacy delegation", () => {
  const result = resolveHostedRuntimeRequestConfig({
    request: {
      runtimeOverrides: { allowedTools: ["get_file", "invoke_agent"] },
    },
    agentConfig: createAgentConfig({
      tools: ["get_file", "invoke_agent"],
      skills: ["plan"],
    }),
    resolveModelId: (model) => model,
  });

  assertEquals(result.requestedAllowedTools, ["get_file", "invoke_agent"]);
});

Deno.test("implicit delegation respects either platform denial and preserves explicit project grants", () => {
  const resolve = (tools: string[], deniedTools: string[]) =>
    resolveHostedRuntimeRequestConfig({
      request: { runtimeOverrides: { allowedTools: ["invoke_agent"] } },
      agentConfig: createAgentConfig({ tools, deniedTools, skills: ["plan"] }),
      resolveModelId: (model) => model,
    }).requestedAllowedTools;
  assertEquals(resolve([], ["veryfront__invoke_agent"]), []);
  assertEquals(resolve([], ["invoke_agent"]), []);
  assertEquals(resolve(["invoke_agent"], ["veryfront__invoke_agent"]), ["invoke_agent"]);
});

describe("resolveHostedRuntimeRequestConfig", () => {
  it("distinguishes unrestricted and omitted agent tools", () => {
    const resolve = (
      tools: RuntimeAgentMarkdownDefinition["tools"],
      providerTools?: string[],
    ) => {
      const result = resolveHostedRuntimeRequestConfig({
        request: {},
        agentConfig: createAgentConfig({ tools, providerTools }),
        resolveModelId: (model) => model,
      });
      return {
        tools: result.requestedAllowedTools,
        providerTools: result.requestedAllowedProviderTools,
        includeRuntimeEssentialToolsWhenEmpty: result.includeRuntimeEssentialToolsWhenEmpty,
      };
    };

    assertEquals(resolve(true), {
      tools: undefined,
      providerTools: [],
      includeRuntimeEssentialToolsWhenEmpty: true,
    });
    assertEquals(resolve(undefined), {
      tools: [],
      providerTools: [],
      includeRuntimeEssentialToolsWhenEmpty: true,
    });
    assertEquals(resolve(undefined, ["web_search"]), {
      tools: [],
      providerTools: ["web_search"],
      includeRuntimeEssentialToolsWhenEmpty: true,
    });
    assertEquals(resolve(false, ["web_search"]), {
      tools: [],
      providerTools: ["web_search"],
      includeRuntimeEssentialToolsWhenEmpty: false,
    });
  });
});

it("authored knowledge supplies its loader independently and client overrides only narrow", () => {
  const input = {
    configuredTools: undefined,
    configuredDelegates: undefined,
    configuredSkills: false as const,
    configuredKnowledge: { "knowledge/support/**": true },
  };
  assertEquals(resolveHostedRuntimeAllowedTools({ ...input, requestedTools: undefined }), [
    "veryfront__search_knowledge",
  ]);
  assertEquals(resolveHostedRuntimeAllowedTools({ ...input, requestedTools: [] }), []);
  assertEquals(
    resolveHostedRuntimeAllowedTools({
      ...input,
      requestedTools: ["veryfront__search_knowledge", "get_file"],
    }),
    ["veryfront__search_knowledge"],
  );
});

it("authored no-tools denies configured helpers and requested callable tools", () => {
  const input = {
    configuredTools: false as const,
    configuredDelegates: ["writer"],
    configuredSkills: ["visible-guide"],
    configuredKnowledge: true as const,
  };
  assertEquals(resolveHostedRuntimeAllowedTools({ ...input, requestedTools: undefined }), []);
  assertEquals(
    resolveHostedRuntimeAllowedTools({
      ...input,
      requestedTools: ["veryfront__load_skill", "veryfront__search_knowledge", "agent_writer"],
    }),
    [],
  );
});

it("explicit hosted grants require own data configuration and array entries", () => {
  const name = "veryfront__load_skill";
  assertEquals(hasExplicitHostedToolName({ tools: [name] }, name), true);
  const inherited = {};
  Object.setPrototypeOf(inherited, { tools: [name] });
  assertEquals(hasExplicitHostedToolName(inherited, name), false);
  let reads = 0;
  const accessor = {
    get tools(): string[] {
      reads++;
      return [name];
    },
  };
  assertEquals(hasExplicitHostedToolName(accessor, name), false);
  const entries: string[] = [];
  entries.length = 1;
  Object.setPrototypeOf(entries, { 0: name });
  assertEquals(hasExplicitHostedToolName({ tools: entries }, name), false);
  assertEquals(reads, 0);
});

it("authored parallel tool control does not alter allowed tool intersection", () => {
  for (const value of [false, true, undefined]) {
    const result = resolveHostedRuntimeRequestConfig({
      request: { runtimeOverrides: { allowedTools: ["read_file"] } },
      agentConfig: {
        parallelToolCalls: value,
        tools: ["read_file", "write_file"],
        deniedTools: ["write_file"],
        skills: false,
      },
      resolveModelId: (id) => id,
    });
    assertEquals(result.requestedParallelToolCalls, value);
    assertEquals(Object.hasOwn(result, "requestedParallelToolCalls"), value !== undefined);
    assertEquals(result.requestedAllowedTools, ["read_file"]);
  }
});

it("accepts only a true stream masking override", () => {
  assertEquals(
    getForwardedHostedRuntimeOverrides({ runtimeOverrides: { filterStreamedPII: true } }),
    { filterStreamedPII: true },
  );
  for (const value of [false, null, "true", 1]) {
    assertEquals(
      getRuntimeAgentRuntimeOverridesSchema().safeParse({ filterStreamedPII: value }).success,
      false,
    );
    assertEquals(
      getForwardedHostedRuntimeOverrides({ runtimeOverrides: { filterStreamedPII: value } }),
      undefined,
    );
  }
});
