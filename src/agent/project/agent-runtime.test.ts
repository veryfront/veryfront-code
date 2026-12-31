import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/skill/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolve } from "node:path";
import { getMCPRegistry, registerPrompt, registerResource } from "#veryfront/mcp";
import { nodeAdapter } from "#veryfront/platform/adapters/node.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { registerWorkflow, workflowRegistry } from "#veryfront/workflow/registry.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { agent } from "../factory.ts";
import {
  createRuntimeAgentDefinitionFromAgent,
  describeProjectAgentRuntimeAgentIdCandidates,
  discoverProjectAgentRuntime as discoverProjectAgentRuntimeRaw,
  doesProjectAgentRuntimeAgentMatchSource,
  getProjectAgentRuntimeAgentIdCandidates,
  getProjectAgentRuntimeInlineTools,
  resolveSingleProjectAgentRuntimeAgentId,
  runWithProjectAgentRuntime,
} from "./agent-runtime.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "../runtime/agent-markdown-adapter.ts";
import { getActiveSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  intersectSourceIntegrationPolicies,
  normalizeSourceIntegrationPolicy,
} from "#veryfront/integrations/source-policy.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { registerSkill } from "#veryfront/skill/registry.ts";
import { createLoadSkillTool } from "#veryfront/skill/tools.ts";
import { getEffectiveAgentSystem } from "../runtime/effective-agent-system.ts";
import { flattenSystemInstructions } from "#veryfront/agent/runtime/tool-inventory.ts";
import { tool } from "#veryfront/tool";

const discoverProjectAgentRuntime: typeof discoverProjectAgentRuntimeRaw = (input) =>
  discoverProjectAgentRuntimeRaw({
    ...input,
    allowHostProjectCodeExecution: true,
  });

async function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = Deno.makeTempDirSync();
  try {
    await fn(dir);
  } finally {
    await stopEsbuild();
    Deno.removeSync(dir, { recursive: true });
  }
}

