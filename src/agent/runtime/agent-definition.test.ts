import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  applyClosedRuntimeToolSelector,
  createRuntimeAgentSystemMessages,
  getRuntimeAgentMarkdownDefinitionSchema,
  parseRuntimeAgentMarkdownDefinition,
} from "./agent-definition.ts";

it("parseRuntimeAgentMarkdownDefinition normalizes frontmatter and instructions", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "support-agent",
    content: `---
name: Support Agent
description: Helps users resolve issues
model: gpt-5.4
avatar-url: https://cdn.example.com/agents/support.svg
temperature: 0.2
thinking: 1200
max-steps: 8
max-step-output-tokens: 16384
provider-tools:
  - web_search
  - web_fetch
---

Follow the support runbook.
`,
  });

  assertEquals(result, {
    id: "support-agent",
    name: "Support Agent",
    description: "Helps users resolve issues",
    model: "gpt-5.4",
    avatarUrl: "https://cdn.example.com/agents/support.svg",
    temperature: 0.2,
    thinking: { enabled: true, budgetTokens: 1200 },
    maxSteps: 8,
    maxStepOutputTokens: 16_384,
    providerTools: ["web_search", "web_fetch"],
    instructions: "Follow the support runbook.",
  });
});

it("parseRuntimeAgentMarkdownDefinition falls back to id and handles boolean thinking", () => {
  assertEquals(
    parseRuntimeAgentMarkdownDefinition({
      id: "writer",
      content: `---
thinking: false
---
Draft concise copy.
`,
    }),
    {
      id: "writer",
      name: "writer",
      description: "",
      thinking: { enabled: false },
      instructions: "Draft concise copy.",
    },
  );

  assertEquals(
    parseRuntimeAgentMarkdownDefinition({
      id: "planner",
      content: `---
thinking: true
---
Create a plan.
`,
    }).thinking,
    { enabled: true },
  );
});

it("parseRuntimeAgentMarkdownDefinition preserves an explicit empty skill selector", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "specialist",
    content: `---
skills: []
---
Use only the authored instructions.
`,
  });

  assertEquals(result.skills, []);
});

it("parseRuntimeAgentMarkdownDefinition preserves disabled skills", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "specialist",
    content: `---
skills: false
---
Use only the authored instructions.
`,
  });

  assertEquals(result.skills, false);
});

it("runtime agent definitions preserve structured system metadata", () => {
  const instructions = [{
    role: "system" as const,
    content: "Cache this prefix.",
    providerOptions: {
      anthropic: {
        cacheControl: { type: "ephemeral", ttl: "1h" },
      },
    },
  }];

  const definition = getRuntimeAgentMarkdownDefinitionSchema().parse({
    id: "structured-agent",
    name: "Structured agent",
    description: "Preserves provider metadata",
    instructions: "Cache this prefix.",
    system: instructions,
  });

  assertEquals(definition.instructions, "Cache this prefix.");
  assertEquals(definition.system, instructions);
});

it("parseRuntimeAgentMarkdownDefinition preserves explicit no-tools selection", () => {
  const definition = parseRuntimeAgentMarkdownDefinition({
    id: "specialist",
    content: `---
tools: false
---
Use only the authored instructions.
`,
  });
  assertEquals(definition.tools, false);
});

it("parseRuntimeAgentMarkdownDefinition parses denied tool aliases", () => {
  for (const field of ["denied-tools", "deniedTools"]) {
    const result = parseRuntimeAgentMarkdownDefinition({
      id: `locked-${field}`,
      content: `---
${field}:
  - load_skill
  - web_search
---
Keep denied tools unavailable.
`,
    });

    assertEquals(result.deniedTools, ["load_skill", "web_search"]);
  }
});

