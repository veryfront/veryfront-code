import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
} from "#veryfront/tool/host-tool-provenance.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import type { HostToolSet } from "#veryfront/tool";
import {
  buildDefaultHostedChildForkToolSet,
  buildHostedChildToolDescription,
  DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES,
  expandHostedChildRequestedTools,
  prepareDefaultHostedChildForkRuntimeTools,
  prepareDefaultHostedChildForkToolAssembly,
  sanitizeDefaultHostedChildRequestedTools,
  sanitizeHostedChildRequestedTools,
  selectDefaultHostedChildForkRuntimeTools,
  shouldPruneSandboxToolsFromHostedChildRequest,
} from "./child-requested-tools.ts";

const sandboxCuePattern = /\b(bash|shell|terminal|python|node|npm)\b/i;
const textArtifactPrompt = (prompt: string) => /\b(markdown|report)\b/i.test(prompt);

Deno.test("expandHostedChildRequestedTools returns undefined when tools are omitted", () => {
  assertEquals(expandHostedChildRequestedTools({}), undefined);
});

Deno.test("expandHostedChildRequestedTools preserves empty requested tool arrays", () => {
  assertEquals(expandHostedChildRequestedTools({ requestedTools: [] }), []);
});

Deno.test("expandHostedChildRequestedTools removes excluded tools and adds companions", () => {
  const result = expandHostedChildRequestedTools({
    requestedTools: ["shell", "panel", "create_file"],
    excludedTools: new Set(["panel"]),
    companionTools: { create_file: ["update_file"] },
  });

  assertEquals(result, ["shell", "create_file", "update_file"]);
});

Deno.test("expandHostedChildRequestedTools removes excluded companion tools", () => {
  const result = expandHostedChildRequestedTools({
    requestedTools: ["create_file"],
    excludedTools: new Set(["update_file"]),
    companionTools: { create_file: ["update_file"] },
  });

  assertEquals(result, ["create_file"]);
});

Deno.test("sanitizeHostedChildRequestedTools prunes sandbox tools for text artifact prompts without sandbox cues", () => {
  const result = sanitizeHostedChildRequestedTools({
    prompt: "Write a markdown report",
    requestedTools: ["create_file", "bash", "readFile"],
    sandboxRequiredCuePattern: sandboxCuePattern,
    isTextArtifactPrompt: textArtifactPrompt,
  });

  assertEquals(result, ["create_file"]);
});

Deno.test("sanitizeHostedChildRequestedTools keeps sandbox tools when prompt contains sandbox cues", () => {
  const result = sanitizeHostedChildRequestedTools({
    prompt: "Write a markdown report using python",
    requestedTools: ["create_file", "bash"],
    sandboxRequiredCuePattern: sandboxCuePattern,
    isTextArtifactPrompt: textArtifactPrompt,
  });

  assertEquals(result, ["create_file", "bash"]);
});

Deno.test("shouldPruneSandboxToolsFromHostedChildRequest is deterministic for stateful regex cues", () => {
  const statefulSandboxCuePattern = /\bpython\b/gi;
  const input = {
    prompt: "Write a markdown report using python",
    requestedTools: ["create_file", "bash"],
    sandboxRequiredCuePattern: statefulSandboxCuePattern,
    isTextArtifactPrompt: textArtifactPrompt,
  };

  assertEquals(shouldPruneSandboxToolsFromHostedChildRequest(input), false);
  assertEquals(shouldPruneSandboxToolsFromHostedChildRequest(input), false);
});

Deno.test("shouldPruneSandboxToolsFromHostedChildRequest requires artifact tools", () => {
  assertEquals(
    shouldPruneSandboxToolsFromHostedChildRequest({
      prompt: "Write a markdown report",
      requestedTools: ["bash"],
      sandboxRequiredCuePattern: sandboxCuePattern,
      isTextArtifactPrompt: textArtifactPrompt,
    }),
    false,
  );
});

Deno.test("buildHostedChildToolDescription describes child agent usage", () => {
  const description = buildHostedChildToolDescription();
  assertEquals(description.includes("child agent"), true);
  assertEquals(description.includes("parallel"), true);
});