Deno.test("project agent runtime resolves code and markdown agent candidates", async () => {
  const codeAgent = agent({
    id: "coder",
    name: "Coder",
    description: "Code-defined agent",
    avatarUrl: "https://cdn.example.com/agents/coder.svg",
    model: "openai/gpt-5.4",
    maxSteps: 7,
    system: () => "Help from code.",
    tools: {
      get_active_agent_run: true,
      get_agent_run_events: true,
    },
    providerTools: ["web_search"],
  });
  const markdownAgent = createRuntimeAgentFromMarkdownDefinition({
    id: "writer",
    name: "Writer",
    description: "Markdown-defined agent",
    avatarUrl: "https://cdn.example.com/agents/writer.svg",
    instructions: "Help from markdown.",
    model: "anthropic/claude-sonnet-4-5",
    maxSteps: 4,
  });

  const candidates = getProjectAgentRuntimeAgentIdCandidates({
    agents: new Map([
      [markdownAgent.id, markdownAgent],
      [codeAgent.id, codeAgent],
    ]),
  });

  assertEquals(candidates, {
    codeAgentIds: ["coder"],
    markdownAgentIds: ["writer"],
  });
  assertEquals(describeProjectAgentRuntimeAgentIdCandidates(candidates), "coder, writer");
  assertEquals(
    resolveSingleProjectAgentRuntimeAgentId({ candidates, source: "code" }),
    "coder",
  );
  assertEquals(
    resolveSingleProjectAgentRuntimeAgentId({ candidates, source: "markdown" }),
    "writer",
  );
  assertEquals(
    resolveSingleProjectAgentRuntimeAgentId({ candidates, source: "auto" }),
    null,
  );
  assertEquals(
    resolveSingleProjectAgentRuntimeAgentId({
      candidates: { codeAgentIds: ["coder"], markdownAgentIds: [] },
      source: "auto",
    }),
    "coder",
    "a project with one code agent resolves it as the default",
  );
  assertEquals(
    resolveSingleProjectAgentRuntimeAgentId({
      candidates: { codeAgentIds: [], markdownAgentIds: ["writer"] },
      source: "auto",
    }),
    "writer",
    "a project with one markdown agent resolves it as the default",
  );
  assertEquals(
    resolveSingleProjectAgentRuntimeAgentId({
      candidates: { codeAgentIds: ["coder"], markdownAgentIds: ["coder"] },
      source: "auto",
    }),
    "coder",
    "an id present in both candidate lists still counts as a single agent",
  );
  assertEquals(doesProjectAgentRuntimeAgentMatchSource(codeAgent, "code"), true);
  assertEquals(doesProjectAgentRuntimeAgentMatchSource(codeAgent, "markdown"), false);
  assertEquals(doesProjectAgentRuntimeAgentMatchSource(markdownAgent, "markdown"), true);
  assertEquals(
    doesProjectAgentRuntimeAgentMatchSource(markdownAgent, "code"),
    false,
    "a markdown agent does not match the code source",
  );
  assertEquals(
    doesProjectAgentRuntimeAgentMatchSource(codeAgent, "auto"),
    true,
    "the default auto source matches a code-defined agent",
  );
  assertEquals(
    doesProjectAgentRuntimeAgentMatchSource(markdownAgent, "auto"),
    true,
    "the default auto source matches a markdown-defined agent",
  );

  assertEquals(await createRuntimeAgentDefinitionFromAgent(codeAgent), {
    id: "coder",
    name: "Coder",
    description: "Code-defined agent",
    avatarUrl: "https://cdn.example.com/agents/coder.svg",
    instructions: "Help from code.",
    model: "openai/gpt-5.4",
    maxSteps: 7,
    providerTools: ["web_search"],
    // No skills are registered in this project, so the skill tools are not
    // attached and do not appear in the serialized candidate.
    tools: ["get_active_agent_run", "get_agent_run_events"],
  });
  assertEquals(await createRuntimeAgentDefinitionFromAgent(markdownAgent), {
    id: "writer",
    name: "Writer",
    description: "Markdown-defined agent",
    avatarUrl: "https://cdn.example.com/agents/writer.svg",
    instructions: "Help from markdown.",
    model: "anthropic/claude-sonnet-4-5",
    maxSteps: 4,
  });
});

Deno.test("project agent runtime leaves a root-relative avatar out of the hosted definition", async () => {
  // The ai-agent starter ships `avatarUrl: "/avatar.svg"`, a file on the
  // project's own host. The hosted definition requires an absolute URL.
  const starter = agent({
    id: "assistant",
    name: "Your Agent",
    description: "Starter agent",
    avatarUrl: "/avatar.svg",
    model: "openai/gpt-5.4",
    system: "Help.",
  });
  const definition = await createRuntimeAgentDefinitionFromAgent(starter);
  assertEquals("avatarUrl" in definition, false);
  assertEquals(definition.name, "Your Agent");
});

Deno.test("project agent runtime keeps factory skill catalogs out of hosted instructions", async () => {
  registerSkill("incident-response", {
    id: "incident-response",
    metadata: { name: "incident-response", description: "Respond to incidents" },
    rootPath: "/test/skills/incident-response",
  });

  try {
    const codeAgent = agent({
      id: "incident-agent",
      system: "Handle incidents carefully.",
    });
    const effectiveSystem = getEffectiveAgentSystem(codeAgent);
    const localPrompt = typeof effectiveSystem === "function"
      ? await effectiveSystem()
      : effectiveSystem;

    assertStringIncludes(
      typeof localPrompt === "string" ? localPrompt : flattenSystemInstructions(localPrompt),
      "<available_skills>",
    );
    assertEquals(codeAgent.config.system, "Handle incidents carefully.");
    assertEquals(
      (await createRuntimeAgentDefinitionFromAgent(codeAgent)).instructions,
      "Handle incidents carefully.",
    );
  } finally {
    skillRegistryInternal.clearAll();
  }
});

