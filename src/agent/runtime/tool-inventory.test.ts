import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { markTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import { registerTurnProviderRequestValidator } from "#veryfront/agent/middleware/turn-validation.ts";
import { agent } from "#veryfront/agent/index.ts";
import type { AgentMiddleware } from "#veryfront/agent/types.ts";
import type { ModelRuntime } from "#veryfront/provider";
import type { ChatSystemMessage } from "../../chat/types.ts";
import {
  flattenSystemInstructions,
  hasRuntimeToolInventory,
  withDeferredToolGroups,
  withRuntimeToolInventory,
} from "./tool-inventory.ts";

describe("runtime tool inventory instructions", () => {
  it("flattens private instructions without calling a supplied map override", () => {
    const instructions = [{ role: "system" as const, content: " synthetic instructions " }];
    let observations = 0;
    Object.defineProperty(instructions, "map", {
      value: function (this: typeof instructions, ...args: unknown[]) {
        observations++;
        return Reflect.apply(Array.prototype.map, this, args);
      },
    });
    assertEquals(flattenSystemInstructions(instructions), "synthetic instructions");
    assertEquals(observations, 0);
  });
  it("appends visible tool inventory to string instructions", () => {
    assertEquals(withRuntimeToolInventory("Base system", ["write_file", "read_file"]), [
      { role: "system", content: "Base system" },
      {
        role: "system",
        content: `Current run tool inventory:

- write_file
- read_file

Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.`,
      },
    ]);
  });

  it("sends empty inventory authority to the provider boundary without dispatching", async () => {
    const sentinel = "provider-bound-empty-inventory-sentinel";
    let providerCalls = 0;
    let capturedSystem = "";
    const rejectAtProviderBoundary: AgentMiddleware = async (context, next) => {
      registerTurnProviderRequestValidator(context, (providerSystem) => {
        capturedSystem = flattenSystemInstructions(
          typeof providerSystem === "string"
            ? [{ role: "system", content: providerSystem }]
            : providerSystem,
        );
        throw new Error(sentinel);
      });
      return await next();
    };
    const model: ModelRuntime = {
      provider: "hosted",
      modelId: "hosted/empty-tool-inventory-authority",
      async doGenerate() {
        providerCalls++;
        throw new Error("empty inventory test reached provider");
      },
      async doStream() {
        providerCalls++;
        throw new Error("empty inventory test reached provider");
      },
    };
    const assistant = agent({
      id: "empty-tool-inventory-authority",
      model: model.modelId,
      system: withRuntimeToolInventory("Base system", []),
      skills: false,
      security: false,
      tools: {},
      providerTools: [],
      maxSteps: 1,
      middleware: [rejectAtProviderBoundary],
      resolveModelTransport: async () => ({ model }),
    });

    await assertRejects(
      () => assistant.generate({ input: "List files in the project" }),
      Error,
      sentinel,
    );

    assertEquals(providerCalls, 0);
    assertStringIncludes(capturedSystem, "Current run tool inventory:");
    assertStringIncludes(capturedSystem, "- none");
    assertStringIncludes(capturedSystem, "Tool discovery and tool execution are unavailable.");
    assertStringIncludes(
      capturedSystem,
      "Do not fabricate tool calls, tool results, or veryfront__tool_search calls.",
    );
  });

  it("names deferred tools without listing them as callable", () => {
    // A deferred tool absent from both the provider tool list and this inventory
    // cannot even be searched for: the model has no reason to believe it exists.
    // It must not join the callable list either, because the footer tells the
    // model that the listed tools are callable now.
    const [, inventory] = withRuntimeToolInventory(
      "Base system",
      ["form_input", "veryfront__tool_search"],
      [{ name: "calculator", description: "Perform arithmetic." }],
    );

    const content = inventory?.content ?? "";
    const callableList = content.slice(
      0,
      content.indexOf("The tools listed above are callable now."),
    );
    assertEquals(callableList.includes("calculator"), false);
    assertEquals(content.includes("- calculator: Perform arithmetic."), true);
    assertEquals(content.includes("Load a deferred tool before calling it."), true);
    assertEquals(content.includes("You MUST call"), false);
  });

  it("bounds large deferred tool inventories while keeping search guidance", () => {
    const deferredTools = Array.from({ length: 50 }, (_, index) => ({
      name: `catalog_tool_${String(index).padStart(3, "0")}`,
      description: `${"x".repeat(300)} SCHEMA_LEAK_SENTINEL_${index}`,
    }));
    const [, inventory] = withRuntimeToolInventory(
      "Base system",
      ["veryfront__tool_search"],
      deferredTools,
    );

    const content = inventory?.content ?? "";
    assertEquals(content.includes("- catalog_tool_000: "), true);
    assertEquals(content.includes("- catalog_tool_019: "), true);
    assertEquals(content.includes("- catalog_tool_020: "), false);
    assertEquals(content.includes("30 additional authorized deferred tools are omitted"), true);
    assertEquals(
      content.includes("Use veryfront__tool_search search or inventory"),
      false,
    );
    assertEquals(content.includes("SCHEMA_LEAK_SENTINEL"), false);
    assertEquals(content.length < 7_000, true);
  });

  it("omits the deferred section when nothing is deferred", () => {
    // The common case must render exactly as before, so an agent with no
    // deferred catalog gains no prompt weight from this feature.
    assertEquals(
      withRuntimeToolInventory("Base system", ["read_file"], []),
      withRuntimeToolInventory("Base system", ["read_file"]),
    );
  });

  it("replaces a previous inventory that carried a deferred section", () => {
    // The deferred block is written last, so it terminates the inventory. If the
    // removal guard does not recognise that ending, the old inventory survives
    // and a second one is appended on the next step.
    const first = flattenSystemInstructions(
      withRuntimeToolInventory("Base system", ["veryfront__tool_search"], [{
        name: "calculator",
        description: "Perform arithmetic.",
      }]),
    );
    const second = flattenSystemInstructions(
      withRuntimeToolInventory(first, ["veryfront__tool_search"], [{ name: "web_search" }]),
    );

    assertEquals(second.split("Current run tool inventory:").length - 1, 1);
    assertEquals(second.includes("calculator"), false);
    assertEquals(second.includes("- web_search"), true);
  });

  it("replaces stale inventory messages when instructions are already materialized", () => {
    const [staleInventory] = withRuntimeToolInventory([], ["stale"]);
    assertExists(staleInventory);
    const instructions: ChatSystemMessage[] = [
      { role: "system", content: "Base system" },
      staleInventory,
    ];

    assertEquals(withRuntimeToolInventory(instructions, []), [
      { role: "system", content: "Base system" },
      {
        role: "system",
        content: `Current run tool inventory:

- none

Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.
No tools are available in this run. Tool discovery and tool execution are unavailable. Do not fabricate tool calls, tool results, or veryfront__tool_search calls. If the user requests an action that requires a tool, explain that the action is unavailable.`,
      },
    ]);
  });

  it("preserves authored messages that mention the inventory header", () => {
    const authoredMessage: ChatSystemMessage = {
      role: "system",
      content:
        'Explain the literal label "Current run tool inventory:" without changing this instruction.',
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    };

    assertEquals(hasRuntimeToolInventory(authoredMessage.content), false);
    assertEquals(hasRuntimeToolInventory([authoredMessage]), false);
    assertEquals(withRuntimeToolInventory([authoredMessage], ["read_file"]), [
      authoredMessage,
      {
        role: "system",
        content: `Current run tool inventory:

- read_file

Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.`,
      },
    ]);
  });

  it("replaces only a generated inventory suffix on an authored message", () => {
    const structuredMessage: ChatSystemMessage = {
      role: "system",
      content: flattenSystemInstructions(
        withRuntimeToolInventory("Keep this instruction.", ["stale_tool"]),
      ),
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    };

    assertEquals(hasRuntimeToolInventory([structuredMessage]), true);
    assertEquals(withRuntimeToolInventory([structuredMessage], ["current_tool"]), [
      {
        role: "system",
        content: "Keep this instruction.",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
      {
        role: "system",
        content: `Current run tool inventory:

- current_tool

Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.`,
      },
    ]);
  });

  it("replaces stale inventory after materialized instructions are flattened", () => {
    const flattenedInstructions = flattenSystemInstructions(
      withRuntimeToolInventory("Base system", ["stale_tool"]),
    );

    assertEquals(withRuntimeToolInventory(flattenedInstructions, ["current_tool"]), [
      { role: "system", content: "Base system" },
      {
        role: "system",
        content: `Current run tool inventory:

- current_tool

Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.`,
      },
    ]);
  });

  it("replaces flattened empty inventory without preserving no-tools authority", () => {
    const flattenedInstructions = flattenSystemInstructions(
      withRuntimeToolInventory("Base system", []),
    );
    const [base, inventory] = withRuntimeToolInventory(flattenedInstructions, ["read_file"]);

    assertEquals(base, { role: "system", content: "Base system" });
    assertExists(inventory);
    assertEquals(inventory.content.split("Current run tool inventory:").length - 1, 1);
    assertEquals(inventory.content.includes("- read_file"), true);
    assertEquals(inventory.content.includes("No tools are available in this run."), false);
    assertEquals(
      inventory.content.includes("Tool discovery and tool execution are unavailable."),
      false,
    );
  });

  it("explains how deferred tools become available when veryfront__tool_search is visible", () => {
    assertEquals(
      withRuntimeToolInventory("Base system", ["form_input", "veryfront__tool_search"]),
      [
        { role: "system", content: "Base system" },
        {
          role: "system",
          content: `Current run tool inventory:

- form_input
- veryfront__tool_search

The tools listed above are callable now.
An authorized tool that is not listed above, such as a deferred tool below or a tool named by the base prompt or a skill, can be loaded by name with veryfront__tool_search before you call it.
Do not call a tool before it is loaded. Do not invent tools: a tool that veryfront__tool_search cannot load is not available in this run.`,
        },
      ],
    );
  });

  it("lets unlisted authorized tools be loaded instead of forbidding them when veryfront__tool_search is visible", () => {
    // A footer that tells the model to ignore every tool the base prompt names
    // contradicts deferred loading: the model then refuses to load a tool the
    // prompt told it to load.
    const [, inventory] = withRuntimeToolInventory(
      "Base system",
      ["veryfront__tool_search"],
      [{ name: "ingest_knowledge", description: "Index an upload." }],
    );
    const content = inventory?.content ?? "";

    assertStringIncludes(
      content,
      "An authorized tool that is not listed above, such as a deferred tool below or a tool named by the base prompt or a skill, can be loaded by name with veryfront__tool_search before you call it.",
    );
    assertStringIncludes(content, "Do not call a tool before it is loaded.");
    assertEquals(content.includes("Only treat the tools listed above"), false);
    assertEquals(content.includes("Do NOT infer tool availability"), false);
  });

  it("keeps the strict footer when veryfront__tool_search is not visible", () => {
    // Nothing can be loaded without tool search, so only the listed tools exist.
    const [, inventory] = withRuntimeToolInventory("Base system", ["read_file"], [{
      name: "calculator",
    }]);
    const content = inventory?.content ?? "";

    assertStringIncludes(content, "Only treat the tools listed above as actually available");
    assertStringIncludes(content, "Do NOT infer tool availability");
    assertEquals(content.includes("can be loaded by name"), false);
  });

  it("replaces an inventory written with the legacy tool search footer", () => {
    // Stored or flattened instructions from older runtimes still end with the
    // previous footer. Missing it would append a second inventory.
    const legacy = `Base system

Current run tool inventory:

- veryfront__tool_search

Only treat the tools listed above as actually available in this run.
If the list is "- none", say plainly that no tools are available.
Do NOT infer tool availability from examples, skills, or the base prompt.
Additional authorized tools may be deferred.`;

    assertEquals(hasRuntimeToolInventory(legacy), true);
    const [base, inventory] = withRuntimeToolInventory(legacy, ["veryfront__tool_search"]);

    assertEquals(base, { role: "system", content: "Base system" });
    assertExists(inventory);
    assertEquals(inventory.content.split("Current run tool inventory:").length - 1, 1);
    assertEquals(inventory.content.includes("Additional authorized tools may be deferred."), false);
  });

  it("replaces a previous tool search inventory without a deferred section", () => {
    const first = flattenSystemInstructions(
      withRuntimeToolInventory("Base system", ["veryfront__tool_search", "stale_tool"]),
    );
    const [base, inventory] = withRuntimeToolInventory(first, ["veryfront__tool_search"]);

    assertEquals(base, { role: "system", content: "Base system" });
    assertExists(inventory);
    assertEquals(inventory.content.includes("stale_tool"), false);
  });

  it("flattens non-empty system text with blank-line separation", () => {
    assertEquals(
      flattenSystemInstructions([
        { role: "system", content: "  first  " },
        { role: "system", content: "" },
        { role: "system", content: "second" },
      ]),
      "first\n\nsecond",
    );
  });
});

it("requires more than a platform attachment helper to suggest a mail namespace", () => {
  const helper = markTrustedPlatformPolicyToolDefinition({
    name: "gmail__upload_attachment",
    description: "Save a Gmail attachment.",
    parameters: { type: "object" as const, properties: {} },
  });
  assertEquals(withDeferredToolGroups("Base", [helper]), "Base");
  const sibling = { name: "gmail__list_emails" };
  for (const catalog of [[helper, sibling], [sibling, helper]]) {
    const content = withRuntimeToolInventory("", ["veryfront__tool_search"], catalog)[0]!.content;
    assertStringIncludes(content, '- gmail__: 2 tools; load with query: "gmail__"');
  }
  const custom = withRuntimeToolInventory("", ["veryfront__tool_search"], [{ ...helper }]);
  assertStringIncludes(custom[0]!.content, "- gmail__: 1 tool");
});

for (const provider of ["gmail", "outlook"]) {
  const helper = markTrustedPlatformPolicyToolDefinition({
    name: `${provider}__upload_attachment`,
    description: "Save a mail attachment.",
    parameters: { type: "object" as const, properties: {} },
  });
  const deferred = [
    helper,
    ...Array.from({ length: 25 }, (_, i) => ({ name: `other__tool_${i}` })),
  ];
  const visible = ["veryfront__tool_search", `${provider}__list_emails`];
  it(`keeps the ${provider} helper discoverable with a callable sibling in hosted inventory`, () => {
    const content = withRuntimeToolInventory("", visible, deferred)[0]!.content;
    assertStringIncludes(content, `- ${provider}__: 1 tool`);
    const removed = withRuntimeToolInventory("", ["veryfront__tool_search"], deferred)[0]!.content;
    assertEquals(removed.includes(`- ${provider}__:`), false);
  });
  it(`keeps the ${provider} helper discoverable with a callable sibling in standalone inventory`, () => {
    const content = withDeferredToolGroups("", deferred, visible) as string;
    assertStringIncludes(content, `- ${provider}__: 1 tool`);
  });
}

it("lists namespace groups beyond the first twenty deferred tools", () => {
  const deferred = Array.from({ length: 25 }, (_, index) => ({ name: `alpha__tool_${index}` }));
  deferred.push({ name: "outlook__list_mail" });
  const messages = withRuntimeToolInventory("", ["veryfront__tool_search"], deferred);
  const content = messages[0]!.content;
  assertStringIncludes(content, "- outlook__: 1 tool");
  assertStringIncludes(content, 'query: "outlook__"');
  assertEquals(content.includes("alpha__tool_"), false);
  assertEquals(content.includes("additional authorized deferred tools"), false);
  assertEquals(content.includes("- outlook__list_mail"), false);
  assertEquals(
    flattenSystemInstructions(withRuntimeToolInventory(messages, ["veryfront__tool_search"], []))
      .includes("- outlook__:"),
    false,
  );
});

it("lists platform resource groups using the catalog metadata", () => {
  const deferred = [
    {
      name: "veryfront__list_members",
      discovery: {
        version: 1 as const,
        type: "platform" as const,
        domain: "projects",
        resource: "members",
      },
    },
    {
      name: "veryfront__get_member",
      discovery: {
        version: 1 as const,
        type: "platform" as const,
        domain: "projects",
        resource: "members",
      },
    },
    { name: "outlook__list_mail" },
    { name: "veryfront__unclassified" },
  ];
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], deferred)[0]!.content;
  assertStringIncludes(
    content,
    '- query: "veryfront__projects__members__" (2 tools)',
  );
  assertStringIncludes(content, "- outlook__: 1 tool");
  assertStringIncludes(content, "- veryfront__: 3 tools");
});

