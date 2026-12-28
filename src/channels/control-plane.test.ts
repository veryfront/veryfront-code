import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { schemaToJsonSchema } from "#veryfront/schemas/json-schema.ts";
import { schemaIdentitySha256 } from "#veryfront/schemas/schema-identity.ts";
import type { Agent, SuggestionsConfig } from "#veryfront/agent";
import { createRuntimeAgentFromMarkdownDefinition } from "#veryfront/agent";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { getApiBaseUrlEnv } from "#veryfront/config/env.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  __setAgentAvatarUrlFetchForTests,
  clearAgentAvatarUrlCache,
} from "#veryfront/agent/runtime/agent-avatar-url.ts";
import { registerSkill } from "#veryfront/skill/registry.ts";
import { prompt } from "#veryfront/prompt/factory.ts";
import { promptRegistry, promptRegistryInternal } from "#veryfront/prompt/registry.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import type { HandlerContext } from "#veryfront/types";
import { normalizeAgentMetadata } from "#veryfront/agent/react/use-agent-metadata.ts";
import {
  getRuntimeAgentPublicMetadata,
  isConfigOptionalControlPlaneRequest,
  isConfigOptionalControlPlaneRunRequest,
  isControlPlaneSurfaceRoute,
  listRuntimeAgents,
  resolveAgentSkills,
  RuntimeAgentListResponseSchema,
} from "./control-plane.ts";

function createHandlerContext(): HandlerContext {
  return {
    projectDir: "/project",
    adapter: {
      env: { get: () => undefined },
      fs: {},
    },
    securityConfig: null,
    projectSlug: "demo-project",
    projectId: "proj-1",
    isLocalProject: false,
  } as unknown as HandlerContext;
}

function createAgent(overrides: {
  id?: string;
  name?: string;
  avatarUrl?: string;
  avatar_url?: string;
  description?: string;
  model?: string;
  version?: string;
  skills?: true | string[];
  suggestions?: SuggestionsConfig;
  outputSchema?: unknown;
  visibility?: "account" | "project";
  listed?: boolean;
} = {}): Agent {
  return {
    id: overrides.id ?? "agent-1",
    config: {
      system: "You are helpful.",
      model: overrides.model ?? "anthropic/claude-sonnet-4-6",
      name: overrides.name ?? "Support",
      avatarUrl: overrides.avatarUrl,
      avatar_url: overrides.avatar_url,
      description: overrides.description ?? "Helps with support questions",
      version: overrides.version ?? "2.0.0",
      skills: overrides.skills,
      suggestions: overrides.suggestions,
      outputSchema: overrides.outputSchema,
      ...(overrides.visibility === undefined ? {} : { visibility: overrides.visibility }),
      ...(overrides.listed === undefined ? {} : { listed: overrides.listed }),
    } as unknown as Agent["config"],
    generate: async () => ({}) as never,
    stream: async () => ({ toDataStreamResponse: () => new Response() } as never),
    respond: async () => new Response(),
    getMemory: () => ({} as never),
    getMemoryStats: async () => ({
      totalMessages: 0,
      estimatedTokens: 0,
      type: "conversation",
    }),
    clearMemory: async () => {},
  };
}

describe("control-plane run route classification", () => {
  it("reserves only the exact signed runtime capabilities operation", () => {
    assertEquals(
      isControlPlaneSurfaceRoute("POST", "/api/control-plane/runtime/capabilities"),
      true,
    );
    assertEquals(
      isControlPlaneSurfaceRoute("GET", "/api/control-plane/runtime/capabilities"),
      false,
    );
    assertEquals(
      isControlPlaneSurfaceRoute("POST", "/api/control-plane/runtime/capabilities/extra"),
      false,
    );
    assertEquals(
      isConfigOptionalControlPlaneRequest("POST", "/api/control-plane/runtime/capabilities"),
      true,
    );
    assertEquals(
      isConfigOptionalControlPlaneRunRequest("POST", "/api/control-plane/runtime/capabilities"),
      false,
    );
    assertEquals(
      isConfigOptionalControlPlaneRequest("POST", "/api/control-plane/runtime/capabilities/extra"),
      false,
    );
  });
  for (
    const { method, pathname } of [
      { method: "POST", pathname: "/api/control-plane/runs/run_1/stream" },
      { method: "POST", pathname: "/api/control-plane/runs/run_1/resume" },
      { method: "DELETE", pathname: "/api/control-plane/runs/run_1" },
    ]
  ) {
    it(`treats ${method} ${pathname} as config optional`, () => {
      assertEquals(isConfigOptionalControlPlaneRunRequest(method, pathname), true);
    });
  }

  for (
    const { method, pathname } of [
      { method: "POST", pathname: "/api/control-plane/runs/run_1/execute" },
      { method: "GET", pathname: "/api/control-plane/runs/run_1/stream" },
      { method: "DELETE", pathname: "/api/control-plane/runs/run_1/extra" },
      { method: "POST", pathname: "/page" },
    ]
  ) {
    it(`keeps ${method} ${pathname} strict`, () => {
      assertEquals(isConfigOptionalControlPlaneRunRequest(method, pathname), false);
    });
  }
});