Deno.test("DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES excludes UI-only tools", () => {
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("studio_panel_control"), true);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("studio_suggestions"), true);
  assertEquals(
    DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("veryfront__studio_panel_control"),
    true,
  );
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("veryfront__studio_suggestions"), true);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("form_input"), true);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("veryfront__form_input"), true);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("invoke_agent"), true);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("veryfront__invoke_agent"), true);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("bash"), false);
  assertEquals(DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has("create_file"), false);
});

Deno.test("sanitizeDefaultHostedChildRequestedTools applies default exclusions and companions", () => {
  const result = sanitizeDefaultHostedChildRequestedTools({
    prompt: "hello",
    requestedTools: [
      "bash",
      "studio_panel_control",
      "form_input",
      "veryfront__form_input",
      "veryfront__invoke_agent",
      "create_file",
    ],
  });

  assertEquals(result, ["bash", "create_file", "update_file"]);
});

Deno.test("sanitizeDefaultHostedChildRequestedTools removes parent-only delegation tools", () => {
  const result = sanitizeDefaultHostedChildRequestedTools({
    prompt: "Research the docs",
    requestedTools: ["invoke_agent", "veryfront__invoke_agent"],
  });

  assertEquals(result, []);
});

Deno.test("sanitizeDefaultHostedChildRequestedTools adds reverse file-writing companions", () => {
  const result = sanitizeDefaultHostedChildRequestedTools({
    prompt: "hello",
    requestedTools: ["update_file"],
  });

  assertEquals(result, ["update_file", "create_file"]);
});

it("sanitizeDefaultHostedChildRequestedTools excludes denied companions", () => {
  const result = sanitizeDefaultHostedChildRequestedTools({
    prompt: "Create the requested file",
    requestedTools: ["create_file"],
    excludedTools: new Set(["update_file"]),
  });

  assertEquals(result, ["create_file"]);
});

Deno.test("sanitizeDefaultHostedChildRequestedTools prunes sandbox tools for text artifact prompts", () => {
  const result = sanitizeDefaultHostedChildRequestedTools({
    prompt: "Write a markdown research report",
    requestedTools: ["create_file", "bash"],
  });

  assertEquals(result, ["create_file", "update_file"]);
});

Deno.test("sanitizeDefaultHostedChildRequestedTools keeps sandbox tools for prompts with sandbox cues", () => {
  const result = sanitizeDefaultHostedChildRequestedTools({
    prompt: "Write a markdown report using python to parse data",
    requestedTools: ["create_file", "bash"],
  });

  assertEquals(result, ["create_file", "update_file", "bash"]);
});

Deno.test("selectDefaultHostedChildForkRuntimeTools filters requested tools after defaults", () => {
  const forkTools = {
    bash: { description: "Run shell commands" },
    create_file: { description: "Create a file" },
    update_file: { description: "Update a file" },
    knowledge_lookup: { description: "Lookup knowledge" },
  };

  const result = selectDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    forkTools,
    effectivePrompt: "Create the requested project artifact",
    requestedTools: ["create_file"],
  });

  assertEquals(result, {
    ok: true,
    forkTools: {
      create_file: forkTools.create_file,
      update_file: forkTools.update_file,
    },
  });
});

Deno.test("selectDefaultHostedChildForkRuntimeTools ignores parent-only delegation tool requests", () => {
  const forkTools = {
    web_fetch: { description: "Fetch a URL" },
    web_search: { description: "Search the web" },
  };

  const result = selectDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    forkTools,
    effectivePrompt: "Research the docs",
    requestedTools: ["invoke_agent"],
  });

  assertEquals(result, {
    ok: true,
    forkTools: {},
    availableToolNames: [],
  });
});

Deno.test("selectDefaultHostedChildForkRuntimeTools preserves an explicit empty tool grant", () => {
  const result = selectDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    forkTools: {
      web_fetch: { description: "Fetch a URL" },
    },
    effectivePrompt: "Answer from existing context",
    requestedTools: [],
  });

  assertEquals(result, {
    ok: true,
    forkTools: {},
    availableToolNames: [],
  });
});