Deno.test("project agent runtime preserves structured system metadata for hosted code agents", async () => {
  const system = [{
    role: "system" as const,
    content: "Keep this prefix cached for one hour.",
    providerOptions: {
      anthropic: {
        cacheControl: { type: "ephemeral", ttl: "1h" },
      },
    },
  }, {
    role: "system" as const,
    content: "Keep this tail uncached.",
  }];
  const codeAgent = agent({
    id: "structured-hosted-agent",
    system,
  });

  const definition = await createRuntimeAgentDefinitionFromAgent(codeAgent);
  assertEquals(
    definition.instructions,
    "Keep this prefix cached for one hour.\n\nKeep this tail uncached.",
  );
  assertEquals(definition.system, system);
});

Deno.test("project agent runtime keeps framework knowledge out of hosted tool projections", async () => {
  const inspect = tool({
    id: "inspect",
    description: "Inspect a support record",
    inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
    execute: ({ id }) => ({ id }),
  });
  const support = agent({
    id: "knowledge-projection",
    system: "Answer with scoped knowledge.",
    knowledge: { "knowledge/public/**": true },
    knowledgeSearchFirst: false,
    tools: { inspect },
  });

  const configuredTools = support.config.tools;
  if (!configuredTools || configuredTools === true) {
    throw new Error("expected finite factory tool configuration");
  }
  assertEquals("veryfront__search_knowledge" in configuredTools, true);

  const definition = await createRuntimeAgentDefinitionFromAgent(support);
  const inlineTools = getProjectAgentRuntimeInlineTools({
    agents: new Map([[support.id, support]]),
  }, support.id);

  assertEquals(definition.knowledge, { "knowledge/public/**": true });
  assertEquals(definition.knowledgeSearchFirst, false);
  assertEquals(definition.tools, ["inspect"]);
  assertEquals([...inlineTools.keys()], ["inspect"]);
});

Deno.test("project agent runtime preserves custom search knowledge tools without enabled knowledge", async () => {
  const customSearchKnowledge = tool({
    id: "search_knowledge",
    description: "Custom search when framework knowledge is disabled",
    inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
    execute: ({ query }) => ({ query }),
  });

  for (
    const [id, knowledge] of [
      ["custom-search-no-knowledge", false],
      ["custom-search-exclusion-only", { "knowledge/private/**": false }],
    ] as const
  ) {
    const searchAgent = agent({
      id,
      system: "Use the custom local search tool.",
      knowledge,
      tools: { search_knowledge: customSearchKnowledge },
    });

    const definition = await createRuntimeAgentDefinitionFromAgent(searchAgent);
    const inlineTools = getProjectAgentRuntimeInlineTools({
      agents: new Map([[searchAgent.id, searchAgent]]),
    }, searchAgent.id);

    assertEquals(definition.tools, ["search_knowledge"]);
    assertEquals([...inlineTools.keys()], ["search_knowledge"]);
  }
});

Deno.test("project agent runtime serializes scoped delegates and first-party MCP presets", async () => {
  const coordinator = agent({
    id: "coordinator",
    system: "Delegate bounded specialist work.",
    delegates: ["specialist"],
    tools: {
      get_file: true,
      lookup_job: tool({
        id: "lookup_job",
        description: "Lookup a job posting",
        inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        execute: ({ id }) => ({ id }),
      }),
      skip_file: false,
    },
    mcpServers: [
      {
        kind: "veryfront-api",
        toolPolicy: { allow: ["get_file"] },
      },
    ],
  });

  const definition = await createRuntimeAgentDefinitionFromAgent(coordinator);

  assertEquals(definition.tools, [
    "agent_specialist",
    "get_file",
    "lookup_job",
  ]);
  assertEquals(definition.deniedTools, ["skip_file"]);
  assertEquals(definition.delegates, ["specialist"]);
  assertEquals(definition.mcpServers, [{
    kind: "veryfront-api",
    toolPolicy: { allow: ["get_file"] },
  }]);
});