it("parseRuntimeAgentMarkdownDefinition rejects duplicate denied tool aliases", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "locked",
        content: `---
denied-tools: [load_skill]
deniedTools: [web_search]
---
Keep denied tools unavailable.
`,
      }),
    Error,
    'Agent frontmatter must use only one of "denied-tools" or "deniedTools".',
  );
});

it("parseRuntimeAgentMarkdownDefinition rejects malformed capability selectors", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "specialist",
        content: `---
skills: [" ", 7]
---
Use the selected skills.
`,
      }),
    Error,
    'Agent frontmatter "skills" entry 1 must be a non-empty string',
  );
});

describe("createRuntimeAgentSystemMessages", () => {
  it("falls back to authored instructions when structured system messages are empty", () => {
    const result = createRuntimeAgentSystemMessages({
      agent: {
        id: "empty-structured-system",
        name: "Empty structured system",
        description: "Uses authored instructions",
        instructions: "Keep the authored instructions.",
        system: [],
      },
    });

    assertEquals(result[0]?.content, "Keep the authored instructions.");
  });

  it("forwards the agent's provider alias so an authored cache breakpoint is recognized", () => {
    const result = createRuntimeAgentSystemMessages({
      agent: {
        id: "bedrock-agent",
        name: "Bedrock",
        description: "d",
        instructions: "ignored",
        model: "bedrock/claude-sonnet",
        system: [{
          role: "system",
          content: "Base",
          providerOptions: { bedrock: { cacheControl: { type: "ephemeral" } } },
        }],
      },
    });

    assertEquals(
      result[0]?.providerOptions,
      { bedrock: { cacheControl: { type: "ephemeral" } } },
      "the authored bedrock breakpoint is retained and no duplicate anthropic breakpoint is appended",
    );
  });

  it("keeps the prompt prefix static and moves runtime blocks before the authored tail", () => {
    const result = createRuntimeAgentSystemMessages({
      agent: {
        id: "support",
        name: "Support",
        description: "Helps users",
        instructions: "Base instructions\n\n<!-- veryfront-runtime-context -->\n\nStatic policy",
      },
      runtimeBlocks: ['<project_context>\nproject_reference: "project-123"\n</project_context>'],
    });

    assertEquals(result.length, 2);
    // Layer 0 contains only the prompt prefix before the marker.
    assertEquals(result[0]?.content, "Base instructions");
    // The dynamic message preserves marker placement around the runtime block.
    assertEquals(
      result[1]?.content,
      '<project_context>\nproject_reference: "project-123"\n</project_context>\n\nStatic policy',
    );
    assertEquals(result[1]?.providerOptions, undefined);
  });

  it("combines runtime blocks and environment in the dynamic tail", () => {
    const result = createRuntimeAgentSystemMessages({
      agent: {
        id: "support",
        name: "Support",
        description: "Helps users",
        instructions: "Base instructions",
      },
      runtimeBlocks: ["Dynamic context"],
      environmentContext: "Browser timezone: UTC",
    });

    assertEquals(result.length, 2);
    assertEquals(result[0]?.content, "Base instructions");
    assertEquals(
      result[1]?.content,
      "Dynamic context\n\n<environment_context>\nBrowser timezone: UTC\n</environment_context>",
    );
    assertEquals(result[1]?.providerOptions, undefined);
  });

  it("reports bounded skill inventory without embedding loader recipes", () => {
    const largeCatalog = Array.from(
      { length: 1_000 },
      (_, index) => ({
        id: `skill-${index}-${"x".repeat(240)}`,
        name: `skill-${index}`,
        description: `Description ${index}`,
        instructions: `Instructions ${index}`,
      }),
    );
    const render = (availableToolNames: readonly string[]) =>
      createRuntimeAgentSystemMessages({
        agent: {
          id: "support",
          name: "Support",
          description: "Helps users",
          instructions: "Base instructions",
        },
        skills: largeCatalog,
        availableToolNames,
      }).map((message) => message.content).join("\n\n");

    const both = render(["load_skill", "veryfront__load_skill"]);
    assertStringIncludes(both, "additional authorized skill IDs");
    assertStringIncludes(both, "available through the skill inventory");
    assertEquals(both.includes("Call veryfront__load_skill("), false);
    assertEquals(both.includes("Call load_skill("), false);

    const unavailable = render(["web_search"]);
    assertEquals(unavailable.includes("load_skill"), false);
    assertEquals(unavailable.includes("skill-0"), false);

    const legacy = render(["load_skill"]);
    assertStringIncludes(legacy, "available through the skill inventory");
    assertEquals(legacy.includes("Call load_skill("), false);
    assertEquals(legacy.includes("Call veryfront__load_skill("), false);
  });
});