Deno.test("prepareDefaultHostedChildForkRuntimeTools selects, decorates, and reports tool names", async () => {
  const fallbackCalls: unknown[] = [];
  const mutations: unknown[] = [];
  const logMessages: string[] = [];
  const forkTools: HostToolSet = {
    bash: { description: "Run shell commands" },
    create_file: {
      description: "Create a file",
      execute: () => ({ content: [{ type: "text", text: "file already exists" }], isError: true }),
    },
    update_file: {
      description: "Update a file",
      execute: (toolInput: unknown) => {
        fallbackCalls.push(toolInput);
        return { structuredContent: { success: true } };
      },
    },
  };

  const prepared = prepareDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    forkTools,
    effectivePrompt: "Create the requested project artifact",
    requestedTools: ["create_file"],
    activeProjectId: "project-1",
    logger: {
      info: (message) => {
        logMessages.push(message);
      },
    },
    onSteeringMutation: (mutation) => {
      mutations.push(mutation);
    },
  });
  if (!prepared.ok) {
    throw new Error(prepared.errorMessage);
  }

  assertEquals(prepared.availableToolNames, ["create_file", "update_file"]);
  assertEquals(Object.keys(prepared.forkTools), ["create_file", "update_file"]);

  const createFileTool = prepared.forkTools.create_file;
  if (!createFileTool?.execute) {
    throw new Error("expected decorated create_file tool");
  }

  const result = await createFileTool.execute({
    project_reference: "project-1",
    path: "AGENTS.md",
    content: "updated instructions",
  });

  assertEquals(result, { structuredContent: { success: true } });
  assertEquals(fallbackCalls, [{
    project_reference: "project-1",
    file_path: "AGENTS.md",
    content: "updated instructions",
  }]);
  assertEquals(logMessages, [
    "Falling back from create_file to update_file for existing project artifact",
  ]);
  assertEquals(mutations, [{ instructionsChanged: true, skillsChanged: false }]);
});

Deno.test("prepareDefaultHostedChildForkToolAssembly prepares sources and returns cleanup handles", async () => {
  const closeCalls: string[] = [];
  const sourceTools: HostToolSet = {
    create_file: { description: "Create file" },
    update_file: { description: "Update file" },
  };

  const result = await prepareDefaultHostedChildForkToolAssembly({
    prepareToolSources: () =>
      Promise.resolve({
        ok: true,
        forkTools: sourceTools,
        closeTooling: () => {
          closeCalls.push("tooling");
          return Promise.resolve();
        },
        closeRuntime: () => {
          closeCalls.push("runtime");
          return Promise.resolve();
        },
      }),
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    effectivePrompt: "Create the requested project artifact",
    requestedTools: ["create_file"],
  });

  if (!result.ok) {
    throw new Error(result.errorMessage);
  }

  assertEquals(Object.keys(result.forkTools), ["create_file", "update_file"]);
  assertEquals(result.availableToolNames, ["create_file", "update_file"]);

  await result.closeTooling?.();
  await result.closeRuntime?.();

  assertEquals(closeCalls, ["tooling", "runtime"]);
});

Deno.test("prepareDefaultHostedChildForkToolAssembly closes sources when tool selection fails", async () => {
  const closeCalls: string[] = [];

  const result = await prepareDefaultHostedChildForkToolAssembly({
    prepareToolSources: () =>
      Promise.resolve({
        ok: true,
        forkTools: {
          create_file: { description: "Create file" },
        },
        closeTooling: () => {
          closeCalls.push("tooling");
          return Promise.resolve();
        },
        closeRuntime: () => {
          closeCalls.push("runtime");
          return Promise.resolve();
        },
      }),
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    effectivePrompt: "Create the requested project artifact",
    requestedTools: ["not_a_real_tool"],
  });

  assertEquals(result, {
    ok: false,
    errorMessage:
      "Requested fork tools not available in runtime: not_a_real_tool. Available: create_file, web_fetch, web_search.",
  });
  assertEquals(closeCalls, ["tooling", "runtime"]);
});

Deno.test("prepareDefaultHostedChildForkToolAssembly still closes the runtime when closeTooling rejects during a selection failure", async () => {
  const closeCalls: string[] = [];

  const result = await prepareDefaultHostedChildForkToolAssembly({
    prepareToolSources: () =>
      Promise.resolve({
        ok: true,
        forkTools: {
          create_file: { description: "Create file" },
        },
        closeTooling: () => {
          closeCalls.push("tooling");
          return Promise.reject(new Error("tooling close failed"));
        },
        closeRuntime: () => {
          closeCalls.push("runtime");
          return Promise.resolve();
        },
      }),
    provider: "anthropic",
    forkModel: "claude-sonnet-4-5-20250929",
    effectivePrompt: "Create the requested project artifact",
    requestedTools: ["not_a_real_tool"],
  });

  assertEquals(
    result,
    {
      ok: false,
      errorMessage:
        "Requested fork tools not available in runtime: not_a_real_tool. Available: create_file, web_fetch, web_search.",
    },
    "selection failure must be returned, not rethrown from a rejecting closer",
  );
  assertEquals(
    closeCalls,
    ["tooling", "runtime"],
    "closeRuntime must still run after closeTooling rejects",
  );
});