describe("channels/control-plane", () => {
  describe("listRuntimeAgents", () => {
    it("qualifies boolean output only in the complete pair and omits unknown conversions", async () => {
      for (const outputSchema of [true, false, { invalid: () => "secret" }]) {
        const response = await listRuntimeAgents(createHandlerContext(), {
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: () => createAgent({ outputSchema }),
          getAllAgentIds: () => ["assistant"],
        });
        const entry = response.agents[0]!;
        assertEquals(entry.output_schema, undefined);
        if (typeof outputSchema === "boolean") {
          assertEquals(entry.schema_snapshot?.state, "captured");
          assertEquals(entry.schema_snapshot?.input, null);
          assertEquals(entry.schema_snapshot?.output?.schema, outputSchema);
          assertEquals(entry.schema_snapshot?.output?.sha256.length, 64);
        } else {
          assertEquals(entry.schema_snapshot, undefined);
        }
      }
    });

    it("lists an authored visibility and listed value and omits them when unset", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "sub-agent"
            ? createAgent({ id, name: "Sub", visibility: "project", listed: false })
            : createAgent({ id, name: "Default" }),
        getAllAgentIds: () => ["sub-agent", "default-agent"],
      });
      const [defaultEntry, subEntry] = response.agents;
      assertEquals(subEntry?.visibility, "project");
      assertEquals(subEntry?.listed, false);
      assertEquals(defaultEntry !== undefined && "visibility" in defaultEntry, false);
      assertEquals(defaultEntry !== undefined && "listed" in defaultEntry, false);
    });

    it("returns canonical runtime agents sorted by name", async () => {
      let discoveryCalls = 0;

      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => {
          discoveryCalls += 1;
          return createEmptyDiscoveryResult();
        },
        getAgent: (id) => {
          if (id === "assistant-b") {
            return createAgent({
              id,
              name: "Beta",
              description: "Second assistant",
              model: "openai/gpt-5",
              version: "1.1.0",
            });
          }

          if (id === "assistant-a") {
            return createAgent({
              id,
              name: "Alpha",
              description: "Primary assistant",
              model: "anthropic/claude-sonnet-4-6",
              version: "2.0.0",
            });
          }

          return undefined;
        },
        getAllAgentIds: () => ["assistant-b", "assistant-a"],
      });

      assertEquals(discoveryCalls, 1);
      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [
            {
              id: "assistant-a",
              name: "Alpha",
              description: "Primary assistant",
              model: "anthropic/claude-sonnet-4-6",
              version: "2.0.0",
              schema_snapshot: { version: 1, state: "captured", input: null, output: null },
              skills: [],
            },
            {
              id: "assistant-b",
              name: "Beta",
              description: "Second assistant",
              model: "openai/gpt-5",
              version: "1.1.0",
              schema_snapshot: { version: 1, state: "captured", input: null, output: null },
              skills: [],
            },
          ],
        }),
      );
    });

    it("filters missing agents and falls back to the runtime id when config metadata is absent", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant-z"
            ? {
              ...createAgent({ id }),
              config: {
                system: "You are helpful.",
                name: "",
              } as unknown as Agent["config"],
            }
            : undefined,
        getAllAgentIds: () => ["assistant-z", "assistant-missing"],
      });

      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "assistant-z",
            name: "assistant-z",
            description: null,
            model: null,
            version: null,
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
          }],
        }),
      );
    });

    it("uses the registry id for discovered agents whose factory id was auto-generated", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "researcher"
            ? {
              ...createAgent({ id: "agent_123" }),
              config: {
                system: "You are helpful.",
                name: "",
              } as unknown as Agent["config"],
            }
            : undefined,
        getAllAgentIds: () => ["researcher"],
      });

      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "researcher",
            name: "researcher",
            description: null,
            model: null,
            version: null,
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
          }],
        }),
      );
    });

    it("returns markdown-defined runtime agents from the same registry contract", async () => {
      const markdownAgent = createRuntimeAgentFromMarkdownDefinition({
        id: "support",
        name: "Support",
        description: "Helps users",
        model: "openai/gpt-5.4",
        maxSteps: 4,
        instructions: "Help users from markdown.",
      });

      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => id === "support" ? markdownAgent : undefined,
        getAllAgentIds: () => ["support"],
      });

      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "support",
            name: "Support",
            description: "Helps users",
            model: "openai/gpt-5.4",
            version: null,
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
          }],
        }),
      );
    });

    it("includes resolved skill metadata for agents with an omitted selector", async () => {
      skillRegistryInternal.clearAll();
      registerSkill("writer-helper", {
        id: "writer-helper",
        metadata: {
          name: "Writer Helper",
          description: "Turns rough notes into polished copy",
        },
        rootPath: "/project/skills/writer-helper",
      });

      try {
        const response = await listRuntimeAgents(createHandlerContext(), {
          ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
          getAgent: (id) => id === "assistant" ? createAgent({ id }) : undefined,
          getAllAgentIds: () => ["assistant"],
        });

        assertEquals(
          response,
          RuntimeAgentListResponseSchema.parse({
            agents: [{
              id: "assistant",
              name: "Support",
              description: "Helps with support questions",
              model: "anthropic/claude-sonnet-4-6",
              version: "2.0.0",
              schema_snapshot: { version: 1, state: "captured", input: null, output: null },
              skills: [{
                id: "writer-helper",
                name: "Writer Helper",
                description: "Turns rough notes into polished copy",
              }],
            }],
          }),
        );
      } finally {
        skillRegistryInternal.clearAll();
      }
    });

    it("includes typed suggestions when an agent defines them", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant"
            ? createAgent({
              id,
              suggestions: {
                welcomeMessage: "How can I help you?",
                suggestions: [
                  {
                    type: "prompt",
                    title: "Plan work",
                    prompt: "Help me turn this idea into a concrete plan.",
                  },
                  {
                    type: "prompt",
                    id: "project-planning-prompt",
                  },
                  {
                    type: "task",
                    id: "research-topic",
                  },
                ],
              },
            })
            : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "assistant",
            name: "Support",
            description: "Helps with support questions",
            model: "anthropic/claude-sonnet-4-6",
            version: "2.0.0",
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
            suggestions: {
              welcomeMessage: "How can I help you?",
              suggestions: [
                {
                  type: "prompt",
                  title: "Plan work",
                  prompt: "Help me turn this idea into a concrete plan.",
                },
                {
                  type: "task",
                  id: "research-topic",
                },
              ],
            },
          }],
        }),
        "an unregistered prompt reference is left out; the rest still show",
      );
    });

    it("normalizes flat Studio suggestions for runtime clients", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant"
            ? createAgent({
              id,
              suggestions: [
                "Review status",
                {
                  title: "Summarize",
                  prompt: "Summarize the latest context.",
                },
                {
                  type: "prompt",
                  title: "Plan work",
                  prompt: "Turn this idea into a concrete plan.",
                },
              ],
            })
            : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(response.agents[0]?.suggestions, {
        suggestions: [
          {
            type: "prompt",
            title: "Review status",
            prompt: "Review status",
          },
          {
            type: "prompt",
            title: "Summarize",
            prompt: "Summarize the latest context.",
          },
          {
            type: "prompt",
            title: "Plan work",
            prompt: "Turn this idea into a concrete plan.",
          },
        ],
      });
    });

    it("serializes a source avatarUrl as control-plane avatar_url", async () => {
      const avatarUrl = "https://cdn.example.com/agents/support.svg";
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant"
            ? createAgent({
              id,
              avatarUrl,
            })
            : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(response.agents[0]?.avatar_url, avatarUrl);
      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "assistant",
            name: "Support",
            avatar_url: avatarUrl,
            description: "Helps with support questions",
            model: "anthropic/claude-sonnet-4-6",
            version: "2.0.0",
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
          }],
        }),
      );
    });

    it("leaves a root-relative avatar out of the control-plane listing but keeps it public", async () => {
      // The ai-agent starter ships `avatarUrl: "/avatar.svg"`, a file on the
      // project's own host. The listing schema requires an absolute URL.
      const agent = createAgent({ id: "assistant", avatarUrl: "/avatar.svg" });
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => id === "assistant" ? agent : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(response.agents.length, 1);
      assertEquals("avatar_url" in response.agents[0]!, false);
      assertEquals(
        (await getRuntimeAgentPublicMetadata("assistant", agent)).avatar_url,
        "/avatar.svg",
      );
    });

    it("lists a contract outputSchema as the JSON Schema document the runtime validates against", async () => {
      const outputSchema = defineSchema((v) =>
        v.object({ category: v.enum(["billing", "technical"]), confidence: v.number() })
      )();
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => (id === "classifier" ? createAgent({ id, outputSchema }) : undefined),
        getAllAgentIds: () => ["classifier"],
      });

      assertEquals(response.agents[0]?.output_schema, schemaToJsonSchema(outputSchema));
      // The document crosses HTTP as JSON; it must arrive unchanged so the API hashes what the
      // runtime hashes.
      const received = JSON.parse(JSON.stringify(response.agents[0]?.output_schema));
      assertEquals(
        await schemaIdentitySha256(received),
        await schemaIdentitySha256(outputSchema),
      );
    });

    it("lists a raw JSON Schema outputSchema as declared", async () => {
      const outputSchema = {
        type: "object",
        properties: { headline: { type: "string" } },
        required: ["headline"],
      };
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => (id === "writer" ? createAgent({ id, outputSchema }) : undefined),
        getAllAgentIds: () => ["writer"],
      });

      assertEquals(response.agents[0]?.output_schema, outputSchema);
    });

    it("omits an outputSchema that cannot be converted and keeps listing the agent", async () => {
      const outputSchema = { __zod: true, parse() {}, safeParse() {} };
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => (id === "broken" ? createAgent({ id, outputSchema }) : undefined),
        getAllAgentIds: () => ["broken"],
      });

      assertEquals(response.agents[0]?.id, "broken");
      assertEquals("output_schema" in (response.agents[0] ?? {}), false);
    });

    it("omits output_schema for an agent that declares none", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) => (id === "assistant" ? createAgent({ id }) : undefined),
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals("output_schema" in (response.agents[0] ?? {}), false);
    });

    it("omits invalid suggestions instead of failing the whole agent list", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant"
            ? {
              ...createAgent({ id }),
              config: {
                ...createAgent({ id }).config,
                suggestions: {
                  welcomeMessage: "How can I help you?",
                },
              } as unknown as Agent["config"],
            }
            : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "assistant",
            name: "Support",
            description: "Helps with support questions",
            model: "anthropic/claude-sonnet-4-6",
            version: "2.0.0",
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
          }],
        }),
      );
    });

    it("omits legacy suggestion payloads with unsupported fields", async () => {
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant"
            ? {
              ...createAgent({ id }),
              config: {
                ...createAgent({ id }).config,
                suggestions: {
                  suggestions: [
                    {
                      id: "plan-work",
                      type: "prompt",
                      title: "Plan work",
                      description: "Turn an idea into clear next steps",
                      prompt: "Help me turn this idea into a concrete plan.",
                    },
                    {
                      id: "research-topic",
                      type: "task",
                      title: "Research a topic",
                      task: "Research this topic and summarize the key findings",
                    },
                  ],
                },
              } as unknown as Agent["config"],
            }
            : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(
        response,
        RuntimeAgentListResponseSchema.parse({
          agents: [{
            id: "assistant",
            name: "Support",
            description: "Helps with support questions",
            model: "anthropic/claude-sonnet-4-6",
            version: "2.0.0",
            schema_snapshot: { version: 1, state: "captured", input: null, output: null },
            skills: [],
          }],
        }),
      );
    });
  });
});