describe("project agent runtime tool denials", () => {
  it("projects optional configuration only from own fields", async () => {
    const original = agent({
      id: "own-config",
      system: "Synthetic instructions",
      model: "openai/synthetic",
      tools: {},
    });
    let reads = 0;
    const config = { ...original.config };
    delete config.tools;
    Object.setPrototypeOf(config, {
      get tools() {
        reads++;
        return true;
      },
    });
    const wrapped: typeof original = Object.create(original, { config: { value: config } });
    const definition = await createRuntimeAgentDefinitionFromAgent(wrapped);
    assertEquals(reads, 0);
    assertEquals(definition.tools, undefined);
  });

  it("project agent runtime preserves code agent delegate denials", async () => {
    const coordinator = agent({
      id: "restricted-coordinator",
      system: "Do not call the writer.",
      skills: [],
      delegates: ["writer"],
      tools: { agent_writer: false },
    });

    const definition = await createRuntimeAgentDefinitionFromAgent(coordinator);

    assertEquals(definition.tools, undefined);
    assertEquals(definition.deniedTools, ["agent_writer"]);
    assertEquals(definition.delegates, ["writer"]);
  });

  it("project agent runtime carries explicit skill tool denials into hosted definitions", async () => {
    registerSkill("triage", {
      id: "triage",
      metadata: { name: "triage", description: "Triage requests" },
      rootPath: "/test/skills/triage",
    });

    try {
      const lockedDown = agent({
        id: "locked-down-hosted",
        system: "Do not use skill tools.",
        tools: {
          load_skill: false,
          load_skill_reference: false,
          execute_skill_script: false,
        },
      });

      const definition = await createRuntimeAgentDefinitionFromAgent(lockedDown);

      assertEquals(
        definition.tools,
        undefined,
        "an all-denied map has no positive selector to serialize",
      );
      assertEquals(definition.deniedTools, [
        "execute_skill_script",
        "load_skill",
        "load_skill_reference",
      ]);
    } finally {
      skillRegistryInternal.clearAll();
    }
  });
});

Deno.test("project agent runtime serializes code agent thinking config", async () => {
  const thinkingAgent = agent({
    id: "thinking-agent",
    system: "Reason before answering.",
    thinking: { enabled: true, budgetTokens: 4096 },
  });
  const noThinkingAgent = agent({
    id: "no-thinking-agent",
    system: "Answer directly.",
    thinking: { enabled: false },
  });

  assertEquals(
    (await createRuntimeAgentDefinitionFromAgent(thinkingAgent)).thinking,
    { enabled: true, budgetTokens: 4096 },
  );
  assertEquals(
    (await createRuntimeAgentDefinitionFromAgent(noThinkingAgent)).thinking,
    { enabled: false },
  );
});

Deno.test("project agent runtime rejects non-serializable HTTP MCP credentials", async () => {
  const privateAgent = agent({
    id: "private-agent",
    system: "Use the private MCP server.",
    mcpServers: [{
      id: "private-mcp",
      transport: { type: "http", url: "https://mcp.example.test" },
      auth: { type: "bearer", token: "must-not-cross-hosted-boundary" },
    }],
  });

  await assertRejects(
    () => createRuntimeAgentDefinitionFromAgent(privateAgent),
    Error,
    'HTTP MCP server "private-mcp" cannot be serialized into a hosted agent definition',
  );
});

Deno.test("project agent runtime preserves an explicitly empty MCP catalog", async () => {
  const isolated = agent({
    id: "isolated",
    system: "Use no remote MCP servers.",
    mcpServers: [],
  });

  assertEquals((await createRuntimeAgentDefinitionFromAgent(isolated)).mcpServers, []);
});