it("parseRuntimeAgentMarkdownDefinition parses delegates frontmatter", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "lead",
    content: `---
name: Lead
delegates:
  - writer
  - editor
---
Coordinate the work.
`,
  });

  assertEquals(result.delegates, ["writer", "editor"]);

  const noDelegates = parseRuntimeAgentMarkdownDefinition({
    id: "solo",
    content: `---
name: Solo
---
Work alone.
`,
  });

  assertEquals(noDelegates.delegates, undefined);
});

it("parseRuntimeAgentMarkdownDefinition parses first-party MCP presets", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "project-reader",
    content: `---
name: Project reader
mcp-servers:
  - kind: veryfront-api
    toolPolicy:
      allow: [get_file, list_files]
---
Read project evidence.
`,
  });

  assertEquals(result.mcpServers, [{
    kind: "veryfront-api",
    toolPolicy: { allow: ["get_file", "list_files"] },
  }]);
});

it("parseRuntimeAgentMarkdownDefinition parses MCP tool approval settings", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "project-editor",
    content: `---
name: Project editor
mcp-servers:
  - kind: veryfront-api
    toolPolicy:
      approval:
        tools: [delete_file]
      approvalPolicy:
        approvers:
          - kind: role
            role: admin
        stepUpSeconds: 300
        quorum: 2
        expiresInSeconds: 3600
        escalation:
          afterSeconds: 1800
          approvers:
            - kind: list
              name: on-call
  - kind: veryfront-studio
    toolPolicy:
      approval: always
---
Edit project files.
`,
  });

  assertEquals(result.mcpServers, [{
    kind: "veryfront-api",
    toolPolicy: {
      approval: { tools: ["delete_file"] },
      approvalPolicy: {
        approvers: [{ kind: "role", role: "admin" }],
        stepUpSeconds: 300,
        quorum: 2,
        expiresInSeconds: 3600,
        escalation: { afterSeconds: 1800, approvers: [{ kind: "list", name: "on-call" }] },
      },
    },
  }, { kind: "veryfront-studio", toolPolicy: { approval: "always" } }]);
});

it("runtime agent definitions reject invalid MCP tool approval settings", () => {
  for (
    const toolPolicy of [
      { approval: "sometimes" },
      { approval: { tools: "delete_file" } },
      { approval: { tools: [""] } },
      { approval: { tools: ["a"], extra: true } },
      { approval: "always", approvalPolicy: { stepUpSeconds: 0 } },
      { approval: "always", approvalPolicy: { approvers: [] } },
      { approval: "always", approvalPolicy: { approvers: [{ kind: "team", name: "x" }] } },
      { approval: "always", approvalPolicy: { summary: "Delete {path}" } },
      { approval: "always", approvalPolicy: { quorum: 11 } },
      {
        approval: "always",
        approvalPolicy: {
          escalation: { afterSeconds: 30, approvers: [{ kind: "role", name: "admin" }] },
        },
      },
      {
        approval: "always",
        approvalPolicy: { escalation: { afterSeconds: 60, approvers: [] } },
      },
    ]
  ) {
    assertEquals(
      getRuntimeAgentMarkdownDefinitionSchema().safeParse({
        id: "editor",
        name: "Editor",
        description: "",
        instructions: "Edit.",
        mcpServers: [{ kind: "veryfront-api", toolPolicy }],
      }).success,
      false,
      JSON.stringify(toolPolicy),
    );
  }
});