it("resolveAgentSkills includes the agent's own skills and excludes others'", () => {
  skillRegistryInternal.clearAll();
  try {
    registerSkill("global-howto", {
      id: "global-howto",
      metadata: { name: "global-howto", description: "Global guide" },
      rootPath: "/nonexistent/global-howto",
    });
    registerSkill("researcher--cite", {
      id: "researcher--cite",
      metadata: { name: "cite", description: "Cite sources" },
      rootPath: "/nonexistent/cite",
      ownerAgentId: "researcher",
      shortName: "cite",
    });

    const researcher = { id: "researcher", config: { skills: true } } as unknown as Agent;
    const researcherSkills = resolveAgentSkills(researcher).map((skill) => skill.id).sort();
    assertEquals(researcherSkills, ["global-howto", "researcher--cite"]);

    const writer = { id: "writer", config: { skills: true } } as unknown as Agent;
    const writerSkills = resolveAgentSkills(writer).map((skill) => skill.id);
    assertEquals(writerSkills, ["global-howto"]);

    const defaultWriter = { id: "writer", config: {} } as unknown as Agent;
    assertEquals(resolveAgentSkills(defaultWriter).map((skill) => skill.id), ["global-howto"]);

    const emptyWriter = { id: "writer", config: { skills: [] } } as unknown as Agent;
    assertEquals(resolveAgentSkills(emptyWriter), [], "skills: [] advertises no skills");

    const disabledWriter = { id: "writer", config: { skills: false } } as unknown as Agent;
    assertEquals(resolveAgentSkills(disabledWriter), [], "skills: false advertises no skills");
  } finally {
    skillRegistryInternal.clearAll();
  }
});