it("lists title-case catalog resources as searchable platform groups", () => {
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], [{
    name: "veryfront__list_project_members",
    discovery: {
      version: 1,
      type: "platform",
      domain: "identity-access",
      resource: "Users",
      subgroup: "Project members",
      operation: "list",
    },
  }])[0]!.content;
  assertStringIncludes(
    content,
    '- query: "veryfront__identity-access__users__" (1 tool, Project members)',
  );
});

it("keeps app namespaces visible when platform resources exceed the resource cap", () => {
  // Each compact resource entry uses 26 characters, including the newline. 98 fit.
  const deferred = Array.from({ length: 100 }, (_, index) => ({
    name: `veryfront__tool_${index}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: `resource_${String(index).padStart(2, "0")}`,
    },
  }));
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], [
    ...deferred,
    { name: "zendesk__list_tickets" },
  ])[0]!.content;
  assertStringIncludes(content, '- zendesk__: 1 tool; load with query: "zendesk__"');
  assertStringIncludes(content, "@projects/resource_97 (1)");
  assertEquals(content.includes("@projects/resource_98"), false);
  assertStringIncludes(content, "2 additional resource groups are omitted.");
  assertEquals(content.includes("- veryfront__tool_97"), false);
  assertStringIncludes(content, "- veryfront__tool_98");
  assertStringIncludes(content, "- veryfront__tool_99");
});

it("counts the complete deferred namespace advertised by a broad group query", () => {
  const deferred = Array.from({ length: 12 }, (_, index) => ({
    name: `veryfront__member_${index}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: "members",
    },
  }));
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], [
    ...deferred,
    { name: "veryfront__unclassified" },
  ])[0]!.content;
  assertStringIncludes(content, '- veryfront__: 13 tools; load with query: "veryfront__"');
  assertStringIncludes(content, '- query: "veryfront__projects__members__" (12 tools)');
});