it("parseRuntimeAgentMarkdownDefinition preserves an explicit empty delegate selector", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "writer",
    content: `---
name: Writer
delegates: []
---
Write copy.
`,
  });

  assertEquals(result.delegates, []);
});

it("parseRuntimeAgentMarkdownDefinition rejects implicit all-tools delegation", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "lead",
        content: `---
tools: true
delegates: [writer]
---
Coordinate.
`,
      }),
    Error,
    'Agent frontmatter for "lead" cannot combine delegates with tools: true',
  );
});

it("parseRuntimeAgentMarkdownDefinition rejects scalar capability declarations", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "lead",
        content: `---
delegates: writer
---
Coordinate.
`,
      }),
    Error,
    'Agent frontmatter "delegates" must be an array of non-empty strings',
  );
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "lead",
        content: `---
mcp-servers: disabled
---
Coordinate.
`,
      }),
    Error,
    'Agent frontmatter "mcp-servers" must be an array of MCP server configurations',
  );
});

it("parseRuntimeAgentMarkdownDefinition rejects self-delegation with a diagnostic", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "lead",
        content: `---
name: Lead
delegates: [writer, lead]
---
Coordinate.
`,
      }),
    Error,
    'Agent "lead" cannot delegate to itself',
  );
});

it("parseRuntimeAgentMarkdownDefinition rejects provider-unsafe delegate ids", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "lead",
        content: `---
name: Lead
delegates: [data.fetcher]
---
Coordinate.
`,
      }),
    Error,
    'produces an invalid tool name "agent_data.fetcher"',
  );
});

it("runtime definitions retain structured discovery and access settings", () => {
  const settings = {
    skills: { "support-*": true, "support-internal": false },
    knowledge: { "support/**": true, "support/private/**": false },
    knowledgeSearchFirst: false,
    toolLoading: "deferred" as const,
    bootstrapTools: ["get_run"],
    optionalBootstrapTools: ["create_file"],
    bootstrapSkill: "support",
    toolResultContext: { maxInlineBytes: 8192, previewBytes: 2048 },
  };
  const result = getRuntimeAgentMarkdownDefinitionSchema().parse({
    id: "support",
    name: "Support",
    description: "Support",
    instructions: "Help users.",
    ...settings,
  });
  for (const key of Object.keys(settings) as (keyof typeof settings)[]) {
    assertEquals(result[key], settings[key]);
  }
});

it("legacy markdown parsing retains structured selectors and context options", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "support",
    content: `---
skills:
  support-*: true
  support-internal: false
knowledge:
  support/**: true
  support/private/**: false
knowledge-search-first: false
tool-loading: deferred
bootstrap-tools:
  - get_run
optional-bootstrap-tools:
  - create_file
bootstrap-skill: support
tool-result-context:
  maxInlineBytes: 8192
---
Help users.`,
  });
  assertEquals(result.skills, { "support-*": true, "support-internal": false });
  assertEquals(result.knowledge, { "support/**": true, "support/private/**": false });
  assertEquals(result.knowledgeSearchFirst, false);
  assertEquals(result.toolLoading, "deferred");
  assertEquals(result.bootstrapTools, ["get_run"]);
  assertEquals(result.optionalBootstrapTools, ["create_file"]);
  assertEquals(result.bootstrapSkill, "support");
  assertEquals(result.toolResultContext, { maxInlineBytes: 8192 });
});