describe("prompt-reference suggestions", () => {
  function registerPrompts(): void {
    promptRegistry.register(
      "triage-ticket",
      prompt({
        id: "triage-ticket",
        description: "Triage a support ticket",
        content: "You triage tickets. Classify severity and owner.",
        suggestion: "Triage the newest open ticket.",
        mcp: { title: "Triage a ticket" },
      }),
    );
    promptRegistry.register(
      "weekly-summary",
      prompt({
        id: "weekly-summary",
        description: "Summarize the week",
        content: "Summarize what shipped this week.",
        suggestion: "Summarize what shipped this week.",
      }),
    );
    promptRegistry.register(
      "untitled",
      prompt({
        id: "untitled",
        description: "",
        content: "Draft a release note.",
        suggestion: "Draft a release note.",
      }),
    );
    promptRegistry.register(
      "customer-reply",
      prompt({
        id: "customer-reply",
        description: "Reply to a customer",
        content: "Write a reply to {customer}.",
        suggestion: "Reply to a customer.",
        mcp: { arguments: [{ name: "customer", required: true }] },
      }),
    );
  }

  function captureSuggestionLogs(): { records: LogEntry[]; stop: () => void } {
    const records: LogEntry[] = [];
    const stop = __subscribeLogRecordEmitter((entry) => {
      if (entry.component === "agent-suggestions") records.push(entry);
    });
    return { records, stop };
  }

  it("resolves a prompt reference to the prompt's title and suggestion", async () => {
    promptRegistryInternal.clearAll();
    try {
      registerPrompts();
      const metadata = await getRuntimeAgentPublicMetadata(
        "support",
        createAgent({ suggestions: [{ type: "prompt", id: "triage-ticket" }] }),
      );

      assertEquals(metadata.suggestions, {
        suggestions: [{
          type: "prompt",
          id: "triage-ticket",
          title: "Triage a ticket",
          prompt: "Triage the newest open ticket.",
        }],
      });
    } finally {
      promptRegistryInternal.clearAll();
    }
  });

  it("labels a starter with the description, then the id", async () => {
    promptRegistryInternal.clearAll();
    try {
      registerPrompts();
      const metadata = await getRuntimeAgentPublicMetadata(
        "support",
        createAgent({
          suggestions: {
            welcomeMessage: "What should we do?",
            suggestions: [
              { type: "prompt", id: "weekly-summary" },
              { type: "prompt", id: "untitled" },
            ],
          },
        }),
      );

      assertEquals(metadata.suggestions, {
        welcomeMessage: "What should we do?",
        suggestions: [
          {
            type: "prompt",
            id: "weekly-summary",
            title: "Summarize the week",
            prompt: "Summarize what shipped this week.",
          },
          {
            type: "prompt",
            id: "untitled",
            title: "untitled",
            prompt: "Draft a release note.",
          },
        ],
      });
    } finally {
      promptRegistryInternal.clearAll();
    }
  });

  it("leaves out a missing or required-argument prompt and keeps the rest", async () => {
    promptRegistryInternal.clearAll();
    const logs = captureSuggestionLogs();
    try {
      registerPrompts();
      const metadata = await getRuntimeAgentPublicMetadata(
        "support",
        createAgent({
          suggestions: [
            "Review status",
            { type: "prompt", id: "missing-prompt" },
            { type: "prompt", id: "customer-reply" },
            { type: "prompt", id: "triage-ticket" },
            { type: "task", id: "research-topic" },
          ],
        }),
      );

      assertEquals(metadata.suggestions, {
        suggestions: [
          { type: "prompt", title: "Review status", prompt: "Review status" },
          {
            type: "prompt",
            id: "triage-ticket",
            title: "Triage a ticket",
            prompt: "Triage the newest open ticket.",
          },
          { type: "task", id: "research-topic" },
        ],
      });
      assertEquals(
        logs.records.map((record) => ({
          level: record.level,
          agentId: record.agent_id,
          promptId: record.context?.promptId,
          reason: record.context?.reason,
        })),
        [
          {
            level: "warn",
            agentId: "support",
            promptId: "missing-prompt",
            reason: "prompt-not-found",
          },
          {
            level: "warn",
            agentId: "support",
            promptId: "customer-reply",
            reason: "prompt-requires-arguments",
          },
        ],
      );
    } finally {
      logs.stop();
      promptRegistryInternal.clearAll();
    }
  });

  it("keeps inline suggestions unchanged", async () => {
    promptRegistryInternal.clearAll();
    const metadata = await getRuntimeAgentPublicMetadata(
      "support",
      createAgent({
        suggestions: [
          "Review status",
          { title: "Summarize", prompt: "Summarize the latest context." },
          { type: "prompt", title: "Plan work", prompt: "Turn this idea into a concrete plan." },
        ],
      }),
    );

    assertEquals(metadata.suggestions, {
      suggestions: [
        { type: "prompt", title: "Review status", prompt: "Review status" },
        { type: "prompt", title: "Summarize", prompt: "Summarize the latest context." },
        { type: "prompt", title: "Plan work", prompt: "Turn this idea into a concrete plan." },
      ],
    });
  });

  it("leaves out a prompt without a suggestion and never renders it", async () => {
    promptRegistryInternal.clearAll();
    const logs = captureSuggestionLogs();
    const calls = { getContent: 0, generate: 0 };
    try {
      registerPrompts();
      promptRegistry.register("content-only", {
        id: "content-only",
        description: "Has content but no suggestion",
        getContent: () => {
          calls.getContent += 1;
          return Promise.resolve("Rendered content.");
        },
      });
      promptRegistry.register(
        "generated",
        prompt({
          id: "generated",
          description: "Generates its content",
          generate: () => {
            calls.generate += 1;
            return "Generated content.";
          },
        }),
      );
      promptRegistry.register(
        "blank-suggestion",
        prompt({
          id: "blank-suggestion",
          description: "Blank suggestion",
          content: "Some content.",
          suggestion: "   ",
        }),
      );

      const metadata = await getRuntimeAgentPublicMetadata(
        "support",
        createAgent({
          suggestions: [
            { type: "prompt", id: "content-only" },
            { type: "prompt", id: "generated" },
            { type: "prompt", id: "blank-suggestion" },
            { type: "prompt", id: "triage-ticket" },
          ],
        }),
      );

      assertEquals(metadata.suggestions, {
        suggestions: [{
          type: "prompt",
          id: "triage-ticket",
          title: "Triage a ticket",
          prompt: "Triage the newest open ticket.",
        }],
      });
      assertEquals(calls, { getContent: 0, generate: 0 }, "a starter never renders its prompt");
      assertEquals(
        logs.records.map((record) => ({
          promptId: record.context?.promptId,
          reason: record.context?.reason,
        })),
        [
          { promptId: "content-only", reason: "prompt-no-suggestion" },
          { promptId: "generated", reason: "prompt-no-suggestion" },
          { promptId: "blank-suggestion", reason: "prompt-no-suggestion" },
        ],
      );
    } finally {
      logs.stop();
      promptRegistryInternal.clearAll();
    }
  });

  it("drops only the malformed entry, not the agent's other suggestions", async () => {
    const metadata = await getRuntimeAgentPublicMetadata(
      "support",
      {
        ...createAgent(),
        config: {
          ...createAgent().config,
          suggestions: {
            suggestions: [
              { type: "prompt", title: "Plan work", prompt: "Turn this idea into a plan." },
              { type: "prompt", title: "No prompt text" },
              { type: "task", id: "research-topic", title: "Unsupported field" },
            ],
          },
        } as unknown as Agent["config"],
      },
    );

    assertEquals(metadata.suggestions, {
      suggestions: [
        { type: "prompt", title: "Plan work", prompt: "Turn this idea into a plan." },
      ],
    });
  });

  it("rejects a configured prompt starter that carries both an id and inline text", async () => {
    promptRegistryInternal.clearAll();
    const logs = captureSuggestionLogs();
    try {
      registerPrompts();
      const metadata = await getRuntimeAgentPublicMetadata(
        "support",
        {
          ...createAgent(),
          config: {
            ...createAgent().config,
            suggestions: [
              {
                type: "prompt",
                id: "triage-ticket",
                title: "Configured title",
                prompt: "Configured text.",
              },
              {
                type: "prompt",
                id: "not-registered",
                title: "Configured title",
                prompt: "Configured text.",
              },
              { type: "prompt", id: "weekly-summary" },
            ],
          } as unknown as Agent["config"],
        },
      );

      assertEquals(metadata.suggestions, {
        suggestions: [{
          type: "prompt",
          id: "weekly-summary",
          title: "Summarize the week",
          prompt: "Summarize what shipped this week.",
        }],
      });
      assertEquals(logs.records, [], "a rejected entry is never resolved against the registry");
    } finally {
      logs.stop();
      promptRegistryInternal.clearAll();
    }
  });

  it("warns once per agent for a skipped starter across metadata requests", async () => {
    promptRegistryInternal.clearAll();
    const logs = captureSuggestionLogs();
    try {
      registerPrompts();
      const agent = createAgent({
        suggestions: [
          { type: "prompt", id: "missing-prompt" },
          { type: "prompt", id: "customer-reply" },
          { type: "prompt", id: "triage-ticket" },
        ],
      });

      await getRuntimeAgentPublicMetadata("support", agent);
      await getRuntimeAgentPublicMetadata("support", agent);
      const metadata = await getRuntimeAgentPublicMetadata("support", agent);

      assertEquals(metadata.suggestions?.suggestions.length, 1);
      assertEquals(
        logs.records.map((record) => ({
          promptId: record.context?.promptId,
          reason: record.context?.reason,
        })),
        [
          { promptId: "missing-prompt", reason: "prompt-not-found" },
          { promptId: "customer-reply", reason: "prompt-requires-arguments" },
        ],
      );
    } finally {
      logs.stop();
      promptRegistryInternal.clearAll();
    }
  });

  it("warns again when a skipped starter's reason changes or it breaks after resolving", async () => {
    promptRegistryInternal.clearAll();
    const logs = captureSuggestionLogs();
    try {
      const agent = createAgent({ suggestions: [{ type: "prompt", id: "release-note" }] });
      const reasons = () => logs.records.map((record) => record.context?.reason);

      await getRuntimeAgentPublicMetadata("support", agent);
      assertEquals(reasons(), ["prompt-not-found"]);

      promptRegistry.register(
        "release-note",
        prompt({ id: "release-note", description: "Release note", content: "Draft it." }),
      );
      await getRuntimeAgentPublicMetadata("support", agent);
      await getRuntimeAgentPublicMetadata("support", agent);
      assertEquals(reasons(), ["prompt-not-found", "prompt-no-suggestion"]);

      promptRegistryInternal.clearAll();
      promptRegistry.register(
        "release-note",
        prompt({
          id: "release-note",
          description: "Release note",
          content: "Draft it.",
          suggestion: "Draft a release note.",
        }),
      );
      const resolved = await getRuntimeAgentPublicMetadata("support", agent);
      assertEquals(resolved.suggestions?.suggestions.length, 1);
      assertEquals(reasons().length, 2);

      promptRegistryInternal.clearAll();
      await getRuntimeAgentPublicMetadata("support", agent);
      assertEquals(reasons(), ["prompt-not-found", "prompt-no-suggestion", "prompt-not-found"]);

      await getRuntimeAgentPublicMetadata(
        "support",
        createAgent({ suggestions: [{ type: "prompt", id: "release-note" }] }),
      );
      assertEquals(reasons().length, 4, "another agent instance warns for itself");
    } finally {
      logs.stop();
      promptRegistryInternal.clearAll();
    }
  });

  it("drops whitespace-only entries the browser would reject", async () => {
    const metadata = await getRuntimeAgentPublicMetadata(
      "support",
      {
        ...createAgent(),
        config: {
          ...createAgent().config,
          suggestions: {
            suggestions: [
              "Good",
              " ",
              { title: "Blank prompt", prompt: "  " },
              { type: "prompt", title: "\t", prompt: "Blank title" },
              { type: "task", id: " " },
              { type: "task", id: "research-topic" },
            ],
          },
        } as unknown as Agent["config"],
      },
    );

    const expected = {
      suggestions: [
        { type: "prompt" as const, title: "Good", prompt: "Good" },
        { type: "task" as const, id: "research-topic" },
      ],
    };
    assertEquals(metadata.suggestions, expected);
    assertEquals(
      normalizeAgentMetadata(metadata).suggestions,
      expected,
    );
  });

  it("serves resolved references through the control-plane agent list", async () => {
    promptRegistryInternal.clearAll();
    try {
      registerPrompts();
      const response = await listRuntimeAgents(createHandlerContext(), {
        ensureProjectDiscovery: async () => createEmptyDiscoveryResult(),
        getAgent: (id) =>
          id === "assistant"
            ? createAgent({ id, suggestions: [{ type: "prompt", id: "triage-ticket" }] })
            : undefined,
        getAllAgentIds: () => ["assistant"],
      });

      assertEquals(response.agents[0]?.suggestions, {
        suggestions: [{
          type: "prompt",
          id: "triage-ticket",
          title: "Triage a ticket",
          prompt: "Triage the newest open ticket.",
        }],
      });
    } finally {
      promptRegistryInternal.clearAll();
    }
  });
});