Deno.test("discoverProjectAgentRuntime clears stale runtime registries before rediscovery", async () => {
  await withTempDir(async (rootDir) => {
    registerResource("stale-resource", {
      id: "stale-resource",
      pattern: "stale://resource",
      description: "Stale resource",
      paramsSchema: defineSchema((v) => v.object({}))(),
      load: () => Promise.resolve({ ok: true }),
    });
    registerPrompt("stale-prompt", {
      id: "stale-prompt",
      description: "Stale prompt",
      getContent: () => Promise.resolve("stale"),
    });
    registerWorkflow({ id: "stale-workflow", steps: [] });

    await discoverProjectAgentRuntime({
      projectDir: rootDir,
      adapter: nodeAdapter,
    });

    assertEquals(getMCPRegistry().resources.has("stale-resource"), false);
    assertEquals(getMCPRegistry().prompts.has("stale-prompt"), false);
    assertEquals(workflowRegistry.has("stale-workflow"), false);
  });
});

Deno.test("project agent runtime imports evals only for a caller that reads them", async () => {
  await withTempDir(async (rootDir) => {
    const evalsDir = resolve(rootDir, "evals");
    Deno.mkdirSync(evalsDir, { recursive: true });
    const evalFile = resolve(evalsDir, "imported.eval.ts");
    Deno.writeTextFileSync(
      evalFile,
      'throw new Error("agent runtime discovery imported an eval");\n',
    );

    const withEvals = await discoverProjectAgentRuntime({
      projectDir: rootDir,
      adapter: nodeAdapter,
    });
    assertEquals(withEvals.errors.map(({ file }) => file.endsWith("/evals/imported.eval.ts")), [
      true,
    ]);

    const withoutEvals = await discoverProjectAgentRuntime({
      projectDir: rootDir,
      adapter: nodeAdapter,
      discoverEvals: false,
    });
    assertEquals(withoutEvals.evals.size, 0);
    assertEquals(withoutEvals.errors, []);
  });
});

Deno.test("project runtime discovers local skills without an explicit adapter", async () => {
  await withTempDir(async (rootDir) => {
    const skillDir = resolve(rootDir, "skills", "extract-submission");
    Deno.mkdirSync(skillDir, { recursive: true });
    Deno.writeTextFileSync(
      resolve(skillDir, "SKILL.md"),
      [
        "---",
        "name: extract-submission",
        "description: Extract one submission",
        "---",
        "",
        "Parse the staged attachment and preserve field provenance.",
        "",
      ].join("\n"),
    );

    const discovery = await discoverProjectAgentRuntime({ projectDir: rootDir });

    assertEquals([...discovery.skills.keys()], ["extract-submission"]);
    const loaded = await createLoadSkillTool().execute({
      skillId: "extract-submission",
    }) as { skillId: string; instructions: string };
    assertEquals(loaded.skillId, "extract-submission");
    assertStringIncludes(
      loaded.instructions,
      "Parse the staged attachment and preserve field provenance.",
    );
  });
});

Deno.test({
  name: "project runtime returns and explicitly applies its exact source integration restriction",
  fn: async () => {
    let observedPolicy: ReturnType<typeof getActiveSourceIntegrationPolicy>;
    const observeKey = "__vfObserveDiscoveredAgentSourcePolicy";
    Object.defineProperty(globalThis, observeKey, {
      configurable: true,
      value: () => {
        observedPolicy = getActiveSourceIntegrationPolicy();
      },
    });

    try {
      await withTempDir(async (rootDir) => {
        const agentsDir = resolve(rootDir, "agents");
        Deno.mkdirSync(agentsDir, { recursive: true });
        Deno.writeTextFileSync(
          resolve(agentsDir, "observer.ts"),
          [
            "const observe = (globalThis as Record<string, unknown>)",
            `  [${JSON.stringify(observeKey)}] as () => void;`,
            "export default {",
            '  id: "observer",',
            '  config: { id: "observer", model: "auto", system: "Observe." },',
            "  async generate() {",
            "    observe();",
            '    return { text: "ok", messages: [], toolCalls: [], status: "completed" };',
            "  },",
            '  async stream() { throw new Error("not used"); },',
            '  async respond() { throw new Error("not used"); },',
            '  getMemory() { throw new Error("not used"); },',
            '  async getMemoryStats() { return { totalMessages: 0, estimatedTokens: 0, type: "test" }; },',
            "  async clearMemory() {},",
            "};",
            "",
          ].join("\n"),
        );

        const config: VeryfrontConfig = {
          integrations: {
            allow: { gmail: { allowedTools: ["list_emails"] } },
          },
        };
        const discovery = await discoverProjectAgentRuntime({
          projectDir: rootDir,
          adapter: nodeAdapter,
          config,
        });

        const expectedPolicy = normalizeSourceIntegrationPolicy(config.integrations);
        assertEquals(discovery.sourceIntegrationPolicy, expectedPolicy);
        const discoveredAgent = discovery.agents.get("observer")!;
        const originalGenerate = discoveredAgent.generate;

        await runWithProjectAgentRuntime(
          discovery,
          () => discoveredAgent.generate({ input: "Observe policy." }),
        );
        assertEquals(observedPolicy, expectedPolicy);
        assertEquals(discoveredAgent.generate, originalGenerate);
      });
    } finally {
      delete (globalThis as Record<string, unknown>)[observeKey];
    }
  },
});