it("markdown eager keys resolve to the startup fields of the definition", () => {
  const result = parseRuntimeAgentMarkdownDefinition({
    id: "support",
    content: `---
tool-loading: deferred
eager-tools:
  - get_run
optionalEagerTools:
  - create_file
eager-skills:
  - support
---
Help users.`,
  });
  assertEquals(result.bootstrapTools, ["get_run"]);
  assertEquals(result.optionalBootstrapTools, ["create_file"]);
  assertEquals(result.bootstrapSkill, "support");
  assertEquals(Object.hasOwn(result, "eagerSkills"), false);
});

it("markdown rejects an eager key that disagrees with its deprecated key", () => {
  for (
    const frontmatter of [
      "eager-skills:\n  - support\nbootstrap-skill: billing",
      "eager-tools:\n  - get_run\nbootstrap-tools:\n  - create_file",
      "eager-skills:\n  - support\n  - billing",
      "eager-skills:\n  - support\neagerSkills:\n  - support",
    ]
  ) {
    assertThrows(
      () =>
        parseRuntimeAgentMarkdownDefinition({
          id: "support",
          content: `---\n${frontmatter}\n---\nHelp users.`,
        }),
      Error,
    );
  }
});

it("legacy markdown boolean tool maps retain positive bindings and explicit denials", () => {
  const definition = parseRuntimeAgentMarkdownDefinition({
    id: "support",
    content: `---
tools:
  search_tickets: true
  delete_ticket: false
---
Help users.`,
  });
  assertEquals(definition.tools, ["search_tickets"]);
  assertEquals(definition.deniedTools, ["delete_ticket"]);
});

it("Markdown agent definitions preserve optional Studio MCP", () => {
  const definition = parseRuntimeAgentMarkdownDefinition({
    id: "optional-studio",
    content: `---
name: Optional Studio
mcp-servers:
  - kind: veryfront-studio
    required: false
---
Use available project tools.
`,
  });
  assertEquals(definition.mcpServers, [{ kind: "veryfront-studio", required: false }]);
});

it("Markdown agent definitions reject required on API MCP", () => {
  assertThrows(
    () =>
      parseRuntimeAgentMarkdownDefinition({
        id: "api-required",
        content: `---
name: API Required
mcp-servers:
  - kind: veryfront-api
    required: false
---
Use available project tools.
`,
      }),
  );
});

it("runtime definitions reject excessive or malformed startup schema selections", () => {
  const base = { id: "startup", name: "Startup", description: "Startup", instructions: "Help." };
  for (const bootstrapTools of [Array(17).fill("get_run"), [""], ["x".repeat(513)], "get_run"]) {
    assertThrows(() =>
      getRuntimeAgentMarkdownDefinitionSchema().parse({ ...base, bootstrapTools })
    );
  }
});

it("applyClosedRuntimeToolSelector strips every helper source for tools false", () => {
  const definition = getRuntimeAgentMarkdownDefinitionSchema().parse({
    id: "text-only",
    name: "Text only",
    description: "",
    instructions: "Answer directly.",
    tools: false,
    providerTools: ["web_search"],
    deniedTools: ["web_fetch"],
    skills: ["support"],
    toolLoading: "deferred",
    bootstrapTools: ["load_skill"],
    optionalBootstrapTools: ["tool_search"],
    bootstrapSkill: "support",
    toolResultContext: true,
    knowledge: true,
    delegates: ["helper"],
    mcpServers: [{ kind: "veryfront-api" }],
  });
  const closed = applyClosedRuntimeToolSelector(definition);
  assertEquals(closed, {
    id: "text-only",
    name: "Text only",
    description: "",
    instructions: "Answer directly.",
    tools: false,
    providerTools: ["web_search"],
    deniedTools: ["web_fetch"],
    skills: false,
    toolLoading: "eager",
    toolResultContext: false,
    mcpServers: [],
  });
  // The closed definition still validates against the shared schema.
  getRuntimeAgentMarkdownDefinitionSchema().parse(closed);

  const open = { ...definition, tools: ["lookup"] };
  assertEquals(applyClosedRuntimeToolSelector(open), open);
});