describe("generated agent avatars in public metadata", () => {
  const avatarPath = "assets/agents/support/avatar-0123456789abcdef01234567.svg";
  const signedUrl = "https://storage.example.com/avatar.svg?signature=abc";

  afterEach(() => {
    clearAgentAvatarUrlCache();
    __setAgentAvatarUrlFetchForTests(undefined);
  });

  async function withSigningFetch<T>(
    fetch: (url: string) => Promise<Response>,
    fn: () => Promise<T>,
  ): Promise<T> {
    __setAgentAvatarUrlFetchForTests((url) => fetch(url));
    try {
      return await fn();
    } finally {
      __setAgentAvatarUrlFetchForTests(undefined);
    }
  }

  function avatarUrl(project = "demo-project") {
    return `${new URL(getApiBaseUrlEnv()).origin}/projects/${project}/uploads/${
      encodeURIComponent(avatarPath)
    }`;
  }

  function inRequest<T>(fn: () => Promise<T>): Promise<T> {
    return runWithRuntimeRequestContext(
      { projectSlug: "demo-project", token: "project-token", productionMode: true },
      fn,
    );
  }

  it("sends a signed URL for a generated avatar, since a visitor cannot read the project", async () => {
    const requested: string[] = [];
    const metadata = await withSigningFetch(
      (url) => {
        requested.push(url);
        return Promise.resolve(Response.json({ signed_url: signedUrl }));
      },
      () =>
        inRequest(() =>
          getRuntimeAgentPublicMetadata("support", createAgent({ avatarUrl: avatarUrl() }))
        ),
    );

    assertEquals(metadata.avatar_url, signedUrl);
    assertEquals(requested.length, 1);
  });

  it("leaves the avatar out when it cannot be signed, so the reader shows initials", async () => {
    const metadata = await withSigningFetch(
      () => Promise.resolve(Response.json({ detail: "Forbidden" }, { status: 403 })),
      () =>
        inRequest(() =>
          getRuntimeAgentPublicMetadata("support", createAgent({ avatarUrl: avatarUrl() }))
        ),
    );

    assertEquals(metadata.avatar_url, undefined);
  });

  it("sends an uploaded picture or another project's avatar unchanged without a request", async () => {
    let requests = 0;
    const uploaded = `${new URL(getApiBaseUrlEnv()).origin}/projects/demo-project/uploads/${
      encodeURIComponent("uploads/photo.png")
    }`;
    const [own, other] = await withSigningFetch(
      () => {
        requests++;
        return Promise.resolve(Response.json({ signed_url: signedUrl }));
      },
      () =>
        inRequest(() =>
          Promise.all([
            getRuntimeAgentPublicMetadata("support", createAgent({ avatarUrl: uploaded })),
            getRuntimeAgentPublicMetadata(
              "support",
              createAgent({ avatarUrl: avatarUrl("other-project") }),
            ),
          ])
        ),
    );

    assertEquals(own.avatar_url, uploaded);
    assertEquals(other.avatar_url, avatarUrl("other-project"));
    assertEquals(requests, 0);
  });
});