Deno.test({
  name: "project discovery cannot widen an immutable run policy while importing a reloaded source",
  fn: async () => {
    let observedPolicy: ReturnType<typeof getActiveSourceIntegrationPolicy>;
    const observeKey = "__vfObserveWorkflowDiscoveryPolicy";
    Object.defineProperty(globalThis, observeKey, {
      configurable: true,
      value: () => {
        observedPolicy = getActiveSourceIntegrationPolicy();
      },
    });

    try {
      await withTempDir(async (rootDir) => {
        const agentsDir = resolve(rootDir, "agents");
        Deno.mkdirSync(agentsDir, { recursive: true });
        Deno.writeTextFileSync(
          resolve(agentsDir, "observer.ts"),
          [
            "const observe = (globalThis as Record<string, unknown>)",
            `  [${JSON.stringify(observeKey)}] as () => void;`,
            "observe();",
            "export default {",
            '  id: "observer",',
            '  config: { id: "observer", model: "auto", system: "Observe." },',
            '  async generate() { throw new Error("not used"); },',
            '  async stream() { throw new Error("not used"); },',
            '  async respond() { throw new Error("not used"); },',
            '  getMemory() { throw new Error("not used"); },',
            '  async getMemoryStats() { return { totalMessages: 0, estimatedTokens: 0, type: "test" }; },',
            "  async clearMemory() {},",
            "};",
            "",
          ].join("\n"),
        );

        const persistedPolicy = normalizeSourceIntegrationPolicy({
          allow: { confluence: { allowedTools: ["get_page"] } },
        });
        const reloadedConfig: VeryfrontConfig = {
          integrations: {
            allow: { gmail: { allowedTools: ["list_emails"] } },
          },
        };
        const reloadedPolicy = normalizeSourceIntegrationPolicy(reloadedConfig.integrations);
        const expectedPolicy = intersectSourceIntegrationPolicies(
          persistedPolicy,
          reloadedPolicy,
        );

        const discovery = await discoverProjectAgentRuntime({
          projectDir: rootDir,
          adapter: nodeAdapter,
          config: reloadedConfig,
          sourceIntegrationPolicy: persistedPolicy,
        });

        assertEquals(observedPolicy, expectedPolicy);
        assertEquals(discovery.sourceIntegrationPolicy, expectedPolicy);
      });
    } finally {
      delete (globalThis as Record<string, unknown>)[observeKey];
    }
  },
});