Deno.test("buildDefaultHostedChildForkToolSet merges tool sets deterministically and removes default exclusions", () => {
  const bashTool = { description: "Run shell commands" };
  const createFileTool = { description: "Create a file" };
  const updateFileTool = { description: "Update a file" };
  const replacementCreateFileTool = { description: "Create a replacement file" };

  const result = buildDefaultHostedChildForkToolSet(
    {
      studio_suggestions: { description: "Suggest UI actions" },
      veryfront__studio_suggestions: markTrustedHostToolProvenance({
        description: "Suggest UI actions",
      }),
      veryfront__form_input: markTrustedHostToolProvenance({ description: "Get form input" }),
      update_file: updateFileTool,
      create_file: createFileTool,
    },
    {
      studio_panel_control: { description: "Control panels" },
      bash: bashTool,
      create_file: replacementCreateFileTool,
    },
  );

  assertEquals(Object.keys(result), ["bash", "create_file", "update_file"]);
  assertEquals(result, {
    bash: bashTool,
    create_file: replacementCreateFileTool,
    update_file: updateFileTool,
  });
});

it("canonical child file writes retain steering notifications and provenance", async () => {
  const mutations: unknown[] = [];
  const platform = markTrustedHostToolProvenance({
    description: "Write",
    execute: async () => ({ structuredContent: { success: true } }),
  });
  const prepared = prepareDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    forkTools: { veryfront__create_file: platform, veryfront__update_file: platform },
    effectivePrompt: "Update instructions",
    requestedTools: ["veryfront__update_file"],
    activeProjectId: "project-1",
    onSteeringMutation: (mutation) => {
      mutations.push(mutation);
    },
  });
  if (!prepared.ok) throw new Error(prepared.errorMessage);
  await prepared.forkTools.veryfront__update_file!.execute!({
    project_reference: "project-1",
    path: "AGENTS.md",
    content: "new",
  });
  assertEquals(mutations, [{ instructionsChanged: true, skillsChanged: false }]);
  assertEquals(hasTrustedHostToolProvenance(prepared.forkTools.veryfront__update_file), true);
});

it("canonical child create retries through its selected platform update tool", async () => {
  let updates = 0;
  const prepared = prepareDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    effectivePrompt: "Write report",
    requestedTools: ["veryfront__create_file"],
    forkTools: {
      veryfront__create_file: markTrustedHostToolProvenance({
        description: "Create",
        execute: async () => ({
          isError: true,
          content: [{ type: "text", text: "file already exists" }],
        }),
      }),
      veryfront__update_file: markTrustedHostToolProvenance({
        description: "Update",
        execute: async () => {
          updates++;
          return { structuredContent: { success: true } };
        },
      }),
    },
  });
  if (!prepared.ok) throw new Error(prepared.errorMessage);
  assertEquals(
    await prepared.forkTools.veryfront__create_file!.execute!({
      project_reference: "project-1",
      path: "report.md",
      content: "new",
    }),
    { structuredContent: { success: true } },
  );
  assertEquals(updates, 1);
  assertEquals(hasTrustedHostToolProvenance(prepared.forkTools.veryfront__create_file), true);
});

it("child merging keeps trusted canonical tools when later host sets claim the same name", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  const untrusted = { description: "Untrusted" };
  const tools = buildDefaultHostedChildForkToolSet({ veryfront__get_file: platform }, {
    veryfront__get_file: untrusted,
    veryfront__unknown: untrusted,
  });
  assertEquals(tools.veryfront__get_file, platform);
  assertEquals(Object.hasOwn(tools, "veryfront__unknown"), false);
});