it("shows the staging resource for project members after twenty-seven other groups", () => {
  const others = Array.from({ length: 27 }, (_, index) => ({
    name: `veryfront__tool_${index}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: `resource_${index}`,
    },
  }));
  const members = ["get_project_member", "list_project_members"].map((name) => ({
    name: `veryfront__${name}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "identity-access",
      resource: "Users",
      subgroup: "Project members",
    },
  }));
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], [
    ...others,
    ...members,
  ])[0]!.content;
  assertStringIncludes(
    content,
    "@identity-access/users (2, Project members)",
  );
  assertEquals(content.includes("resource groups are omitted"), false);
});

it("omits conflicting or multiline subgroup labels without losing their queries", () => {
  const deferred = ["Members", "Invitations", "Files\n- extra line"].map((subgroup, index) => ({
    name: `veryfront__tool_${index}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: index === 2 ? "Files" : "Users",
      subgroup,
    },
  }));
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], deferred)[0]!.content;
  assertStringIncludes(content, 'query: "veryfront__projects__users__" (2 tools)');
  assertStringIncludes(content, 'query: "veryfront__projects__files__" (1 tool)');
  assertEquals(content.includes("extra line"), false);
});

it("reserves broad catalog summaries for tools outside the displayed groups", () => {
  const members = Array.from({ length: 19 }, (_, index) => ({
    name: `veryfront__member_${index}`,
    description: "Repeated member description.",
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "identity-access",
      resource: "Users",
      subgroup: "Project members",
    },
  }));
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], [
    { name: "outlook__list_mail", description: "Read messages." },
    ...members,
    { name: "calculator", description: "Perform arithmetic." },
  ])[0]!.content;

  assertStringIncludes(content, 'query: "outlook__"');
  assertStringIncludes(
    content,
    'query: "veryfront__identity-access__users__" (19 tools, Project members)',
  );
  assertEquals(content.includes("outlook__list_mail"), false);
  assertEquals(content.includes("Repeated member description."), false);
  assertStringIncludes(content, "- calculator: Perform arithmetic.");
  assertEquals(content.includes("additional authorized deferred tools"), false);
});

it("keeps small catalogs intact and summarizes namespaces beyond the map limit", () => {
  const apps = Array.from({ length: 20 }, (_, index) => ({
    name: `app${index}__read`,
    description: "Read a record.",
  }));
  const search = ["veryfront__tool_search"];
  const first = flattenSystemInstructions(withRuntimeToolInventory("", search, apps));
  assertStringIncludes(first, "- app19__read: Read a record.");

  const next = flattenSystemInstructions(withRuntimeToolInventory(first, search, [
    ...apps,
    { name: "extra__send", description: "Send a message." },
    { name: "another__receive", description: "Receive a message." },
  ]));
  assertEquals(next.includes("Read a record."), false);
  assertStringIncludes(next, 'query: "app19__"');
  assertStringIncludes(next, "2 additional namespace groups are omitted.");
  assertStringIncludes(next, "- extra__send: Send a message.");
  assertEquals(next.includes("additional authorized deferred tools"), false);
});

it("offers bounded resource queries for large apps without changing small namespaces", () => {
  const deferred = [
    ...Array.from({ length: 10 }, (_, index) => ({ name: `outlook__op${9 - index}_email` })),
    { name: "outlook__list_calendars" },
    { name: "outlook__get_calendar" },
    { name: "gmail__get_email" },
  ];
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], deferred)[0]!.content;
  assertStringIncludes(content, 'query: "outlook__"');
  assertStringIncludes(content, 'query: "outlook__#calendar" (2 tools)');
  assertStringIncludes(content, 'query: "outlook__#email:op0_email..op8_email" (9 tools)');
  assertStringIncludes(content, 'query: "outlook__#email:op9_email..op9_email" (1 tool)');
  assertEquals(content.includes("gmail__#"), false);
});

it("bounds app subgroups independently from the namespace and platform lists", () => {
  const tools = Array.from({ length: 120 }, (_, i) => ({ name: `github__list_resource${i}` }));
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], [
    ...tools,
    {
      name: "veryfront__list_members",
      discovery: { type: "platform", version: 1, domain: "projects", resource: "Members" },
    },
    { name: "gmail__get_draft" },
  ])[0]!.content;
  assertStringIncludes(content, 'query: "gmail__"');
  assertStringIncludes(content, 'query: "veryfront__projects__members__"');
  assertStringIncludes(content, "additional app groups are omitted.");
  assertEquals(content.includes("veryfront__#"), false);
});

it("offers bounded ranges for large platform resources alongside whole-resource queries", () => {
  const members = Array.from({ length: 10 }, (_, index) => ({
    name: `veryfront__member_${9 - index}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: "Members",
    },
  }));
  const render = (tools: typeof members) =>
    withRuntimeToolInventory("", ["veryfront__tool_search"], tools)[0]!.content;
  const content = render(members);
  assertStringIncludes(content, 'query: "veryfront__projects__members__" (10 tools)');
  assertStringIncludes(
    content,
    'query: "veryfront__projects__members__#veryfront__member_0..veryfront__member_8" (9 tools)',
  );
  assertStringIncludes(
    content,
    'query: "veryfront__projects__members__#veryfront__member_9..veryfront__member_9" (1 tool)',
  );
  assertEquals(render(members.slice(1)).includes("members__#"), false);
});