async function assertMultiAgentProjectDiscoveryWithoutServiceEntrypoint(): Promise<void> {
  await withTempDir(async (rootDir) => {
    const agentsDir = resolve(rootDir, "agents");
    const toolsDir = resolve(rootDir, "tools");
    Deno.mkdirSync(agentsDir, { recursive: true });
    Deno.mkdirSync(toolsDir, { recursive: true });

    for (
      const [fileName, id, name] of [
        ["reviewer.ts", "reviewer", "Reviewer"],
        ["support.ts", "support", "Support"],
      ] as const
    ) {
      Deno.writeTextFileSync(
        resolve(agentsDir, fileName),
        [
          'import { agent } from "veryfront/agent";',
          ...(id === "reviewer"
            ? [
              'import { tool } from "veryfront/tool";',
              'import { defineSchema } from "veryfront/schemas";',
            ]
            : []),
          "",
          "export default agent({",
          `  id: "${id}",`,
          `  name: "${name}",`,
          '  model: "openai/gpt-5.4",',
          `  system: "You are the ${name.toLowerCase()} agent.",`,
          ...(id === "reviewer"
            ? [
              "  tools: {",
              "    inline_lookup: tool({",
              '      id: "inline_lookup",',
              `      description: "${id} inline lookup",`,
              "      inputSchema: defineSchema((v) => v.object({ value: v.string() }))(),",
              "      execute: ({ value }) => ({ value }),",
              "    }),",
              "  },",
            ]
            : []),
          "});",
          "",
        ].join("\n"),
      );
    }

    for (
      const [fileName, id] of [
        ["echo.ts", "echo"],
        ["lookup.ts", "lookup"],
      ] as const
    ) {
      Deno.writeTextFileSync(
        resolve(toolsDir, fileName),
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          `  id: "${id}",`,
          `  description: "${id} a value",`,
          "  inputSchema: defineSchema((v) => v.object({ value: v.string() }))(),",
          "  execute: ({ value }) => ({ value }),",
          "});",
          "",
        ].join("\n"),
      );
    }

    assertEquals(await nodeAdapter.fs.exists(resolve(rootDir, "service.ts")), false);

    const result = await discoverProjectAgentRuntime({
      projectDir: rootDir,
      adapter: nodeAdapter,
    });

    assertEquals([...result.agents.keys()].sort(), ["reviewer", "support"]);
    assertEquals([...result.tools.keys()].sort(), ["echo", "lookup"]);
    assertEquals(
      getProjectAgentRuntimeInlineTools(result, "reviewer").get("inline_lookup")?.description,
      "reviewer inline lookup",
    );
    assertEquals(getProjectAgentRuntimeInlineTools(result, "support").size, 0);
    assertEquals(getProjectAgentRuntimeAgentIdCandidates(result), {
      codeAgentIds: ["reviewer", "support"],
      markdownAgentIds: [],
    });
  });
}

Deno.test({
  name:
    "discoverProjectAgentRuntime supports configured paths and multi-agent projects without service.ts",
  // Code primitive discovery invokes the esbuild-backed transpiler, which starts
  // an esbuild child process. This matches the sanitizer policy in the other
  // discovery tests that import TypeScript project primitives.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTempDir(async (rootDir) => {
      const agentsDir = resolve(rootDir, "crew");
      const toolsDir = resolve(rootDir, "toolbox");
      Deno.mkdirSync(agentsDir, { recursive: true });
      Deno.mkdirSync(toolsDir, { recursive: true });
      Deno.writeTextFileSync(
        resolve(agentsDir, "support.md"),
        `---
name: Support
model: openai/gpt-5.4
---

Help from configured markdown.
`,
      );
      Deno.writeTextFileSync(
        resolve(toolsDir, "echo.ts"),
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "echo",',
          '  description: "Echo input",',
          "  inputSchema: defineSchema((v) => v.object({ text: v.string() }))(),",
          "  execute: ({ text }) => ({ text }),",
          "});",
          "",
        ].join("\n"),
      );
      Deno.writeTextFileSync(
        resolve(rootDir, "veryfront.config.ts"),
        [
          "export default {",
          "  ai: {",
          '    agents: { discovery: { paths: ["crew"] } },',
          '    tools: { discovery: { paths: ["toolbox"] } },',
          "  },",
          "};",
          "",
        ].join("\n"),
      );

      const result = await discoverProjectAgentRuntime({
        projectDir: rootDir,
        adapter: nodeAdapter,
      });

      assertEquals([...result.agents.keys()], ["support"]);
      assertEquals([...result.tools.keys()], ["echo"]);
      assertEquals(getProjectAgentRuntimeAgentIdCandidates(result), {
        codeAgentIds: [],
        markdownAgentIds: ["support"],
      });
    });

    await assertMultiAgentProjectDiscoveryWithoutServiceEntrypoint();
  },
});