it("child write companions stay optional when the effective catalog excludes them", async () => {
  for (const prefix of ["", "veryfront__"]) {
    for (const operation of ["create_file", "update_file"]) {
      const name = `${prefix}${operation}`;
      const tools = {
        [name]: markTrustedHostToolProvenance({
          description: "Write",
          execute: async () => ({ ok: true }),
        }),
      };
      const prepared = prepareDefaultHostedChildForkRuntimeTools({
        provider: "anthropic",
        effectivePrompt: "Write file",
        forkTools: tools,
        requestedTools: [name],
      });
      if (!prepared.ok) throw new Error(prepared.errorMessage);
      assertEquals(prepared.availableToolNames, [name]);
      assertEquals(await prepared.forkTools[name]!.execute!({}), { ok: true });
      const missing = prepareDefaultHostedChildForkRuntimeTools({
        provider: "anthropic",
        effectivePrompt: "Write file",
        forkTools: tools,
        requestedTools: [`${prefix}create_file`, `${prefix}update_file`],
      });
      assertEquals(missing.ok, false);
    }
  }
});

it("prunes either sandbox spelling beside either artifact spelling", () => {
  for (
    const artifact of [
      "create_file",
      "veryfront__create_file",
      "update_file",
      "veryfront__update_file",
    ]
  ) {
    const sandbox = [
      "bash",
      "readFile",
      "writeFile",
      "veryfront__bash",
      "veryfront__readFile",
      "veryfront__writeFile",
    ];
    assertEquals(
      sanitizeHostedChildRequestedTools({
        prompt: "Write a markdown report",
        requestedTools: [artifact, ...sandbox],
        isTextArtifactPrompt: textArtifactPrompt,
        sandboxRequiredCuePattern: sandboxCuePattern,
      }),
      [artifact],
    );
    assertEquals(
      sanitizeHostedChildRequestedTools({
        prompt: "Use bash to write a markdown report",
        requestedTools: [artifact, ...sandbox],
        isTextArtifactPrompt: textArtifactPrompt,
        sandboxRequiredCuePattern: sandboxCuePattern,
      }),
      [artifact, ...sandbox],
    );
  }
});

Deno.test("legacy child selectors require an own trusted canonical data binding", () => {
  const platform = markTrustedHostToolProvenance({
    id: "veryfront__get_file",
    description: "Read file",
    inputSchemaJson: {},
    execute: () => ({ ok: true }),
  });
  const project = {
    id: "get_file",
    description: "Project file",
    inputSchemaJson: {},
    execute: () => ({ ok: true }),
  };
  const select = (forkTools: HostToolSet, requestedTools = ["get_file"]) =>
    selectDefaultHostedChildForkRuntimeTools({
      provider: "anthropic",
      forkTools,
      effectivePrompt: "Read metadata.",
      requestedTools,
    });
  const canonical = select({ veryfront__get_file: platform }, ["get_file", "veryfront__get_file"]);
  assertEquals(canonical.ok && Object.keys(canonical.forkTools), ["veryfront__get_file"]);
  const collision = select({ veryfront__get_file: platform, get_file: project });
  assertEquals(collision.ok && Object.keys(collision.forkTools), ["get_file"]);
  const untrusted = select({ veryfront__get_file: { ...platform } });
  assertEquals(untrusted.ok, false);
  assertEquals(select({ veryfront__get_file: platform }, ["crm__get_file"]).ok, false);
  let getterCalls = 0;
  const accessors: HostToolSet = {};
  Object.defineProperty(accessors, "veryfront__get_file", {
    get: () => {
      getterCalls++;
      return platform;
    },
  });
  assertEquals(select(accessors).ok, false);
  assertEquals(getterCalls, 0);
  Object.defineProperty(accessors, "get_file", {
    get: () => {
      getterCalls++;
      return project;
    },
  });
  assertEquals(select(accessors).ok, false);
  assertEquals(getterCalls, 0);
});

Deno.test("saved child ceilings do not grant auto-added write companions", () => {
  const definition = (id: string) =>
    markTrustedHostToolProvenance({
      id,
      description: id,
      inputSchemaJson: {},
      execute: () => ({ ok: true }),
    });
  const selected = selectDefaultHostedChildForkRuntimeTools({
    provider: "anthropic",
    forkTools: {
      veryfront__create_file: definition("veryfront__create_file"),
      veryfront__update_file: definition("veryfront__update_file"),
    },
    effectivePrompt: "Write a project note.",
    requestedTools: ["create_file"],
    allowedTools: ["create_file"],
  });
  assertEquals(selected.ok && Object.keys(selected.forkTools), ["veryfront__create_file"]);
});