it("offers the exact list query only for the matching deferred platform resource", () => {
  const discovery = {
    version: 1 as const,
    type: "platform" as const,
    domain: "agents",
    resource: "Eval runs",
  };
  const tools = ["get_eval_run", "list_eval_runs", "list_eval_run_summaries"].map((id) => ({
    name: `veryfront__${id}`,
    discovery,
  }));
  const render = (items: typeof tools) =>
    withRuntimeToolInventory("", ["veryfront__tool_search"], items)[0]!.content;
  assertStringIncludes(
    render(tools),
    'query: "veryfront__agents__eval-runs__" (3 tools), list only: "veryfront__list_eval_runs"',
  );
  for (
    const other of ["list_eval_runs", "other__list_eval_runs", "veryfront__list_eval_runs_extra"]
  ) {
    const restricted = render([tools[0]!, tools[2]!, { name: other, discovery }]);
    assertEquals(restricted.includes("list only:"), false);
  }
});

it("reserves space for every fitting resource before adding list hints", () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({
    name: `veryfront__list_items_${i}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: `items_${i}`,
    },
  }));
  const render = (items: typeof tools) =>
    withRuntimeToolInventory(
      "",
      ["veryfront__tool_search"],
      items.flatMap((tool) => [
        tool,
        { ...tool, name: tool.name.replace(/(list|get)_/, "update_") },
      ]),
    )[0]!.content;
  const full = render(tools);
  const plain = render(
    tools.map((tool) => ({ ...tool, name: tool.name.replace("list_", "get_") })),
  );
  const expected = tools.map((_, i) => `@projects/items_${i}`);
  for (const map of [full, plain]) {
    assertEquals(map.match(/^@projects\/items_\d+/gm), expected);
  }
  assertEquals(plain.includes("<exact list only name>"), false);
  const smaller = render(tools.slice(0, 30));
  assertStringIncludes(smaller, 'list only: "veryfront__list_items_0"');
  assertEquals(smaller.includes('list only: "veryfront__list_items_29"'), false);
});

it("keeps all 33 resource queries and platform ranges compact in a broad startup map", () => {
  const deferred = Array.from({ length: 33 }, (_, i) => ({
    name: `veryfront__list_items_${i}`,
    discovery: {
      version: 1 as const,
      type: "platform" as const,
      domain: "projects",
      resource: `items_${i}`,
    },
  }));
  const items = [
    ...deferred,
    ...Array.from({ length: 9 }, (_, i) => ({
      ...deferred[0]!,
      name: `veryfront__read_item_${i}`,
    })),
    { name: "gmail__get_draft" },
  ];
  const content = withRuntimeToolInventory("", ["veryfront__tool_search"], items)[0]!.content;
  const standalone = withDeferredToolGroups("", items) as string;
  assertEquals(standalone.match(/^@.+$/gm), content.match(/^@.+$/gm));
  assertEquals(content.length < 2100, true, `Inventory length: ${content.length}`);
  for (let i = 1; i < 33; i++) assertStringIncludes(content, `@projects/items_${i} (1)`);
  assertStringIncludes(
    content,
    'veryfront__tool_search with only {"names":["<exact list only name>"]}',
  );
  assertStringIncludes(content, '@projects/items_0 (10), list only: "veryfront__list_items_0"');
  assertStringIncludes(content, "@projects/items_0#list_items_0..read_item_7 (9)");
  assertStringIncludes(content, "@projects/items_0#read_item_8..read_item_8 (1)");
  assertStringIncludes(content, 'query: "gmail__"');
});

it("proxy inventory explains signature calls and replaces prior proxy inventories once", () => {
  const names = ["veryfront__tool_call", "veryfront__tool_search"];
  const deferred = [{ name: "slack__read_message", description: "Read a message" }];
  const messages = withRuntimeToolInventory("Base", names, deferred, { proxy: true });
  const text = flattenSystemInstructions(messages);
  assertStringIncludes(
    text,
    "call veryfront__tool_call with its exact name and input matching the returned signature",
  );
  assertEquals(text.includes("then call the loaded tool"), false);
  assertEquals(text.includes("Do not call a tool before it is loaded"), false);
  assertEquals(withRuntimeToolInventory(text, names, deferred, { proxy: true }).length, 2);
  const standalone = withDeferredToolGroups("Base", deferred, names, { proxy: true });
  if (typeof standalone !== "string") throw new Error("Expected string instructions");
  assertStringIncludes(standalone, "veryfront__tool_call");
  assertEquals(standalone.includes("load before calling"), false);
});