Deno.test({
  name: "project runtime discovery omits factory knowledge tool from hosted projections",
  fn: async () => {
    await withTempDir(async (rootDir) => {
      const agentsDir = resolve(rootDir, "agents");
      Deno.mkdirSync(agentsDir, { recursive: true });
      Deno.writeTextFileSync(
        resolve(agentsDir, "support.ts"),
        [
          'import { agent } from "veryfront/agent";',
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "const inspect = tool({",
          '  id: "inspect",',
          '  description: "Inspect a support record",',
          "  inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),",
          "  execute: ({ id }) => ({ id }),",
          "});",
          "",
          "export default agent({",
          '  id: "discovered-knowledge-agent",',
          '  system: "Use scoped support knowledge.",',
          '  knowledge: { "knowledge/public/**": true },',
          "  tools: { inspect },",
          "});",
          "",
        ].join("\n"),
      );

      const result = await discoverProjectAgentRuntime({
        projectDir: rootDir,
        adapter: nodeAdapter,
      });
      const runtimeAgent = result.agents.get("discovered-knowledge-agent");
      if (!runtimeAgent) throw new Error("expected discovered knowledge agent");

      assertEquals(
        (await createRuntimeAgentDefinitionFromAgent(runtimeAgent)).tools,
        ["inspect"],
      );
      assertEquals(
        [...getProjectAgentRuntimeInlineTools(result, runtimeAgent.id).keys()],
        ["inspect"],
      );
    });
  },
});

Deno.test("project agent settings survive code to hosted definition roundtrip", async () => {
  const settings = {
    skills: false,
    knowledge: { "support/**": true, "support/private/**": false },
    toolLoading: "deferred" as const,
    toolResultContext: { maxInlineBytes: 8192, previewBytes: 2048 },
    answers: ["Urgent", "Low"],
  };
  const codeAgent = agent({ id: "scoped-support", system: "Help users.", ...settings });
  const definition = await createRuntimeAgentDefinitionFromAgent(codeAgent);
  const hostedAgent = createRuntimeAgentFromMarkdownDefinition(definition);
  for (const key of Object.keys(settings) as (keyof typeof settings)[]) {
    assertEquals(definition[key], settings[key]);
    assertEquals(hostedAgent.config[key], settings[key]);
  }
});

Deno.test("a code agent's no-tools selector survives hosted definition roundtrip", async () => {
  registerSkill("visible-guide", {
    id: "visible-guide",
    metadata: { name: "visible-guide", description: "A visible guide" },
    rootPath: "/test/skills/visible-guide",
  });
  const codeAgent = agent({
    id: "text-only",
    system: "Answer directly.",
    tools: false,
    skills: ["visible-guide"],
    knowledge: true,
    delegates: ["specialist"],
    providerTools: ["web_search"],
  });
  const definition = await createRuntimeAgentDefinitionFromAgent(codeAgent);
  const hostedAgent = createRuntimeAgentFromMarkdownDefinition(definition);

  assertEquals(definition.tools, false);
  assertEquals(hostedAgent.config.tools, false);
  assertEquals(hostedAgent.config.providerTools, ["web_search"]);
  assertEquals(hostedAgent.config.delegates, undefined);
});

Deno.test("project agent definitions preserve optional Studio MCP", async () => {
  const definition = await createRuntimeAgentDefinitionFromAgent(agent({
    id: "optional-studio",
    system: "Use available project tools.",
    mcpServers: [{ kind: "veryfront-studio", required: false }],
  }));
  assertEquals(definition.mcpServers, [{ kind: "veryfront-studio", required: false }]);
});
